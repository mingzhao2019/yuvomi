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

Last verified: **2026-12-12 UTC**. Local `main` and `upstream/main` are both
fast-forwarded to `6a40b4268934231d57ea9457af802859326d3ef6` (v2.99.0). The
selective integration started from local `custom` at
`1c9d03978` on the temporary branch
`custom-upstream-selective-2026-12-12`. The temporary branch reviewed all 42
upstream commits after the documented baseline and is ready for a fast-forward
back into `custom`; no remote write or image publication was performed.

| Reference | Commit | Meaning |
| --- | --- | --- |
| `main`, `upstream/main` | `6a40b4268934231d57ea9457af802859326d3ef6` | Local upstream-compatible baseline matches the current upstream tip (v2.99.0). |
| `custom` | `1c9d03978` before this run | Product branch from which the selective integration was created. |
| temporary integration | `dc62f5da9` before documentation changes | Validated selective result; it will be fast-forwarded into `custom` and then removed. |
| `origin/main`, `origin/custom` | unchanged by this run | No remote write, force-push, deployment, or image publication was authorized. |

The 42-commit audit was performed oldest first. Unless a manual decision is
called out below, the upstream change was adopted by a focused cherry-pick.

1. `260d29041` router dialog back wait — already present as equivalent custom `f4ca4e53`; skipped.
2. `0d81239d1` health page frame/navigation — equivalent custom `5c25bb72`; skipped.
3. `4b744bdd7` health cycle views — equivalent custom `e12512fb`; skipped.
4. `8fea58485` health overview/vitals/activity/fasting — equivalent custom `2156c46`; skipped.
5. `682051513` health labs/meds/nutrition/prevention — equivalent custom `955d3d19`; skipped.
6. `e13db960f` health day-log/lab/med dialogs — equivalent custom `ee6020f`; skipped.
7. `b8138fd5d` health last dialogs/helpers — equivalent custom `cd2320c`; skipped.
8. `21e87e93c` tasks golden master — equivalent custom `2b7dba03`; skipped.
9. `41dd9188c` CalDAV unreadable VTODO deletion — manually ported as `c96be7d36`; adopted with pending queue reads failing closed.
10. `54d634f65` documents golden master — adopted as `73af1e459`.
11. `6f152a2d8` documents typed folder — adopted as `10150217f`, preserving the custom blank-only change.
12. `b2dff7cad` documents CSS pages layer — adopted as `3d69699fe`.
13. `a575f924d` documents parked dialog — adopted as `aad808cfb`.
14. `e52ed5fec` documents list/grid/filter tests — adopted as `5d2f660f7`.
15. `72799f13b` documents dialogs/viewer tests — adopted as `c6611b1c2`.
16. `afff481be` documents shell/views lit-html — adopted as `fb7859a16`.
17. `8f7b47f78` split-expenses golden master — adopted as `5f1103131`.
18. `f2c042c52` shared mutation runner — adopted as `f5e812471`.
19. `d153fa11b` meals golden master — adopted as `0beb34660`.
20. `d50c682db` document poster wait — adopted as `0d1624baa`.
21. `3ffdcdc21` mutation runner server build — adopted as `38667979e`.
22. `09f117949` computed-style page golden — adopted as `e1841ebb5`.
23. `296ee2d06` one golden file per page — adopted as `5583e53b3`.
24. `d39a6715d` meal type names as text — adopted as `efb612b12`.
25. `7ad264061` waste golden master — adopted as `43d6740ca`.
26. `12a12f43d` documents dialogs/viewer lit-html — adopted as `029d67d16`.
27. `81ad77e31` housekeeping golden master — adopted as `7e31947fd`.
28. `a28f4a508` split-expenses typed folder — adopted as `16a952fdc`; text-reader inventory was manually unioned.
29. `be0e7b502` subscriptions golden master — adopted as `9eec466ce`.
30. `576c47003` task creator — manually ported as `3ad553cac`, preserving task-list/reminder/provider fields and the custom settings-registry contract; the OpenAPI fingerprint was regenerated after validation.
31. `fbad04560` meals typed folder — adopted as `ba66b993b`; the new folder paths and local member-order guard were retained.
32. `2fb7b7946` user-deactivation test registration — adopted as `065cc9ec8`.
33. `c3ccd8aa0` waste typed folder — adopted as `cd1147032`; custom modal-context behavior was ported into the new dialog modules.
34. `989907b3f` split behavior tests — adopted as `5027ebc9e`.
35. `90a26e134` meals behavior tests — adopted as `750dc6663`.
36. `5c2399087` waste behavior tests — adopted as `3578ce193`.
37. `1c9b51254` housekeeping typed folder — adopted as `95ccc7b3f`; the control-dialect and text-reader references were manually unioned.
38. `7c05596ac` inventory golden master — adopted as `ca24baa02`.
39. `78dc7ad9c` tasks typed folder — manually ported as `df9f6147d`, and the old `tasks.js` was removed only after moving task-list navigation/order, Microsoft/CalDAV targets, absolute reminders, search/deep-link behavior, shared task-detail behavior, and selection reconciliation into the typed modules; task tests and source-audit hooks were updated to the folder entry.
40. `8b5de7acf` housekeeping behavior tests — adopted as `73788656c`; the `package.json` conflict kept the custom full test chain and added `test:housekeeping-page`.
41. `403c29a32` subscriptions typed folder — manually completed as `348cd2d88`, and the old `subscriptions.js` was removed; the typed folder became the entry point, and the custom string-input compatibility for category/payment labels was retained in `common.ts`.
42. `6a40b4268` tasks CSS stage C — manually completed as `dc62f5da9`; the CSS moved to `@layer pages`, the task-list/search/reminder markup and semantics stayed intact, and the `task-save.ts` and `index.ts` conflicts were explicitly unioned.

Conflict and preservation review covered task lists and source/list identity, Microsoft To Do and
CalDAV VTODO targets, Outlook/ICS/Google calendar contracts, reminder wall-time conversion,
notification ownership, inventory/assets and dashboard widgets, permissions/visibility, and
desktop/mobile layout. The typed-folder moves for documents, meals, waste, housekeeping,
tasks, and subscriptions were treated as path migrations; no old page was deleted until its
custom behavior had a destination. The sync-only delta contains no `server/migrations/` file
and no `package-lock.json` change.

Validation completed on the integration branch:

- `npx tsc --noEmit --pretty false --incremental false` passed after the final conflict repairs.
- Tasks source tests passed 3/3; Housekeeping page/UI/edit-visit tests passed 3/3.
- Subscription account/error tests passed 60/60 with local-listener permission enabled; the
  manager-endzone browser test passed separately.
- `test-page-folders` passed 6/6 and `test-text-reader-inventory` passed 28/28 with the
  required child-process permission.
- The complete frontend source audit passed 566/566; its stale duplicate meals assertion was
  updated to the typed page's direct shell-module guard before the final run.
- OpenAPI fingerprint was regenerated from the deliberate task-creator/CalDAV contract and
  then passed the normal 3-test suite (the regeneration run skips only the equality assertion
  by design).
- `git diff --check` and the conflict-marker check passed. The full `npm test` suite was
  not run; this was a focused upstream synchronization.

The final local operation is a fast-forward of `custom` to the validated temporary branch,
followed by deletion of the temporary branch. No push or deployment is part of this run.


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
