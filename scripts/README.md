# `scripts/` entry surface

This file is the single declaration of the `scripts/` entry surface. An entry is a
`.mjs` program at the `scripts/` root that a reviewed caller invokes as a program
by path. Modules that only other programs import live in
[`lib/`](lib/), and their Node tests live in [`../test/scripts/`](../test/scripts/).

`npm run check` enforces the table below with
[`../test/scripts/entry-manifest.test.mjs`](../test/scripts/entry-manifest.test.mjs):
a root file without a row, a test under `scripts/`, a module without a production
importer, an undeclared invocation, a caller that no longer invokes its file, or a
credential class that disagrees with the job all fail the check by name. The table
is the declaration a reviewer audits; the check is what keeps it true.

## Entry manifest

One row per (entry, caller) pair, 25 rows over 18 entries. The file name is
relative to this directory.

| Entry | Caller | Credential | Proof |
| --- | --- | --- | --- |
| `agent-verify-operation.mjs` | `workflow:.github/workflows/mutate.yml@verify` | none | The only pre-credential reader of the AnyWear-Agent release: proves the immutable release and its exactly-three asset names, downloads the two documents `deploy-agent` acts on, strictly loads both, and replays the sealed `service_contract` — the `api` gitlink and the anchored `MINIMUM_CLIENT_VERSION` line — on the declared Service revision, all under one read-only two-repository App token with no environment, no OIDC identity and no AWS call. |
| `audit-production.mjs` | `package:audit:prod` | none | Scans the production dependency set with no suppression: every advisory the report names is printed as `<package>: <advisory id> (<severity>)`, and only a `high` or `critical` advisory fails the run; `check.yml` runs it before `npm run check`, so a new high- or critical-severity runtime dependency fails the merge that would produce an operation. |
| `aws-operation.mjs` | `shell:.github/scripts/operation-hook.sh` | inherited | Re-validates the operation's inputs and allowed actions for every `aws` call inside a one-shot task (`BASH_ENV` set by `runtime-operation.mjs`), so the task cannot issue an action its operation was not reviewed for. |
| `check-operation.mjs` | `workflow:.github/workflows/mutate.yml@preflight` | none | Refuses a forbidden operation, a mismatched Service artifact identity, an out-of-scope changed stack and a Client publication identity on any other operation, before the run can hold an environment or an OIDC token. |
| `check-operation.mjs` | `workflow:.github/workflows/runtime.yml@preflight` | none | Same admission without the artifact-identity branch: `state` can only be the read-only operation. |
| `check-operation.mjs` | `action:.github/actions/verify-operation/action.yml` | none | Re-runs the admission in the credential-free `verify` job, so the release read starts only after the operation and its identity are accepted. |
| `check-operation.mjs` | `action:.github/actions/deploy-operation/action.yml` | oidc-session | The credential job's own admission step for a read-only `state` run, which has no `verify` job. |
| `check-operation.mjs` | `shell:.github/scripts/run-one-shot-task.sh` | inherited | Re-validates the operation immediately before the task script registers an ECS task definition, so a spawned shell cannot run under another operation's context. |
| `client-publication.mjs` | `workflow:.github/workflows/mutate.yml@verify` | none | `verify` mode: proves the AnyWear-Client publisher run, its `build`/`verify` jobs and its `client-dist` artifact over REST with a read-only Client App token, recomputes the bundle-manifest digest against the dispatched value and writes the verified tree for the transport artifact — with no environment, no OIDC identity and no AWS call. |
| `client-publication.mjs` | `workflow:.github/workflows/mutate.yml@deploy` | oidc-session | `publish` mode: re-hashes the travelled bundle, assumes `beta-client-publish-role` under a read-only resolution session, refuses a live interface that differs from the built one before the first write, then performs the one `s3 sync --delete` and CloudFront invalidation under the narrowed session and writes the publication record. Every AWS call is checked against `assertAwsAllowed` first. |
| `create-test-inputs.mjs` | `workflow:.github/workflows/check.yml@source` | none | Writes the three fixture bytes the stage base consumes so a synthesis uses the same Lambda asset identities as a real release; no credential, no live read. |
| `ecr-retention.mjs` | `runbook:docs/runbooks/cutover-and-recovery.md` | operator | Verifies the effective lifecycle policy, the protected current/rollback digests and a completed expiration preview — retention as a read-back a human records. |
| `local-artifact-inputs.mjs` | `cdk:lib/artifact-inputs.ts` | synth | The only strict parse of the Service-built Lambda bundles' runtime policy; the CDK app cannot synthesize the stage base from malformed bytes, and the deploy job's byte proof loads the same bytes through the same function (spawned from `bin/infra.ts` in the credential job). |
| `production-preflight.mjs` | `workflow:.github/workflows/production.yml@promotion` | none | Resolves the reviewed Production release identity, the sealed stable release and the AnyWear-E2E `full` gate run this promotion dispatched and holds, before any Production credential; no environment, no `id-token`, and no gate artifact or verifier checkout. |
| `promote-production.mjs` | `workflow:.github/workflows/production.yml@promotion` | none | The source blocker: fails before `npm ci`, the App token or any credential, so no activation variable can enable Production. |
| `prove-release-bytes.mjs` | `action:.github/actions/deploy-operation/action.yml` | oidc-session | The `deploy-operation` composite's first step: re-derives the dispatch, requires the digest set to equal the operation's consumed set, hashes each travelled byte once and strictly loads the schema asset or policy before the step that requests an OIDC token. |
| `e2e-agent-identity.mjs` | `workflow:.github/workflows/mutate.yml@e2e-gate` | none | The gate job's credential-free live-agent read (#416): one `GET <AGENT_URL>/chat/health` with `Accept: application/json` and `Cache-Control: no-cache` under a 15-second timeout, freezing `agent_url`, `agent_commit` and `agent_image_digest` as step outputs. A `503`, any other status, a timeout or transport failure, bad JSON or a malformed identity fails the step before the App-token mint, so the automatic chain dispatches no service-only run and the error names the endpoint, the cause and the remedy. |
| `e2e-admission.mjs` | `workflow:.github/workflows/mutate.yml@deploy` | oidc-session | The pre-mutation admission read: reads one page of the AnyWear-E2E repository's own run list (`/actions/runs?per_page=100`) per poll and filters it client-side on each run's `path`, `display_title` prefix and nonterminal status, waits while a `full` gate run exists, and refuses at a 30-minute budget by naming the holder's run URL and status; a failed or malformed listing never opens the gate, and the read runs before the release-byte download and the mutating composite. |
| `e2e-dispatch.mjs` | `workflow:.github/workflows/mutate.yml@e2e-gate` | none | Dispatches the AnyWear-E2E `beta-e2e.yml` gate run with exactly one App token narrowed to AnyWear-E2E `actions: write`; no environment, no OIDC, no AWS permission. It exposes the created run's id and URL and the dispatch receipt (`created`, `not_submitted` or `acceptance_unknown`) to the observation step that follows it, which is the job's last step. |
| `e2e-observe.mjs` | `workflow:.github/workflows/mutate.yml@e2e-gate` | none | The gate job's last step: reads the dispatched E2E gate run to a terminal state under a 55-minute ceiling and records exactly one `passed`, `failed` or `unobserved` outcome in the step summary and the step output. `unobserved` means no verdict was formed — the dispatched run could not be read — so the step exits non-zero. |
| `e2e-observe.mjs` | `workflow:.github/workflows/schedule.yml@e2e-gate` | none | The scheduled entry's gate job reuses the same ceiling and recorder: exactly one `passed`, `failed` or `unobserved` line for the dispatched reconcile, smoke or full, in the step summary and as the `outcome` job output. |
| `runtime-operation.mjs` | `action:.github/actions/deploy-operation/action.yml` | oidc-session | The only program that reads the Actions OIDC token and calls `sts assume-role-with-web-identity` with an operation-specific session policy; it executes after the byte proof. It also dispatches the manual reverse-0041 operation, whose candidate/attestation, quiescence, snapshot, baseline and postcondition gates live in `scripts/lib/reverse-0041.mjs`. |
| `schedule-e2e.mjs` | `workflow:.github/workflows/schedule.yml@preflight` | none | `validate` mode: proves reviewed main, the open stage switch and the operation/input scope — `full` requires a 40-hex `expected_service_commit`, may carry the optional `expected_client_commit` and the optional agent triple `expected_agent_commit`, `expected_agent_image_digest` and `agent_url`, given together, and only `full` accepts these inputs — before the gate job can mint a token. |
| `schedule-e2e.mjs` | `workflow:.github/workflows/schedule.yml@e2e-gate` | none | `dispatch` mode: maps `reconcile`/`smoke`/`full` to `scheduled`/`deploy-smoke`/`release-gate`, dispatches on every invocation with the same by-id verification the deploy chain uses rather than adopting an active run, and exposes the created run to the observation. |
| `verify-operation-inputs.mjs` | `action:.github/actions/verify-operation/action.yml` | none | The only pre-credential reader of the Service release: read-only App token, exactly the consumed names, bytes published and `release_assets` written; no environment, no OIDC. |

