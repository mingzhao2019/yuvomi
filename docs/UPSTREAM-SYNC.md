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

Last verified: **2026-12-02 UTC**. Local `main` is fast-forwarded to
`upstream/main` at `4eb2053e3ec366b2fe7149fad1532d492aa3e43d` (v2.97.0). The
selective integration started from local `custom` at
`d99cc041c`, used the dated branch
`custom-upstream-selective-2026-12-01`, and reviewed and adopted all 54 commits
after the previous upstream baseline.

| Reference | Commit | Meaning |
| --- | --- | --- |
| `main`, `upstream/main` | `4eb2053e3ec366b2fe7149fad1532d492aa3e43d` | Local upstream-compatible baseline matches the current upstream tip (v2.97.0). |
| `custom` | fast-forward target includes the integration record | Product branch after the selective integration; it is not pushed by this run. |
| `origin/main`, `origin/custom` | unchanged by this run | No remote write or image publication was authorized. |
| temporary integration | removed after fast-forward | Used only to review and validate the 54 upstream commits. |

The integration includes every upstream commit after
`e68027b21ddeceefdf253aa3f2d6750d571f661b` through
`4eb2053e3ec366b2fe7149fad1532d492aa3e43d`, including the v2.97.0 release,
authentication and passkey work, Paperless integration, reminder semantics,
OpenAPI validation, notification changes, PWA metadata, and the quick-links
browser coverage. It preserves the custom task-list and Microsoft To Do paths,
bidirectional Outlook behavior, Google/CalDAV/ICS provider contracts, local
calendar display customization, notification ownership, inventory/assets,
dashboard widgets, device pairing, and split-guest boundaries. The overlap
repairs also retain the custom Outlook `syncStartDate` patch, custom CalDAV
task-list identities, multi-calendar/To Do state, named OpenAPI request
schemas, and account errors consistent with their handlers.

The append-only migration history remains authoritative: custom migration 0286
(`external_rrule`) is retained, while the Paperless schema was appended as
0304 after the existing custom migrations. The sync also centralizes the
Microsoft Windows-to-IANA timezone vocabulary, accepts both upstream and
custom calendar-source color precedence in the lint guard, retains the custom
auth user-id guard, and keeps the shared open-task predicate on the pending
reminder route.

Focused validation was run; the full `npm test` suite was not run. The
following passed: migrations/schema checks, lint baseline (95/95), Microsoft
To Do and calendar color tests (2/2), Outlook sync (54/54), Outlook target
routes (6/6), configured CalDAV path (8/8), reminders (11/11), done-task
reminders (7/7), notifications (78/78), dashboard (191/191), notification
badge (6/6), and the complete Paperless chain (38/38, 1/1, 18/18, 21/21,
4/4). `git diff --check` and the override-generator check also passed.

The quick-links browser suite and component harness both built successfully but
could not launch because the pinned Chrome 158 executable is not installed and
no system Chrome is available. TypeScript checking is not green under the
available Node `v22.23.2`; the package requires Node `^24.12.0 || >=26.0.0`, and
the resulting baseline mismatch was not hidden by changing the baseline.
Product-specific behavior remains authoritative on `custom`; the full list is
maintained in [`CUSTOMIZATIONS.md`](CUSTOMIZATIONS.md).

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
