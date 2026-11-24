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

Last verified: **2026-11-24 UTC**. Local `main` is fast-forwarded to
`upstream/main` at `40a3f13e4154ae057d08dfe4d027d69188439c63`. The selective
integration started from `custom` at `3c995cb482101fab70ca1814b82c1b9c0950eb59`,
reviewed and adopted all 33 upstream commits after the semantic baseline
`17171ed1a`, and reached code integration commit `d20da6a2f` before this
documentation update.

| Reference | Commit | Meaning |
| --- | --- | --- |
| `main`, `upstream/main` | `40a3f13e4154ae057d08dfe4d027d69188439c63` | Local upstream-compatible baseline matches the current upstream tip. |
| `custom` | fast-forward target includes `d20da6a2f` and this record | Product branch after the selective integration; it is not pushed by this run. |
| `origin/main`, `origin/custom` | unchanged by this run | No remote write or image publication was authorized. |
| temporary integration | removed after fast-forward | Used only to review and validate the 33 upstream commits. |

The integration includes every upstream commit through `40a3f13`, including
the API validation groups, password-hashing documentation, feed/OpenAPI
validation, MCP refusal fields, and validator relocation. It preserves the
custom task-list and Microsoft To Do paths, bidirectional Outlook behavior,
Google/CalDAV/ICS provider contracts, local calendar display customization,
notification ownership, inventory/assets, dashboard widgets, device pairing,
and split-guest boundaries. The overlap repairs also retain the custom
Outlook `syncStartDate` patch, add validation to the custom task/calendar
routes, and keep their named OpenAPI request schemas and account errors
consistent with the handlers.

The upstream recipes and split-expense migration definitions were appended as
local migrations 290 and 291; released custom migrations remain in their
original positions. The budget-category routes and tests, calendar color
picker, account labels, complete locale key set, Pantry product semantics, and
the notification fetch guard were all reconciled and validated.

Focused validation was run as requested; the full `npm test` suite was not
run. The affected groups passed: request coverage (8), calendar providers
(15), calendar core (14), tasks (16), preferences (14), feeds (26), OpenAPI
structure (24), AJV (5), OpenAPI coverage (3), and OpenAPI reasons (5), in
addition to the earlier health validation (27). `git diff --check`, JavaScript
syntax checks, and package/lock version consistency also passed. The password
hash test remains environment-blocked on this runner's Node `v22.23.2`, which
does not expose `crypto.argon2`; the package requires Node `^24.12.0 || >=26.0.0`
and the container image uses Node 24. No code change was made to hide that
runtime mismatch. Product-specific behavior remains authoritative on `custom`;
the full list is maintained in [`CUSTOMIZATIONS.md`](CUSTOMIZATIONS.md).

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
