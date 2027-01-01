# Infrastructure cutover and recovery

This is a reviewed procedure for [AnyWear #54](https://github.com/git-malu/AnyWear/issues/54),
not a record of completed AWS actions. Record execution, original resources,
release decisions and exact recovery outcomes in the issue and protected run
artifacts. The [Beta operation runbook](beta-infrastructure.md) owns normal inputs.

The procedure's accepted #54 boundary is now recorded: Infra owns the sole
operational Beta queue, while Service owns application/migration/verification
source and immutable artifacts. The named legacy Beta role has deny-only trust
with zero inline or attached grants. This does not claim account-wide IAM
exclusivity or Beta resource isolation; the inherited Dev wildcard E2E subject,
`cdk-*` assume-role chain and CloudFormation `AdministratorAccess` execution
role remain outside scope.

## Foundation-only bootstrap

The initial artifact publisher role must exist before Service can produce sealed
inputs for application CDK. In a separately assigned Foundation/account-IAM
operator allocation, check out the reviewed full Infra source, verify AWS account and
`ap-east-1`, and compare the existing Foundation Original template, physical map,
effective OIDC/role policies and proposed synth. `deployScope=foundation` omits
application/Billing construction and skips the Service artifact loader:

```sh
npm ci
npm run build
npx cdk synth AnyWearFoundationStack -c deployScope=foundation
```

After review of that exact source/diff and recording the operator/writer window,
the existing authorized operator can reconcile only Foundation:

```sh
npx cdk deploy AnyWearFoundationStack --exclusively \
  -c deployScope=foundation \
  --require-approval never
```

There is one CLI synthesis path and no identity-phase or role-source switch:
issue #382 deleted both context keys, and `bin/infra.ts` now fails synthesis when
either is present. Foundation is bound to account `650880818323`/`ap-east-1` for
every scope. The live Foundation Original contains only the
provider/helpers/metadata plus the six dedicated Beta roles. Dev belongs to
`AnyWearInfraStack-dev`, Beta is outside Foundation, and no Prod pipeline role
exists. Those three identities stay untouched and are never imported or adopted;
retiring them is a separate effective-IAM write, not a synthesis mode, and the
reason is recorded at the deleted role loop in
[`lib/foundation-stack.ts`](../../lib/foundation-stack.ts). Ordinary runtime uses
the same one path for all CDK construction, avoiding a later collision.

This creates the six dedicated roles while retaining the old Beta trust/grants.
Read back roles, immutable OIDC subjects and effective policies before configuring
consumers. Keep the old executor usable until its jobs and rollback obligations
have ended. Ordinary `mutate.yml` deployment later requires the reviewed sealed
Service artifact identity; that requirement does not apply to this explicit
Foundation-only operator path.
`deployScope=billing` similarly synthesizes only Billing and requires its separately
assigned `us-east-1` window.

Use existing authorized operator credentials for bootstrap. Do not run `cdk
bootstrap`, create a wider deployment policy, expand bootstrap trust, substitute a
shared principal or onboard Production to resolve a missing role/input.

The baseline CDK CloudFormation execution role has `AdministratorAccess` and no
permissions boundary. The new deploy role's exact bootstrap-role assumption list
therefore leads to transitive account-wide deployment authority. Direct runtime,
Client, Service and E2E policies are narrower; the deploy chain is not a Beta
resource security boundary. Inventory the deployed bootstrap assume/pass chain,
inline/managed policies and execution role before authorizing that chain. A future
permissions-boundary/bootstrap redesign needs its own accepted scope and diff.

## Direct artifact identity

After #158 step C there is no committed selection and no cross-repository native
asset verification. `deploy-platform`, `deploy-runtime`, `restore-release` and
`migrate` take one reviewed Service artifact identity (`service_artifact_tag` +
`service_commit`). A source PR
reviews the tag and the Service commit; the release and its tag ref are then read
over the REST API with a read-only token (the tag must resolve to that commit,
`draft=false`, `immutable=true`, and the operation's consumed files must be
present, uploaded and digest-valid; extras such as the retired legacy
manifest are ignored), and only those files are downloaded: the three Lambda bundles
and the runtime policy (`pre-sign-up.zip`, `post-confirmation.zip`,
`e2e-test-control.zip`, `runtime-policy.json`) for the stage-base operations, and only
`service-schema.json` for `deploy-runtime` and `migrate`. The deploy job
re-hashes each travelled byte once against those published digests before any
credential, then resolves the release tag, Service commit and the ECR digest of the
immutable `service-artifacts-<service_commit>` tag into the deploy's log and the
stack's parameters. Every other operation rejects an artifact identity. No operation
writes a deployment record (#207): the run, the Environment deployment, the
stack's own events and the release/ECR identities are the audit facts.

The protected Beta job first checks exact main/workflow/account/region and
operation, plus the artifact identity only for `deploy-platform`, `deploy-runtime`,
`restore-release` and `migrate`,
with explicit retention protection only for CDK families and fixed protected source
context for other entries. It then reads the artifact identity and downloads the
files it consumes, and the deploy job immediately re-hashes each downloaded
byte once before any credential, and only then obtains
operation-specific restricted AWS OIDC sessions. Final qualification also uses a restricted session, not a role-wide
credential action. The CLI
uses a fresh external empty config and fixes telemetry off, excluding ambient
credentials, debug/config/Git/Node overrides. Source CI pins CLI 2.101.0 and
reproduces its original relative device-id write in a credential-free isolated
Linux network namespace; the fixed environment must preserve strict clean source.

A direct invocation uses the same reviewed inputs through the workflow:

```sh
gh workflow run mutate.yml --repo anywear-ai/AnyWear-Infra \
  -f operation=deploy-platform \
  -f service_artifact_tag="$SERVICE_ARTIFACT_TAG" -f service_commit="$SERVICE_COMMIT"
```

There is no publication Actions ZIP, executable candidate/receipt/handshake,
mandatory issue-comment URL, writer token or expiry field in this path. The
reviewed release tag/commit and the release-digest byte proof replace that ceremony. This source interface does not authorize the #54 cutover, which still
requires one rollout writer, resource cessation and the separately
reviewed maintenance/recovery plan. Foundation-only bootstrap remains below its
existing separately allocated operator boundary and requires no Service artifact.

## Bootstrap ECR retention without a sealed-input cycle

GitHub immutable releases do not stop ECR's count-based garbage collection.
Protect the existing current and required rollback digests before old-writer
retirement. The first sealed artifact publisher may require proof of the protected
policy before application CDK can consume that release. Break this cycle with a
bounded initial operator procedure, not wider bootstrap permissions.

In a separately reviewed ECR maintenance window, bind the exact account/repository,
policy content hash, current/rollback `(service_sha, digest)` list and existing
authorized operator. Freeze conflicting image publishers and deployments. Save
the original `get-lifecycle-policy` response, its exact `lifecyclePolicyText` bytes
and canonical hash, image/tag inventory and original policy absence if applicable.
Preserve this outside the removable worktree and in protected evidence.

The target Beta policy is exactly:

```json
{
  "rules": [
    {
      "rulePriority": 1,
      "selection": {
        "tagStatus": "tagged",
        "tagPrefixList": ["protected-service-"],
        "countType": "imageCountMoreThan",
        "countNumber": 1000
      },
      "action": { "type": "expire" }
    },
    {
      "rulePriority": 2,
      "selection": {
        "tagStatus": "any",
        "countType": "imageCountMoreThan",
        "countNumber": 30
      },
      "action": { "type": "expire" }
    }
  ]
}
```

Its canonical content SHA-256 is
`2d589aee6958df20f54de927bf1efc11db94e49c8516793d2c874cc97b57976e`.
This identifies the reviewed target text; authenticated readback must establish
that the effective repository policy has the same hash.

1. Verify each required digest is still present. Retrieve its exact OCI manifest
   with `ecr batch-get-image`; preserve exact manifest bytes and verify their hash
   matches the selected digest. Add `protected-service-<full-Service-sha>` with
   `ecr put-image` against those same bytes. Verify the returned digest and exact
   tag; an existing tag pointing elsewhere fails. Do not rebuild, upload layers,
   retag an unrelated image or replace immutable tags.
2. Inventory all images/tags and verify the protected digest count is at most 256.
   The priority-1 threshold of 1000 leaves at least 744 images of headroom. Tag
   ordering protects qualifying digests from the lower-priority any-image rule;
   protection remains contingent on the reviewed bound and exact effective policy.
3. Preview the reviewed target policy using `ecr start-lifecycle-policy-preview`
   with its exact policy text. Wait for `COMPLETE`, retrieve every preview result
   and reject any `EXPIRE` action for a current/rollback digest. Do not accept an
   in-progress/failed preview or partial paginated inventory.
4. The assigned existing operator applies only that reviewed policy with `ecr
   put-lifecycle-policy`. Re-read its canonical hash, exact tags and all required
   digests, preview the effective policy again, and verify the policy has not
   changed during preview. Preserve both policy readbacks and preview results.
5. Under explicitly authorized Infra execution, `node scripts/ecr-retention.mjs required-images.json`
   validates the same rules/tags/bounds and completed preview, using
   `ECR_RETENTION_VERIFIED_POLICY_SHA256` to bind the approved hash. The required
   file is an array of exact `service_sha`/`digest` objects. The runtime role can
   tag existing manifests and preview/read the policy; it cannot directly replace
   the policy or upload/delete images. Initial policy installation uses the
   separately assigned existing operator, not an expanded runtime role.
6. Publish/import the sealed Service baseline with the verified policy hash and
   protected current/rollback list, then deploy the stage base through the
   ordinary workflow described above with the reviewed Service artifact identity.
   Reconcile Platform later with the same live artifacts and explicit
   `ecrImageRetention=true`, so CDK owns
   the identical policy. Never deploy the default `false` context over the staged
   protection.

Recheck digest/tag presence, effective hash and preview immediately before
deployment/rollback and after any authorized image publication. If the inventory
exceeds the bound or any check changes, hold release/retirement and schedule
repair; never silently raise the threshold or discard a rollback digest.

If policy installation must be reversed, keep writers frozen, recheck that the
saved old policy would not expire required digests, and obtain the explicit
recovery writer for that exact original policy. Restore saved policy bytes
with the existing authorized operator, or restore absence only when absence was
the captured original state. Read back and hash the result, recheck digests and
record the failed protection attempt plus recovery result. Restoring a policy
does not restore an expired image. Keep new activation and old-role retirement
closed until a reviewed protection condition is available again.

## Application-preserving ownership cutover

Capture live Original CFN templates and physical resource maps independently from
the source-synth matrix. Preserve stack/construct/logical/resource identities,
SSM names and runtime values, exports, endpoints and unchanged database
behavior. The legacy `AnyWearInfraStack-dev` is outside this migration.

The baseline import retains independently proven component producers. Preserve
the already deployed Lambda ZIP bytes, their `index.js` and source maps, exact
bootstrap bucket/key, ZIP SHA-256/live `CodeSha256`, original protected build source,
lock/toolchain inputs and original run/attempt. A later recovery or equal source
contents does not invent build provenance. Keep imported image, policy and schema
producer sources separate from the release publisher's workflow SHA/run.

After roles and consumers are proved, freeze old Service infrastructure writers
and conflicting Client/E2E operations, verify cessation, then assign Infra one
runtime allocation. The first Infra reconcile uses the same live image, Client,
Lambda bytes and policy. Review real change sets/diffs against original physical
identities; source-matrix equality alone does not authorize a replacement.
Verify stable independent Client publication through existing CFN/SSM outputs.
Retain the original templates, selected assets and usable recovery writer.

Exercise reviewed `restore-release` as the Platform recovery path; it deploys only
`AnyWearPlatformStack-beta` and leaves the Runtime slice to this repository's
`deploy-runtime` operation. It does not run down migrations and it never
verifies a candidate release. (The former `deploy-workload` path no longer exists
in Infra; #166 renamed the slice to `AnyWearRuntimeStack-beta`, and since #195 the
slice's CDK source and deploy chain are in this repository.)
`restore-release` requires an existing terminal Runtime stack ("start first")
before CFN, reads the Runtime terminal before and after its own deploy, and
redeploys only Platform; stable stack status is required for the CloudFormation
mutation itself. It reads no admission state after #213: the tester allowlist
constrains registration only, so it is neither a precondition nor a postcondition
of a Platform recovery. Failures preserve observed state and require an explicitly
reviewed recovery; no automatic sibling deploy or revert occurs.

Admission after #213 is one input: `/anywear/beta/tester_allowlist` (a JSON array
of at most 50 exact emails within 4096 bytes, default `[]`), read only by Cognito
`PreSignUp` at registration. There is no mode, no window and no expiry.
`admission-status` reads the tester count and hash through the deployed Service
lifecycle `status` command and compares them with one SSM read-back;
`add-testers`/`set-testers` perform one SSM write with no admission or lifecycle
precondition and the same read-back. `migrate`, `restore-release` and
`runtime.yml state` carry no admission precondition and read no admission state.

Current dispatches use `mutate.yml` for maintenance, `deploy-egress`/
`delete-egress` for the disposable network edge, and `restore-release`. Beta
stops by deleting Runtime then Egress and starts by recreating Egress then
Runtime; the persistent Platform stack is never deleted and no stopped Platform template
exists. After a change, read the run's job/step conclusions, the `beta`
Environment deployment and the scoped stack's CloudFormation events; the E2E gate
consumes no Infra record and reads the live tuple before and after its suite. Read-only
`runtime.yml` `state` remains available with the stage switch closed, including
recovery diagnosis, and cannot start tasks or qualify database/schema state.

At the time, the bounded #54 practical recovery was executed as [stop
37886520975](https://github.com/git-malu/AnyWear-Infra/actions/runs/37886520975)
then [start 37887802281](https://github.com/git-malu/AnyWear-Infra/actions/runs/37887802281),
both with historical Infra producer `bafc3072ea6aee2d5193009c014cb1cf04b43848`
and coherent Service release `407218593`. Both lifecycle entry points are retired,
and #166 replaced the resident direction with the three-stack stop/start, so that
sequence is preserved history, not current guidance. This
does not exercise `restore-release` or automatic failure recovery. Historical release
`406706155` remains preserved evidence but is byte-incoherent and cannot be selected
for current rollback. Do not relabel the observed Client/Service tuple or historical
Infra producer as a newer documentation or executor revision.

For an ownership failure, suspend the new writer, enumerate its running tasks/CFN
operations and verify cessation. Restore the recorded legacy source/templates/
assets with exactly one old recovery writer. Do not relabel original Service-era
evidence as Infra-produced. No retired strict sampler/drill matrix is reintroduced
as a #54 gate.

## Retirement and final qualification

Retirement of the Dev/Beta/Prod pipeline roles is a separate effective-IAM write,
not a synthesis mode. The one reviewed synthesis path neither imports nor adopts
those identities, and the reason it must not is recorded at the deleted role loop
in [`lib/foundation-stack.ts`](../../lib/foundation-stack.ts); read that comment
before planning the write. After rehearsal and rollback acceptance, schedule this
retirement separately from Beta runtime and billing.

The identities are not CloudFormation resources of the current stacks, so the
stack templates neither own nor report them. This is the live attachment
inventory to reconcile:

| Identity | Live attachment | Where it lives |
| --- | --- | --- |
| `beta-github-actions-pipeline-role` | inline policy `PolicyAnyWearPlatformStackbetaGitHubActionsPipelineRole33FBEE94` | written by the `AnyWearPlatformStack-beta` updates that grant through the imported role |
| `beta-github-actions-pipeline-role` | managed policy `AnyWearPlatformStack-beta-BetaPipelineTaskEvidencePolicyE467DA3F-sWu7Ehg6V0vc` | `BetaPipelineTaskEvidencePolicy` in [`lib/platform-stack.ts`](../../lib/platform-stack.ts) |
| `dev-github-actions-pipeline-role` | the role and its attached policies | a resource of `AnyWearInfraStack-dev` |
| `prod-github-actions-pipeline-role` | none | the role does not exist |

There is no `AnyWearBetaPipelineBaseline` policy. The earlier runbook listed it as
a required inventory item; the live account has no local policy of that name
(`aws iam list-policies --scope Local` returns none), so the item is deleted
rather than carried forward as a phantom.

The write is performed by a separately reviewed, independently authorized IAM
writer, not by this repository's operations:

1. Enumerate every policy and trust attachment on the three identities, including
   the two Beta attachments above and the Dev role's own policy set, and record
   the exact ARNs and document hashes.
2. Stop the active executor and nested cleanup helpers, cut over every consumer,
   and verify cessation; a timeout does not establish it.
3. Remove the recorded attachments and then the roles with that one writer. Do not
   use a synthesis mode or a `deploy-foundation`, `deploy-platform` or
   `restore-release` run to do it: no operation in this repository imports,
   adopts or retires them.
4. Read effective authorization back after the write and confirm no session,
   consumer or workflow still resolves the identities. Preserve the read-back with
   the run evidence.

Verify Service cannot assume CDK roles, Client cannot push Service
images/deploy CFN, and E2E cannot reconcile infrastructure. Retire Service CDK/runtime
entry points only after their recovery obligations and consumer migrations finish.

Observe new post-retirement Original templates and actual runtime identities from
the run's conclusions, the Environment deployment and the stacks' own events, then
run final
E2E v3 qualification in its scheduled window: it reads the deployed tuple and
takes its own authenticated before/after observations. Pre-retirement
rehearsal hashes cannot substitute. Preserve the run ids and conclusions,
sealed Service artifact identities, signed releases and publisher identities, authenticated
before/after observations and exact source/run/attempt/artifact hashes before root
registration, repository reconciliation or resource cleanup.

The accepted final correctness evidence is [E2E run
37949887097](https://github.com/git-malu/AnyWear-E2E/actions/runs/37949887097),
attempt `1`, with correlated Service cleanup [run
37950914153](https://github.com/git-malu/AnyWear-Service/actions/runs/37950914153)
and final admission closure [Infra run
37951949885](https://github.com/git-malu/AnyWear-Infra/actions/runs/37951949885).
The deployed Client `8320db0816b1c2d36e79a583160548744fd3d8c0`, Service
`ab211c8212444b735e614ef9a74f184d24744d6b` and historical Infra observer
`bafc3072ea6aee2d5193009c014cb1cf04b43848` remain distinct from the newer
qualification/cleanup executor heads. The suite intentionally skipped public
registration under closed intake; the observed provider timeout/retry case is a
correctness observation, not a latency SLA or a provider/network diagnosis.

Production deployment and readiness gates remain disabled. The workflow has a
source blocker before AWS credential assumption: changing an activation variable
cannot establish its missing target-account/runtime/verifier contract. A separately
reviewed onboarding PR must complete that contract before removing the blocker.
Future promotion also requires a sealed stable Service release, a completed-success
E2E `full` gate run naming the reviewed release tuple, digest-preserving promotion
and the scan policy. Artifact
prereleases, legacy v1 records or a Beta bootstrap do not activate that path.
#54 makes no Production execution claim.

There is no inactive Platform deployment path. Every protected Platform deploy requires a
terminal Platform stack and a terminal Runtime stack when Runtime exists; the
postcondition is exactly that observed state, not a `BetaActive` output. A Platform
mutation fails closed while Runtime is non-terminal (one writer). Preserve actual
stack statuses and Runtime existence on failure.

## #559 checkpoint-memory candidate: declarations and gates only

Issue #559 brings durable LangGraph checkpoint memory to the Stylist chat. The
approved design is ADR-0059 and its companion contract (merged Meta PR #423); this
repository's Development change delivers **candidate declarations and gates only**.
No setup, reverse-0041, schema-9 migration, deployment or qualification has been
run, and no workflow dispatch can reach the three candidate operations described
here.

### What Infra consumes from the Agent artifact

The existing sealed `agent-schema.json` (the same three-asset `agent-artifacts-<commit>`
release, no fourth asset) gains one required top-level member, `checkpointer`. Infra
refuses an Agent artifact that lacks it or differs from the reviewed declaration:
the official saver is `@langchain/langgraph-checkpoint-postgres@1.2.0` in schema
`agent_checkpoints`, with tables `checkpoint_migrations`, `checkpoints`,
`checkpoint_blobs` and `checkpoint_writes` and official migration rows `0..5`. The
setup entry point is the existing `node dist/agent-migrate.js` one-shot (never a new
parallel setup command); its Agent-owned process holds PostgreSQL session advisory
lock `559005590001` around official `setup()` and verification. Runtime replicas
never call setup: Agent `/readyz` and `/chat/readyz` must fail closed on missing,
extra, gapped or divergent official migration rows or unreadable tables. Upgrades
are forward-only through a new reviewed Agent setup.

`agent-verify-operation.mjs` strictly loads this declaration before any credential;
`prove-release-bytes.mjs` and the deploy schema gate load the same validator. A
#554/v7 artifact without the declaration is refused.

Under the approved A2 follow-up (Meta PR #429, merge
`e465264bd08ec19fe106bbf52a057307b95e4892`) the sealed `agent-schema.json` tuple
moves to Agent **schema 9**: `current_version`, `minimum_version` and
`minimum_migration_count` are all 9 and the journal has 9 entries. The generated
idx 8 migration adds only nullable `chat.reply_attempts` checkpoint pointer
columns (`claim_checkpoint_id`, `candidate_checkpoint_id`; no default, no
backfill, no new table or index). The verify job refuses a schema-8 asset;
`/chat/health.schema_version` must be 9. Service remains schema 34/journal 41 and
the official saver setup/tables/migrations are unchanged.

### Candidate operations (not registered, not dispatchable)

- `setup-agent-checkpoints` is the separately authorized candidate operation that
  invokes the existing `agent-migrate` family vector once under the Agent artifact
  identity. It requires the separate operation name, the explicit
  `CHECKPOINT_SETUP_AUTHORIZED=true` flag, a recorded maintenance window, the valid
  declaration, proven quiescence and a read-only pre/post probe.
- `recover-service-0041` is the separately authorized candidate operation for
  Recovery-A. It requires `RECOVERY_A_AUTHORIZED=true`, the Service's two
  confirmation variables `RECOVERY_A_MAINTENANCE_WINDOW_ID` and
  `RECOVERY_A_SNAPSHOT_IDENTIFIER` (both trimmed, non-empty), the sealed
  schema-34/journal-41 Service candidate artifact, quiescence and a verified
  snapshot, then launches the Service-owned `node dist/reverse-0041.js` one-shot
  (Service PR #218 head `359d28039bf8a730098be1490329a3de9378c350`) exactly once.
  It consumes the real stdout JSON lines: one optional `reverse_0041_evidence`
  line (schema 35 / journal 42 / 41-entry local journal, exact 0041
  `journal_row_0041` hash+created_at, catalog 31 columns / 8 constraints / 10
  indexes with digests, **zero** `service_actions_rows`, **zero**
  `outfit_generations_service_action_links` / `async_tasks_service_action_links`,
  **zero** `legacy_action_tasks` / `legacy_action_generations`, recorded
  `active_work`, and a self-consistent preservation digest) then exactly one
  `reverse_0041_completed` | `reverse_0041_refused` | `reverse_0041_indeterminate`
  line with exit 0 / 2 / 3. A refusal is never success; indeterminate is a
  committed-outcome-unknown error and is never retried blindly. A completed result
  requires `REVERSE_0041_OK`, the exact 35/42 → 34/41 fields, the actual deleted
  journal id and the same preservation digest, followed by a read-only
  `anywear_applied_schema` post-state record showing schema 34 / journal 41 and
  all 41 rows equal to the candidate journal. Leaving schema 35 is not compliant.
  Service owns the transaction under migration advisory lock `2031001`; Infra
  never sends SQL.

None of these candidate operation names appears in `workflowOperations`,
`operationRoles`, `mutate.yml` or a `runtime-operation.mjs` branch. The gates live in
`scripts/lib/checkpoint-memory.mjs` with dependency-injected AWS/GitHub boundaries
and tests that mock them; registering a manual dispatch with an explicit
authorization input remains a later, separately reviewed change. The existing
`deploy-agent` and `migrate` vectors were not widened.

### Candidate tuple and caps

The candidate tuple is Client compiled **28**, Agent chat floor **28** and Service
global compiled floor **27**. `GET /chat/capabilities` advertises
`chat_protocol: "durable-checkpoint-v1"`, `durable_checkpoint` v1 and
`checkpoint_memory` v1 at `min_client_version: 28` (and top-level
`min_client_version: 28`). `/chat/health.minimum_client_version` keeps its approved
existing meaning: the **Service global floor** (27, equal to the sealed
`service_contract.client_version`) — it is **not** the Agent chat floor. Infra
replays the actual chat-floor source at the immutable Agent commit
(`src/chat/types.ts`: `CHAT_MIN_CLIENT_VERSION` and the capability declarations) to
require chat floor 28; `/chat/health` must also carry `chat_protocol` and A2 Agent
schema 9. Gates refuse Client compiled 26, Agent schema 8 and 7, and Service
schema 35.
`deploy-agent` requires the live Service floor to be at least 27 (health
`minimum_client_version` >= 27 equal to the sealed contract floor) and the
deployed `/chat/health` to carry the new protocol and schema 9; the
credential-free verify job refuses an Agent whose replayed chat floor is below 28
and a sealed schema asset below 9/9/9. `publish-client` requires the bundle's
`client_version` at least 28. Nothing has been published, deployed or accepted,
and no old #554 artifact is reused.

### A2 follow-up: Agent schema 8 → 9 writer-drain cutover (candidate gate, not dispatchable)

The approved A2 follow-up adds `cutover-agent-schema9`, a separate, explicitly
authorized candidate operation requiring `AGENT_SCHEMA9_CUTOVER_AUTHORIZED=true`
and a recorded `AGENT_SCHEMA9_MAINTENANCE_WINDOW_ID`. It is not registered in
`workflowOperations`, `operationRoles`, `mutate.yml` or a `runtime-operation.mjs`
branch. Those env flags are authorization only and are never proof.

**Infra-owned trusted read-only collector.** `collectAgentSchema9CutoverEvidence`
performs the checks itself; a caller-supplied `drain` payload is not accepted.
Inside the same gated cutover operation it:

- observes old-writer quiescence through read-only stack/ECS reads (terminal
  stacks, all Agent/Runtime services scaled 0/0/0, zero RUNNING tasks) and records
  the observation time;
- reads the actually deployed `AgentCommitSha` / `AgentImageDigest` parameters of
  `AnyWearAgentRuntimeStack-beta` and requires them to equal the expected old
  schema-8 artifact/commit (which must differ from the schema-9 candidate release);
- executes its own read-only SQL through the query channel: the
  `drizzle.__drizzle_migrations` relation probe, `SELECT id, hash, created_at
  FROM drizzle.__drizzle_migrations ORDER BY id LIMIT 257` — must be exactly 8
  rows whose hashes/timestamps match the candidate's first 8 migrations (local
  journal 9) — and `chat.reply_attempts` counts for `pending` and `running`,
  which must both be 0; any nonzero count refuses before any migration;
- re-observes quiescence after the reads and requires `captured_at` to be at or
  after the quiescence observation and before the hold check (pre-drain/stale or
  post-hold evidence refuses), then builds the
  `anywear_agent_schema9_drain_evidence` record only from these observed facts;
- launches the existing `agent-migrate` family vector exactly once, re-reads the
  applied schema through the collector (must be exactly schema 9 / 9 rows equal
  to the sealed candidate journal), and requires quiescence to still hold after
  the migration (admission closed through the migration window). A missing query
  channel, query failure, malformed rows, deployed-identity mismatch or any
  non-quiescent observation refuses with no evidence and no launch.

**Query channel and current status.** `createAgentSchema9RdsDataQuery` is the
Infra-owned read-only adapter: it resolves the Aurora cluster ARN, Agent DB
secret ARN and database name, then calls `rds-data execute-statement` with the
fixed SQL and `--format-records-as JSON`; it never returns or logs secret values.
The current Platform stack source does **not** enable the Aurora Data API HTTP
endpoint, and this PR adds no workflow dispatch or `rds-data` IAM permission.
The collector therefore cannot obtain evidence in the deployed environment yet
and fails closed: this is non-dispatchable scaffolding, not operative gate
proof. Enabling the Data API (or another reviewed read-only query channel) and
wiring the operation require a separately authorized change and an authorized
cutover run; nothing has been executed or deployed.

Ordinary `deploy-agent` refuses an existing-database schema 9 migration (applied
journal length > 0 and below the 9-entry asset journal) automatically until the
authorized drain cutover has run. A fresh database (no applied rows) stays
admissible and an already schema-9 database proceeds normally.

**Recorded residual (escalated).** Infra refuses old schema-8 Agent artifacts
(sealed schema asset 9/9/9) and a schema-8 `/chat/health` response. The
already-built schema-8 Agent binary's readiness probe only checks applied
migration count < MINIMUM and would treat a schema-9 database with 9 applied
migrations as ready; no approved DDL/readiness trick changes that. If the
Infra/deploy gate and drain requirement are bypassed, an old schema-8 writer
could still report ready. The drain/quiescence gate is the enforcement point;
no old-binary code-enforced readiness refusal is claimed.

### Approved Beta deviation (Option A)

User decision Option A accepts the single existing `anywear_agent` database-owner
login/secret for both the runtime and migrate task families; no second DML-only
PostgreSQL runtime role is built. The approved separation is only the distinct ECS
task roles and code paths (`roles.runtime` `ddl:false`, `calls_setup:false`;
`roles.migrate` `ddl:true`, `calls_setup:true`). Runtime is **not** DML-only at the
PostgreSQL grant layer, and the contract validation item "runtime role DML-only
tests" is waived as an approved Beta limitation — no database-grant claim is made.
`assertCheckpointDatabaseRoleSeparation` records the waiver (decision
`anywear-issue-559-option-a-beta-deviation`), accepts only the exact shipped honest
`roles` object, and refuses a different login or a false DB-grant DML-only wording.
