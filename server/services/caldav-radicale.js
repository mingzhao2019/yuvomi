/**
 * Lifecycle manager for the embedded Radicale process.
 *
 * Radicale is deliberately kept on loopback.  The public HTTP server performs
 * account-password authentication and forwards only a verified Yuvomi principal;
 * the random per-process secret protects the proxy/authentication boundary.
 * Object storage and synchronization use unmodified native multifilesystem.
 */

import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { createLogger } from '../logger.js';
import * as db from '../db.js';
import { serverEnabled } from './caldav-server-auth.js';

const log = createLogger('CalDAVServer');
const PYTHON_MODULE_DIR = fileURLToPath(new URL('../caldav', import.meta.url));
const START_TIMEOUT_MS = 10_000;

let child = null;
let target = null;
let ready = false;
let internalSecret = process.env.YUVOMI_CALDAV_INTERNAL_SECRET || null;
let workingDir = null;
let internalHttpPort = Number(process.env.PORT) || 3000;
let lifecycle = Promise.resolve();
let stopping = false;
let restartTimer = null;
let restartAttempts = 0;
const MAX_RESTART_ATTEMPTS = 5;

function scheduleRestart() {
  if (stopping || restartTimer || !enabledByConfiguration()) return;
  if (restartAttempts >= MAX_RESTART_ATTEMPTS) {
    log.error('CalDAV worker repeatedly exited; restart it from settings after checking the runtime.');
    return;
  }
  const delay = 1_000 * (2 ** restartAttempts++);
  restartTimer = setTimeout(() => {
    restartTimer = null;
    if (stopping || !enabledByConfiguration()) return;
    serializeLifecycle(startRadicaleProcess).catch((error) => {
      log.error('CalDAV worker restart failed:', error.message);
      scheduleRestart();
    });
  }, delay);
  restartTimer.unref();
}

function serializeLifecycle(operation) {
  const result = lifecycle.then(operation);
  lifecycle = result.catch(() => {});
  return result;
}

function enabledByConfiguration() {
  try {
    return serverEnabled(db.get());
  } catch {
    return false;
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = http.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address()?.port;
      server.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

function waitForHttp(port, spawned) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    let timer;
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      spawned.off('error', onError);
      spawned.off('exit', onExit);
      if (error) reject(error);
      else resolve();
    };
    const onError = (error) => finish(error);
    const onExit = () => finish(new Error('Radicale exited before becoming ready.'));
    spawned.once('error', onError);
    spawned.once('exit', onExit);
    const probe = () => {
      if (settled) return;
      const request = http.get({ host: '127.0.0.1', port, path: '/', timeout: 500 }, (response) => {
        response.resume();
        // 401/404 is fine: it proves the WSGI socket is accepting requests.
        finish();
      });
      request.once('error', () => {
        if (settled) return;
        if (Date.now() - started >= START_TIMEOUT_MS) {
          finish(new Error('Radicale did not start within the timeout.'));
        } else {
          timer = setTimeout(probe, 100);
          timer.unref();
        }
      });
      request.once('timeout', () => request.destroy());
    };
    probe();
  });
}

function configText(port) {
  return [
    '[server]',
    'hosts = 127.0.0.1:' + port,
    'max_content_length = 2097152',
    '',
    '[auth]',
    'type = yuvomi_auth',
    '',
    '[rights]',
    'type = yuvomi_rights',
    '',
    '[storage]',
    'type = multifilesystem',
    `filesystem_folder = ${getNativeDavDirectory().replaceAll('%', '%%')}`,
    'folder_umask = 0077',
    '',
    '[web]',
    'type = none',
    '',
    '[logging]',
    `level = ${process.env.CALDAV_RADICALE_LOG_LEVEL || 'warning'}`,
    `backtrace_on_debug = ${process.env.CALDAV_RADICALE_BACKTRACE === 'true' ? 'true' : 'false'}`,
    'mask_passwords = true',
    '',
  ].join('\n');
}

