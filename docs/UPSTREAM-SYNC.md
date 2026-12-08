# Upstream synchronization

`custom` is a maintained product branch, not a thin fork. It shares the
upstream Yuvomi base, but its data models, routes, synchronization rules, and
UI surfaces include intentional product-specific behavior. The preservation
checklist for that behavior is [`CUSTOMIZATIONS.md`](CUSTOMIZATIONS.md).

This document contains the durable synchronization workflow and the current
repository topology. Dated integration logs are intentionally not kept here:
the commit history is the audit trail, and operational checkpoint notes older
than the seven-day retention window are removed during documentation cleanup.

## Branch roles

- `main` is the upstream-compatible baseline and follows `upstream/main`.
- `custom` contains product-specific behavior and is used for development,
  deployment, and releases.
- `upstream` is the public Yuvomi remote used to refresh `main`.
- `origin` is the personal remote. Keep both `main` and `custom` aligned with
  their corresponding local branches after an explicitly authorized push.
- Never replace `custom` wholesale with `upstream/main`.

## Current repository state

Last verified: **2026-12-08 UTC**. Local `main` is fast-forwarded to
`upstream/main` at `6ef380f58c369aeaa6df5576ca4eabe1af6065fc` (v2.99.0). The
selective integration started from local `custom` at
`3cb36036927abf4df7eb7f8e5bcbba6debc37bfa0`, using the dated branch
`custom-upstream-selective-2026-12-08`; all 15 commits after the previous
upstream baseline were reviewed and adopted.

| Reference | Commit | Meaning |
| --- | --- | --- |
| `main`, `upstream/main` | `6ef380f58c369aeaa6df5576ca4eabe1af6065fc` | Local upstream-compatible baseline matches the current upstream tip (v2.99.0). |
| `custom` | `3cb36036927abf4df7eb7f8e5bcbba6debc37bfa0` | Starting point; fast-forward is performed only after the final validation. |
| `origin/main`, `origin/custom` | unchanged by this run | No remote write or image publication was authorized. |
| temporary integration | `131dc4250730d326e8908f4423938d9770b1aa17` | Validated selective integration branch; it will be fast-forwarded into `custom` after this check. |

The integration includes every upstream commit after
`3f55a14eb8f353312af24e8fcad1bc780543a806` through
`6ef380f58c369aeaa6df5576ca4eabe1af6065fc`:

- `aef7949` Docker Node.js 24.23.0; `cae89ee` RSD currency.
- `df1f23a`, `c3ebd04`, `69e487a`, and `cf31ca4` CalDAV connection
  injection across sync, reminders, VTODO outbound, and iCloud/outbound
  services.
- `a6deac3`, `51e6fb3`, `4f80fd4`, and `00c1d51` health typing,
  dialog/CSS cleanup, behavior tests, and the frozen-clock test.
- `5305e44` v2.99.0 release metadata.
- `8109edd`, `9469c99`, and `5be4a96` dashboard lit-html sinks,
  tile templates, and remaining views.
- `6ef380f` extends the fasting browser CI job to 30 minutes.

Conflict repairs retain the custom task-list identities, Microsoft To Do
semantics, Outlook/ICS and Google/CalDAV provider contracts, household
timezone/reminder rules, CalDAV upload gating, notification ownership,
inventory/assets, lunar dashboard display, completed-event indicators, and
device/layout behavior. The dashboard migration also converts the custom
asset summary to the new template API rather than dropping it. No migration
was added or rewritten.

The append-only migration history remains authoritative: custom migration 0286
(`external_rrule`) is retained, while the Paperless schema was appended as
0304 after the existing custom migrations. The sync also centralizes the
Microsoft Windows-to-IANA timezone vocabulary, accepts both upstream and
custom calendar-source color precedence in the lint guard, retains the custom
auth user-id guard, and keeps the shared open-task predicate on the pending
reminder route.

Validation completed on the integration branch:

- `git diff --check` and the conflict-marker scan passed.
- `npm run build` passed after the dashboard template merges.
- Focused CalDAV tests passed: VTODO outbound 111/111, CalDAV outbound
  116/116, and scheduler connection 37/37.
- `npm run test:dashboard-clarity` passed 1/1. The dashboard week suite
  completed its 19 assertions before the existing asynchronous
  `TASK_REAL_STATUSES is not defined` guard fired; the related today,
  calendar-selection, and event-limit suites are blocked by the same existing
  guard.
- The explicitly requested `npm test` was run. Its pretest stopped at
  `test:caldav-server`: 41/42 passed, with the sole failure
  `crypto.argon2 is not a function` under the installed Node.js
  v22.23.2. The project requires Node.js `^24.12.0 || >=26.0.0`; no runtime
  installation was performed.

