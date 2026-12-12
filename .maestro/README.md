# Maestro E2E flows

Device-level tests. Jest covers the pure sync policy (`src/sync/`); these cover
what only a real device can prove.

## Running

```
maestro test .maestro/login.yaml     # one flow
maestro test .maestro/               # all flows
```

Needs a booted emulator or a USB device (`adb devices` must list one) plus an
installed build with demo logins enabled:

```
eas build --profile e2e-test --platform android
```

The `e2e-test` profile in `eas.json` produces an emulator-compatible APK (and
an iOS simulator `.app`) with `EXPO_PUBLIC_DEMO_LOGINS=on`, which is what
`login.yaml`'s fast path depends on. `login.yaml` documents its own
preconditions.

**The profile also sets `developmentClient: true`, and must keep it.** Demo
logins are gated on `__DEV__ && EXPO_PUBLIC_DEMO_LOGINS !== 'off'` and on
`EXPO_PUBLIC_DEMO_PASSWORD` being set (`app/(auth)/login.tsx`) — the `__DEV__`
half is deliberate, letting Metro strip the demo password and account list out
of production bundles. The password itself is never committed (MULT-101): it
must be set in the EAS environment the `e2e-test` build uses, or the demo rows
stay hidden. Without
`developmentClient`, `__DEV__` is false, the gate short-circuits regardless of
the env var, and both flows fail against a screen that never renders the demo
rows (#16). Being a dev-client build, it needs a reachable Metro bundler at
launch. `src/easConfig.test.ts` fails `npm run verify` if any profile sets
`EXPO_PUBLIC_DEMO_LOGINS=on` without `developmentClient`, so this cannot
regress silently.

## In CI

`.eas/workflows/e2e-android.yml` builds that profile and runs these flows on
every PR. The `maestro` job type is alpha — keep it out of required status
checks until it has proven stable, so an infra flake can't block a merge.

## Selector strategy

**Flows key on `testID`, never on visible copy.** User-facing copy in this app
is plain language and expected to change (CLAUDE.md), so a text assertion
breaks for reasons unrelated to the behaviour under test.

The convention, applied as screens are built rather than retrofitted:

| Kind | Pattern | Examples |
|---|---|---|
| Screen root | `screen-<route>` | `screen-today`, `screen-history`, `screen-photos`, `screen-settings`, `screen-camera` |
| Tab bar button | `tab-<route>` | `tab-today`, `tab-history`, `tab-settings` — `tab-camera` / `tab-photos` are gone while those slots are `href: null` (hidden until M5 ships capture); the `screen-camera` / `screen-photos` roots still exist on the routes themselves |
| Form control | `<screen>-<field>` | `login-email`, `login-password`, `login-submit`, `login-forgot`, `report-submit`, `report-lock` |
| Confirm dialog | `<action>-confirm` / `<action>-cancel` | `report-lock-confirm`, `report-lock-cancel` |
| Submit signature sheet | `submit-<field>` | `submit-signer-title`, `submit-signature-canvas`, `submit-clear-signature`, `submit-confirm` |
| Repeated row | `<screen>-<kind>-<key>` | `login-demo-superintendent`, `report-section-crew_work` |
| Status surface | `<screen>-<state>` | `login-error`, `login-notice` |
| Today empty state | `today-start-report` / `today-no-report-access` | `today-start-report` (Start today's report button — supers only); `today-no-report-access` (plain-language note shown instead to roles that can't create a report: subs, owners, architects) |
| Lifecycle status chip | `<testID>-<status>` (a `ReportStatusChip` prop, not a fixed prefix) | `report-status-draft`, `report-status-submitted`, `report-status-locked`, `today-status-draft` — the report detail chip and Today's card chip, so a flow can assert lifecycle transitions instead of inferring them from a button's presence |
| Global status pill | `sync-status` + `sync-status-<state>` | `sync-status-synced`, `sync-status-queued` — deliberate exception to `<screen>-<state>`: the pill is the same surface on every screen |
| Section sheet | `sheet-<section>` + `-done` / `-none` / `-add` | `sheet-crew-work`, `sheet-crew-work-done`, `sheet-crew-work-none`, `sheet-deliveries-add` |
| Section sheet read-only notice | `sheet-readonly` — screen-agnostic like the sync pill, one node shared by every locked sheet | `sheet-readonly` |
| Sync queue screen | `sync-queue-screen`, `sync-back`, `sync-queue-retry`, `sync-queue-row-<clientId>`, `sync-queue-discard-<clientId>` | Task 8's retry/discard surface (`app/settings/sync.tsx`); the row/discard ids are dynamic — declared in `DYNAMIC_TESTIDS` |
| Projects screen | `settings-projects-link`, `screen-project-switch`, `project-switch-back`, `project-switch-row-<projectId>`, `project-switch-active`, `project-switch-new` | T23's switch/add surface (`app/project/switch.tsx`), reached from Settings; `project-switch-new` opens `screen-project-new`. The row id is dynamic (a project uuid) — add it to `DYNAMIC_TESTIDS` before a flow taps it |
| Discard confirmation | `sync-discard-confirm`, `sync-discard-cancel`, `sync-discard-backdrop` | The sheet the per-row Discard opens. Deliberately **not** `sync-queue-discard-*`: that prefix is a blanket `DYNAMIC_TESTIDS` exemption, so ids nested under it would be invisible to the guard |
| Email link screen | `set-password-<part>`: `-input`, `-confirm-input`, `-submit`, `-strength`, `-error`, `-account`, `-unchecked`, `-blocked`, `-switch`, `-retry`, `-cancel`, `-continue`, `-unsent`, `-sign-in`, `-not-mine` | `app/set-password.tsx`. `-switch` with `-continue` / `-cancel` is the question asked when someone else is signed in; `-blocked` replaces it while work is unsent. `-unsent` opens the Sync queue screen; with nobody signed in, `-sign-in` takes its place |
| Not-my-account confirmation | `set-password-not-mine-confirm`, `set-password-not-mine-cancel`, `set-password-not-mine-backdrop` | The sheet `set-password-not-mine` opens |

**A trigger without its destination is not a shipped path.** `sync-queue-discard-<clientId>` was listed here and passed the guard while the `ConfirmSheet` it opens had no testIDs at all — so a flow could reach the app's most destructive action and then neither complete nor dismiss it. The guard cannot catch this: it only checks ids a flow *already* references, never the reverse, and no single diff spans both files. When you add a control that opens something, add the destination's ids in the same change.

`PrimaryButton`, `TextField` and `SheetRow` all accept an optional `testID` and
forward it — use it rather than asserting on their `label` or
`accessibilityLabel`.

`SectionSheetScaffold` takes a `testID` prefix and derives `<prefix>-none` for
the affirmation row and `<prefix>-done` for the default footer, so every
section sheet exposes the same two handles without restating them. A sheet that
supplies its own `footer` owns that button's testID. A list-entry sheet's "Add"
button carries `<prefix>-add`.

The nine section-sheet prefixes shipped today: `sheet-crew-work`,
`sheet-weather`, `sheet-deliveries`, `sheet-equipment`, `sheet-inspections`,
`sheet-safety`, `sheet-delays`, `sheet-visitors`, `sheet-rfis` (plus the
pre-existing `sheet-notes` for General notes).

### The guard

`src/maestroSelectors.test.ts` asserts that every `id:` a flow selects on exists
as a `testID` (or `tabBarButtonTestID`) somewhere in `app/` or `src/`. It runs in
`npm run verify`, so a rename fails in seconds rather than twenty minutes into a
cloud build against a real device.

It proves the selector exists in source. It cannot prove the element is on
screen or that navigation reaches it — that is what the flow itself is for.

testIDs built at runtime (`login-demo-${role}`) can't be found by a literal
scan, so they are declared in that test's `DYNAMIC_TESTIDS` list along with the
file that generates them. Add to it rather than loosening the assertion.

## Offline reconciliation — `offline-reconcile.yaml`

The highest-value flow — the one the sync engine exists for. `src/sync/`
(`mutationQueue.ts` at 100% coverage, `conflict.ts`, `cursors.ts`,
`paginate.ts`) is unit-tested piece by piece, but nothing exercised them
together against a real SQLite database and a real Supabase instance until
this flow: launch → reach a draft report online → go offline → mutate two
sections → come back online → assert the queue drained (AC-O1,
`docs/architecture/01-work-plan.md`).

Was blocked on the sync ENGINE (M3); M3a (push) and M3b (pull) have since
landed and this flow closes the gap. Maestro toggles connectivity with
`- setAirplaneMode: enabled` / `disabled`. The empty-queue trap is the thing
to know before touching this flow: `SyncStatusBanner`'s precedence means
going offline with a **empty** queue never reaches `sync-status-offline` — it
falls through to `synced`. The flow goes offline only after draining the
report-create write, so the later offline assertion can only be explained by
the writes made while offline.

## Lock, submit, and read-only — `lifecycle-lock.yaml` (local only)

Drives `report-submit` → `report-lock` / `-confirm` / `-cancel`, and proves
lock actually disables editing (`sheet-readonly` visible,
`sheet-safety-none` entirely absent on a locked report). Three cascading
arms gated on the report's current status, so a same-day second run — which
is what validates the M4a submit block's "already submitted" branch — enters
directly at whichever arm the status allows and still asserts something
real, never skipping.

**Not run in CI.** Locking is irreversible and `UNIQUE(project_id,
report_date)` means one report per project per day; running this against the
shared CI backend would lock today's report for every other PR's flows the
same day. Run it locally, last, against a freshly reset+seeded backend:
`(cd ../jobsight-backend && supabase db reset)`.

### M3a: `report-sections.yaml` now proves a real drain

With the sync engine's push path landed (M3a), `report-sections.yaml` no
longer treats `sync-status-queued` as a resting state: it is transient,
drained on the engine's own cadence. Against a local Supabase stack the
drain is fast enough that even a short post-write `extendedWaitUntil` races
the engine and flakes both ways (caught mid-transition or missed entirely
because it already reached `synced`) — so the flow drops the intermediate
`queued` assert entirely rather than chase a race window. It instead adds a
terminal `sync-status-synced` assert via `extendedWaitUntil` (30s, tolerating
a transient `sync-status-syncing` frame in between) once back on Today — the
stronger claim the engine now makes true: the whole section run (report
creation + every section write) drains to `synced`, which can only pass if
each write enqueued AND drained.

## Register validation + set-password deep-link error — `register-validation.yaml`

The one flow that runs UNAUTHENTICATED throughout — it does not
`runFlow: _launch-and-signin.yaml`, because that preamble signs in with the
demo superintendent and lands on `screen-today`; this flow needs the login
screen itself, reached via `login-register`. The dev-client-launcher handling
is duplicated from `_launch-and-signin.yaml`'s first block rather than
extracted, since the two flows diverge immediately after it — a third flow
needing "reach the login screen only" is the trigger to pull that shared
prefix into its own file.

Covers, in order:

- `login-register` navigates from the login screen to the register screen.
- An empty-form `register-submit` is blocked client-side
  (`validateRegistration`, `src/auth/registrationValidation.ts`) before any
  network call — `register-error` only renders from a server/network failure
  in `submit()` (`app/(auth)/register.tsx`), so it never appears here, and the
  per-field error `Text` nodes carry no `testID`. The provable, testID-only
  signal is that the form stays put: `register-company-name` and
  `register-submit` remain visible and `register-done-heading` (the "check
  your email" success state) stays absent.
- Filling the three fields and tapping `register-back` returns to the login
  screen (`login-submit` visible again) without submitting.
- `openLink: worklog://set-password#error=access_denied` proves a denied or
  malformed auth deep link surfaces the screen's generic `set-password-error`
  copy — never GoTrue's raw, attacker-controlled `error_description`
  (`src/auth/authLink.ts`).

**Not listed in `.eas/workflows/e2e-android.yml`'s `flow_path` yet.** Every
flow currently in CI either signs in via the shared demo-login preamble or
(offline-reconcile) depends on it having just run; this is the first flow
that deliberately never signs in. Nothing about it depends on the CI backend
state (no report/project rows touched), so adding it is low-risk, but that
wiring is left for whoever next touches the CI flow list rather than bundled
into this port.