## Data files

Non-entry files at the `scripts/` root. They are data, not programs: no caller
invokes them, and the entry manifest does not list them.

| File | Consumer |
| --- | --- |
| `README.md` | This file: the single declaration of the entry surface, read by `test/scripts/entry-manifest.test.mjs`. |
| `authorization-non-coverage.json` | No consumer in this repository; cited by AnyWear-Meta's `deployment_authorization_surface.md`. |

## Caller kinds

| Kind | Site grammar | Why it exists |
| --- | --- | --- |
| workflow | `.github/workflows/<file>.yml@<job>` | a `run:` step in a job |
| action | `.github/actions/<dir>/action.yml` | a composite `run:` step |
| shell | `.github/scripts/<file>.sh` | a non-comment line in a hook |
| package | `<script name>` in `package.json` | a repository command |
| runbook | `README.md`, `AGENTS.md`, or `docs/**/*.md` | an operator CLI with no workflow caller |
| cdk | `lib/<file>.ts` | the CDK application spawns the program (`bin/infra.ts` → `lib/artifact-inputs.ts` → `scripts/local-artifact-inputs.mjs`) |

## Layout rules

- **An entry stays at the `scripts/` root.** Only a reviewed caller that invokes
  the file as a program by path earns a row here. A new root `.mjs` without a row
  fails `npm run check`.
- **A module lives in `lib/`.** `scripts/lib/` is Node ESM imported only by the
  entries and by other modules. A module may import `scripts/lib/*.mjs` and
  `lib/contracts.mjs`, never `lib/*.ts`; it must have at least one non-test
  importer, must not carry a `process.argv[1]` main guard, and any repository-root
  anchor it computes from its own location steps up two levels.
- **A Node test lives in `test/scripts/`.** No `*.test.mjs` file may sit under
  `scripts/` at any depth. `npm run check` runs `test/scripts/*.test.mjs`,
  `test/contracts/*.test.mjs` and `.github/scripts/*.test.mjs`.
- **One definition per shared constant.** `BASE_STACK`, `SSM_GET_PARAMETERS_LIMIT`,
  `SERVICE_REPOSITORY` and `INFRA_REPOSITORY` are each defined once; a re-export is
  not a definition.
- **`README.md` and `authorization-non-coverage.json` are data.** A new non-entry
  file at the `scripts/` root fails the check until the data table declares it.