Version metadata is consistent at v2.99.0 in `package.json`,
`package-lock.json`, and `CHANGELOG.md`. No migration was added or
rewritten.
Product-specific behavior remains authoritative on `custom`; the full list is
maintained in [CUSTOMIZATIONS.md](CUSTOMIZATIONS.md).

## Image publication and verification

No Git push, deployment, permission change, or image publication was performed
in this synchronization. The remote state is therefore unchanged.

After a separately authorized delivery, verify that a new image workflow run
has event `push`, branch `custom`, and the exact pushed commit SHA. A
successful Git push or an `active` workflow alone does not prove that the image
was rebuilt; image publication is successful only when that run completes with
conclusion `success`.

## Custom boundaries to preserve

Before adopting an upstream change, read [`CUSTOMIZATIONS.md`](CUSTOMIZATIONS.md)
and check the affected behavior rather than selecting a whole file from one
side of a conflict.

- Persistent task lists, source/list identity, Microsoft To Do mapping, and
  Markdown task checklists are separate contracts.
- Outlook, Google, CalDAV, and ICS calendars retain their provider-specific
  identity, reminder, timezone, conflict, and read-only rules.
- Personal and household notification channels have separate configuration,
  permissions, templates, and recipient scopes.
- Inventory/assets reuse the existing API, database, permissions, visibility,
  images, and dashboard widgets.
- Desktop/mobile layout slots, search entry points, visibility checks,
  timezone handling, and existing `/api/v1` contracts must remain intact.
- Database migrations are append-only. Never rewrite a released migration or
  silently move custom behavior into an upstream-only schema.

## Selective synchronization workflow

1. Confirm a clean worktree, inspect the branch topology, and verify both
   remote identities. Do not hide unexplained local changes.

2. Refresh only local `main` and fast-forward it to the upstream tip:

   ```bash
   git fetch upstream
   git switch main
   git merge --ff-only upstream/main
   git rev-parse main upstream/main
   ```

   The two hashes must match. If fast-forwarding is impossible, stop and
   resolve the divergence explicitly; do not reset, rebase, or force-update
   `main`.

3. Create a dated integration branch from the current `custom` branch:

   ```bash
   git switch custom
   git switch -c custom-upstream-selective-YYYY-MM-DD
   ```

   If that name already exists, inspect its ownership and state. Do not reuse
   an unknown branch.

4. Review every upstream commit in order. Classify each as a correctness or
   security fix, independent feature, coupled feature, duplicate, or truly
   unnecessary change. Cherry-pick only independent changes. Port coupled
   changes manually and preserve the custom boundaries above.

5. For every overlap, inspect migrations, API fields and errors, permissions,
   visibility, synchronization identity, conflicts, timezones, reminders, and
   desktop/mobile behavior. Record the decision in the integration commit or
   its review notes; never silently drop a fragment.

6. Validate on the integration branch before merging it into `custom`:

   ```bash
   git diff --check
   git diff --stat custom...HEAD
   git log --oneline --decorate custom..HEAD
   ```

   Run focused tests for affected modules by default. Run the full `npm test`
   only when the operator explicitly requests it. Check version consistency,
   and explicitly confirm task lists, Microsoft To Do, Outlook/ICS calendars,
   notification channels, assets, and dashboard widgets remain intact.

7. After validation, fast-forward `custom` and remove the temporary branch:

   ```bash
   git switch custom
   git merge --ff-only custom-upstream-selective-YYYY-MM-DD
   git branch -d custom-upstream-selective-YYYY-MM-DD
   ```

   Pushes, force-pushes, remote branch deletion, deployment, and permission
   changes require explicit authorization. Never use a force push to repair a
   failed synchronization.

## Documentation ownership and retention

These files are long-lived references and are not treated as disposable sync
logs:

- [`CUSTOMIZATIONS.md`](CUSTOMIZATIONS.md) — product-specific differences and
  the preservation checklist.
- [`SPEC.md`](SPEC.md) — data models, API semantics, and product contracts.
- [`DECISIONS.md`](DECISIONS.md) — durable design decisions and their reasons.
- [`ROADMAP.md`](ROADMAP.md) — undated product direction, not a stale task
  queue.
- [`CHANGELOG.md`](../CHANGELOG.md) — published release history; historical
  entries must not be rewritten.
- [`awesome-selfhosted/yuvomi.yml`](awesome-selfhosted/yuvomi.yml) — the
  submitted catalog entry, not an external-status log.

Only transient synchronization/status notes belong in the seven-day cleanup
window. The old upstream checkpoints and the dated external submission status
note were removed from the working documentation; their prior contents remain
recoverable from Git history.
