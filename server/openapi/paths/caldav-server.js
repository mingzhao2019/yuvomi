import { op, jsonBody, idParam, withCaseReasons } from '../helpers.js';

const CASE_REASONS = {
  '/api/v1/caldav-server/settings': {
    patch: '`caldav_enabled_invalid` when `enabled` is not a boolean',
  },
  '/api/v1/caldav-server/credentials/{id}': {
    delete: '`caldav_credential_not_found` when the credential is missing or belongs to another account',
  },
};

export function caldavServerPaths() {
  return withCaseReasons('caldav-server', CASE_REASONS, {
    '/api/v1/caldav-server/collections': {
      get: op({
        summary: 'List native CalDAV collections',
        tag: 'CalDAV Server',
        description: 'Lists the native VEVENT and VTODO collections visible to the current account. The response exposes client-facing paths, display metadata, ownership and a visibility-aware object count; it does not expose internal collection keys or credentials.',
      }),
    },
    '/api/v1/caldav-server/settings': {
      get: op({
        summary: 'Get native CalDAV server settings',
        tag: 'CalDAV Server',
        admin: true,
        description: 'Returns whether the embedded, opt-in CalDAV/VTODO server is enabled and whether its Radicale worker is ready. Enabling or disabling the service takes effect after the Yuvomi process restarts.',
      }),
      patch: op({
        summary: 'Enable or disable the native CalDAV server',
        tag: 'CalDAV Server',
        admin: true,
        stateChanging: true,
        requestBody: jsonBody(null, 'Body: { enabled: boolean }. The service is started or stopped on the next Yuvomi process restart.'),
        responses: {
          200: { description: 'CalDAV server setting updated' },
          400: { $ref: '#/components/responses/BadRequest' },
          401: { $ref: '#/components/responses/Unauthorized' },
          403: { $ref: '#/components/responses/Forbidden' },
          500: { $ref: '#/components/responses/InternalServerError' },
        },
      }),
    },
    '/api/v1/caldav-server/credentials': {
      get: op({
        summary: 'List native CalDAV app-password metadata',
        tag: 'CalDAV Server',
        description: 'Lists the current user’s dedicated CalDAV app-password metadata. Administrators can list all household credentials. Passwords are never returned by this operation.',
      }),
      post: op({
        summary: 'Create a native CalDAV app password',
        tag: 'CalDAV Server',
        stateChanging: true,
        requestBody: jsonBody(null, 'Optional body: { name: string }. The generated username and password are returned once; store the password in the native client immediately.'),
        responses: {
          201: { description: 'CalDAV app password created' },
          401: { $ref: '#/components/responses/Unauthorized' },
          500: { $ref: '#/components/responses/InternalServerError' },
        },
      }),
    },
    '/api/v1/caldav-server/credentials/{id}': {
      delete: op({
        summary: 'Revoke a native CalDAV app password',
        tag: 'CalDAV Server',
        stateChanging: true,
        params: [idParam()],
        responses: {
          204: { description: 'CalDAV app password revoked' },
          401: { $ref: '#/components/responses/Unauthorized' },
          404: { description: 'CalDAV credential not found' },
          500: { $ref: '#/components/responses/InternalServerError' },
        },
      }),
    },
  });
}