/** Native Radicale data is independent of the application database. */
export function getNativeDavDirectory() {
  const configured = process.env.YUVOMI_DAV_STORAGE_DIR;
  const databasePath = db.getPath();
  if (!configured && databasePath === ':memory:') {
    throw new Error('In-memory tests must provide an isolated YUVOMI_DAV_STORAGE_DIR.');
  }
  const directory = configured || join(dirname(databasePath), 'radicale');
  if (!isAbsolute(directory) || ['\r', '\n', '\0'].some(character => directory.includes(character))) {
    throw new Error('YUVOMI_DAV_STORAGE_DIR must be an absolute persistent directory.');
  }
  return directory;
}

export function startRadicale({ internalPort = internalHttpPort } = {}) {
  internalHttpPort = internalPort;
  stopping = false;
  clearTimeout(restartTimer);
  restartTimer = null;
  restartAttempts = 0;
  return serializeLifecycle(startRadicaleProcess);
}

async function startRadicaleProcess() {
  if (child || !enabledByConfiguration()) return false;
  // A worker that exited unexpectedly may have left its temporary config.
  if (workingDir) await rm(workingDir, { recursive: true, force: true });
  workingDir = null;
  const port = await freePort();
  workingDir = await mkdtemp(join(tmpdir(), 'yuvomi-caldav-'));
  const configPath = join(workingDir, 'radicale.conf');
  internalSecret ||= randomBytes(32).toString('base64url');
  process.env.YUVOMI_CALDAV_INTERNAL_SECRET = internalSecret;
  process.env.YUVOMI_CALDAV_INTERNAL_URL = `http://127.0.0.1:${internalHttpPort}/__internal/caldav`;

  await writeFile(configPath, configText(port), 'utf8');
  const python = process.env.YUVOMI_CALDAV_PYTHON || '/opt/yuvomi-radicale/bin/python';
  const pythonPath = [PYTHON_MODULE_DIR, process.env.PYTHONPATH].filter(Boolean).join(':');
  const spawned = spawn(python, ['-m', 'radicale', '--config', configPath], {
    cwd: workingDir,
    env: {
      ...process.env,
      PYTHONPATH: pythonPath,
      PYTHONDONTWRITEBYTECODE: '1',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  child = spawned;
  target = { host: '127.0.0.1', port };
  ready = false;
  spawned.stderr.setEncoding('utf8');
  spawned.stderr.on('data', (chunk) => {
    const message = String(chunk).trim();
    if (message) log.warn(`Radicale: ${message}`);
  });
  const startedAt = Date.now();
  spawned.once('exit', (code, signal) => {
    if (child === spawned) {
      const wasReady = ready;
      child = null;
      target = null;
      ready = false;
      log.warn(`Radicale exited (code=${code ?? 'none'}, signal=${signal ?? 'none'}).`);
      if (wasReady) {
        if (Date.now() - startedAt >= 60_000) restartAttempts = 0;
        scheduleRestart();
      }
    }
  });
  try {
    await waitForHttp(port, spawned);
    ready = true;
    log.info(`Native CalDAV server ready on loopback port ${port}.`);
    return true;
  } catch (error) {
    await stopRadicaleProcess();
    throw error;
  }
}

export function stopRadicale(deadline = Date.now() + 5_000) {
  stopping = true;
  clearTimeout(restartTimer);
  restartTimer = null;
  return serializeLifecycle(() => stopRadicaleProcess(deadline));
}

async function stopRadicaleProcess(deadline = Date.now() + 5_000) {
  const spawned = child;
  child = null;
  target = null;
  ready = false;
  if (spawned) {
    const exited = () => !spawned.pid || spawned.exitCode !== null || spawned.signalCode !== null;
    if (!exited()) spawned.kill('SIGTERM');
    await new Promise((resolve) => {
      if (exited()) return resolve();
      const remaining = Math.max(0, deadline - Date.now());
      const timer = setTimeout(() => {
        if (!exited()) spawned.kill('SIGKILL');
        resolve();
      }, remaining);
      spawned.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
  if (workingDir) await rm(workingDir, { recursive: true, force: true }).catch(() => {});
  workingDir = null;
}

export function isRadicaleReady() {
  return Boolean(child && target && ready);
}

export function getRadicaleTarget() {
  return target;
}

export function getInternalSecret() {
  return internalSecret;
}

export { enabledByConfiguration };
