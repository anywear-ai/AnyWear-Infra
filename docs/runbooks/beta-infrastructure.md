# Reviewed Beta infrastructure operations

This runbook describes the bounded source entry points delivered by
[AnyWear #104](https://github.com/git-malu/AnyWear/issues/104), retaining the
independent historical cutover evidence from [AnyWear #54](https://github.com/git-malu/AnyWear/issues/54).
The verified cutover assigns Infra the sole operational Beta deployment queue.
AnyWear-Service remains the application, migration, verification and immutable
artifact publisher. Account `650880818323` uses `ap-east-1` for the application
and `us-east-1` for Billing. The cutover preserved the observed
image/Client/Lambda/policy tuple and endpoints; ordinary source merges do not
choose a newer application.

The accepted IAM boundary is limited to the named legacy Beta role: its trust is
deny-only with zero inline or attached grants. The inherited Dev wildcard E2E
subject, `cdk-*` assume-role chain and CloudFormation execution role with
`AdministratorAccess` and no permissions boundary remain unchanged and outside
this runbook's #54 claim. Operational single-queue ownership is not account-wide
IAM exclusivity or Beta resource isolation.

## Issue #166: three Beta stacks

Beta is three stacks with disjoint lifetimes. `Platform` (`AnyWearPlatformStack-beta`,
physical name retained) holds the VPC and its subnets plus each subnet's route
table and association, Aurora, S3, Cognito, ECR, SQS, SSM parameters and both
CloudFront distributions and is persistent. `Egress` (`AnyWearEgressStack-beta`)
holds only the NAT, EIP, the 0.0.0.0/0 default routes in the Platform-owned private
route tables, and the S3 gateway endpoint, and is deleted on stop; it creates no
route table and no subnet route-table association (AWS allows one association per
subnet and Platform owns it). `Runtime` (`AnyWearRuntimeStack-beta`, Infra-owned; it
replaced the old Workload identity) holds the ALB, ECS services/task definitions,
log groups and the cleanup operation and is deleted on stop. The internet-facing
ALB is also where the account's other two Elastic IPs come from: `ElasticLoadBalancing`
allocates one per public subnet when the load balancer is created and releases them
with the stack, so a running Beta holds three addresses in total and a stopped Beta
holds none. Only the Egress stack's address is the Egress stack's own.

There is no `environmentRunning` switch, no `BetaActive` output and no stopped
template. Run state is one fact: whether the Runtime stack exists. Stop deletes
the agent stack when it exists, then Runtime then Egress; start recreates
Egress then Runtime. The Runtime deploy is
also the edge repair: once its stack is terminal it compares the Platform stack's
`ApiOriginDomainName` parameter with the load-balancer name that stack published,
and when they differ it sets that parameter before it reads `/health`, so the
start's own `deploy-runtime` run ends with the public `/health` answering.
`deploy-platform` is the standalone Platform deploy, not a start step.
`restore-release` requires Runtime to exist ("start first"). A Platform mutation still
reads Runtime terminal first (one writer), and a missing Runtime is the stopped
state rather than an inactive variant to maintain.

Since #415 Beta also has a fourth disposable stack, `AnyWearAgentRuntimeStack-beta`, the
AnyWear-Agent chat service slice. Its lifetime is nested inside the Runtime stack's:
`stop-runtime` deletes it before the Runtime stack when it exists and refuses a non-terminal one
without deleting anything, `delete-egress` refuses while it exists, and `deploy-agent` is the only
operation that creates it. The two-step start (`deploy-egress`, then `deploy-runtime`) does not
recreate it; the [Beta stop and start runbook](beta-stop-start-runbook.md#the-anywear-agent-stack)
has the `deploy-agent` dispatch.

## Step C: the release slice left this repository (historical, pre-#195)

> **Historical (before #195).** This section records the #158 step C decision. The
> ownership and deploy path it describes no longer exist: since #195 the release
> slice's CDK source, baselines and deploy chain are in this repository, and
> `deploy-runtime` / `stop-runtime` are its only mutation paths. The slice deploys
> through the existing `beta-infra-deploy-role` and the standard CDK bootstrap
> path, and no Foundation per-service role exists.

After #158 step C, Infra owned Foundation, the Beta Platform stack, Egress and Billing
only. The Service release slice's CDK source and deploy chain lived in
AnyWear-Service. The only path that could deploy that stack was Service's release
chain, and that path needed the deferred Foundation deploy (the two Service deploy
roles from step A, plus the round-3 CLI-path grants to `beta-service-deploy-role`:
the `cdk-bootstrap/hnb659fds/version` parameter, the dedicated
`cdk-hnb659fds-assets-650880818323-ap-east-1` template object, and that bucket's
list and location reads; no `cdk-hnb659fds-*` role assumption) and Service's own
`ENABLE_BETA_MUTATION=true`. Until that
round no workload deploy might be attempted from anywhere, and no Infra entry might
re-add one. The committed `selection`/`stack_sources` contract, its double-write
window, the cross-repository native-asset verification and the vendored Service
parser were deleted; `deploy-platform` and `restore-release` take one reviewed
Service artifact identity (`service_artifact_tag` + `service_commit`), read the
sealed artifact and its tag ref over the REST API and download only the two Lambda
bundles and the runtime policy before any credential. Deployment records were v3
and contained no `selection`.

**Do not deploy the post-C Platform template while Service's slice still reads
`PublishOutput*` outputs.** CDK's weak cross-stack reference feature emits those
outputs into the stage base only while the slice is synthesized in the same app;
after C a Platform deploy no longer emits them. The issue #158 extension
publishes the ten additional SSM parameters (`cleanup_task_role_arn` only outside
`legacy`, plus verification/one-shot role ARNs, one-shot log-group name/ARN,
one-shot security-group id, cluster ARN, both DLQ URLs and `isolated_subnet_ids`)
that Service's step D converts the remaining reads to, so once C and D are both
deployed the Platform/Workload deploy order no longer matters. Until D lands,
schedule the Platform deploy after (or with) that change. The final Platform
template removes the `PublishOutput*` outputs and adds the new parameters.

The practical pinned recovery was [stop 37886520975](https://github.com/git-malu/AnyWear-Infra/actions/runs/37886520975)
followed by [start 37887802281](https://github.com/git-malu/AnyWear-Infra/actions/runs/37887802281),
using historical Infra producer `bafc3072ea6aee2d5193009c014cb1cf04b43848`
and coherent Service release `407218593`. Active `restore-release` and
automatic failure recovery remain unexercised. Historical release `406706155`
is preserved evidence only: its runtime-policy bytes are incoherent, so it is
not a selectable rollback input.

The final correctness qualification is [E2E run 37949887097](https://github.com/git-malu/AnyWear-E2E/actions/runs/37949887097),
with correlated cleanup [Service run 37950914153](https://github.com/git-malu/AnyWear-Service/actions/runs/37950914153)
and final admission closure [Infra run 37951949885](https://github.com/git-malu/AnyWear-Infra/actions/runs/37951949885).
It preserves deployed Client `8320db0816b1c2d36e79a583160548744fd3d8c0` and
Service `ab211c8212444b735e614ef9a74f184d24744d6b` identities separately from
the newer executor heads. Public registration was intentionally skipped while
intake was closed; the observed provider timeout/retry case establishes
correctness only, not a latency SLA.

## Protected source and direct immutable inputs

The recorded setup has a `beta` environment restricted to main and an activation
gate `ENABLE_BETA_MUTATION=false`. The private plan returned 403 for branch
protection/rulesets; environment restriction is not repository branch protection.
Review exact source and inputs, coordinate one writer and freeze conflicting
Service/Client/E2E operations during #54 rollout. Enumerate Actions/local helpers,
CFN operations and ECS tasks; timeout or repository concurrency cannot prove peer
cessation. Ordinary Infra operations share `anywear-infra-runtime` with the
source-disabled Production workflow.

Environment configuration supplies account `650880818323`, region `ap-east-1`,
`INFRA_DEPLOY_ROLE_ARN=arn:aws:iam::650880818323:role/beta-infra-deploy-role`,
`INFRA_RUNTIME_ROLE_ARN=arn:aws:iam::650880818323:role/beta-infra-runtime-role` and
the activation gate. `deploy-platform`, `deploy-runtime`, `restore-release` and
`migrate` supply `service_artifact_tag` and `service_commit`; every other operation
rejects those inputs. Operation,
identity/retention and tester inputs are exposed only by the
relevant family in the [entry-point table](#entry-points). There is no
admission-mode or bound input: only the exact tester allowlist is written. No
operation writes a
deployment record: the run's conclusions, the `beta` Environment deployment, the
stack's own events, the artifact identity, the ECR digest and the live endpoints
are the audit facts (#207).

Before App credentials, source guards require the exact Infra Git origin/full
HEAD, main runtime workflow/account/region and clean tracked/untracked checkout.
All four release operations additionally carry the reviewed Service
release tag and source commit. Before AWS OIDC, a read-only Service token reads
the artifact identity over REST (the tag resolves to the reviewed commit,
`draft=false`, `immutable=true`, and every consumed asset is present, uploaded
and carries a `sha256` digest; extras such as the retired
legacy manifest are ignored) and downloads the operation's consumed set:
`deploy-platform`/`restore-release` take the two Lambda bundles and the runtime
policy (`pre-sign-up.zip`, `post-confirmation.zip`, `runtime-policy.json`), while
`deploy-runtime` and `migrate` take only the sealed artifact's
`service-schema.json` (#194, #243). The deploy job re-hashes each travelled byte
once against those published digests
before it requests a session, then resolves the release tag, Service commit and the
ECR digest of the immutable `service-artifacts-<service_commit>` tag into the
deployed stack's parameters and the step log.
`deploy-runtime` additionally validates the travelled schema asset strictly before
the credential and again in the gate. There is no
selection schema, native attestation, release manifest, vendored parser or
publisher-run identity check on this path. See
[direct artifact identity](cutover-and-recovery.md#direct-artifact-identity).

Runtime uses the reviewed main workspace and `GITHUB_SHA`. A deploy proves the
synthesized template against the recorded template identity, reads the
`Original` template and the five parameters back, and prints the deployed template
hash, the `beta-anywear-ecs-identity` line naming both Runtime task-definition
identities with the release digest each was compared with, the bake result and the
minimum Client version floor in its step log; there is no deployment record to
write or read.
`APP_PRIVATE_KEY` stays in protected secrets and is used only by the four
operations that take a release, by the `deploy` job's read-only `AnyWear-E2E`
admission token, and by the `deploy-runtime` E2E gate job, which mints a
write-scoped `AnyWear-E2E` token from the same App after the deployment succeeds.
Publication ZIP/receipt/handshake ceremony stays retired.

The former `stack-sources/<reviewed-name>.json` map (four rows: `stack_name`,
`region`, `source_repository`, `source_sha`) was deleted in #158 step C with the
selection contract. The configured stack set is now code
(`scripts/lib/operation-stacks.mjs`): Foundation, the Beta stage base and Billing.
Actual authenticated CFN Original hashes remain independent evidence.

The historical committed Beta restart map (deleted with the selection contract)
retained
Foundation's accepted Infra bootstrap source
`88679b61630bc2344258cafb0d35b4d0b02e3a0d` and Billing's Service source
`58444ebe15a0ea08ca8f0c8aa91d0ba8a7bfb759`. Their historical operation and
preservation-overlay evidence remains independent of these four-key rows.
Platform and Workload use Infra `@executor` because `restore-release` reconciles both
stacks; the merge's actual reviewed main SHA becomes their producer only after the
operation succeeds.

Keep that reviewed main fixed through the protected deployment. The map is valid
for a later read-only `state` at the same SHA after both deployments; using it at a
newer main would wrongly relabel unchanged stacks. A read from newer main requires
a separately reviewed fixed map preserving the actual deployed Platform/Workload
SHAs. The E2E gate consumes no Infra record and binds no Infra source: it reads the
live `/health` identity and the immutable Service release before and after the suite,
so a change in the tested tuple fails the gate run. Deployment lineage is
the `beta` Environment deployment, the stack's own events and the release/ECR
identities. This source map alone is not runtime proof or authorization to deploy.

## Entry points

Infra exposes four entries and three manual dispatch surfaces. `check.yml` is
automatic; `runtime.yml` (`state`), `mutate.yml` (the sixteen mutation
operations) and `schedule.yml` (the scheduled E2E gate entry) are the only
manual dispatch surfaces; `production.yml` is
`workflow_call`-only and not an entry. The manual entries use exact reviewed
main, the `beta` environment and shared non-cancelling queue
`anywear-infra-runtime` with `queue: max` (up to 100 pending runs, wait order,
nothing in flight cancelled). Their local composites split verification from
execution: [verify-operation](../../.github/actions/verify-operation/action.yml)
rejects cross-family operations, validates the reviewed Service artifact identity
for the four operations that take one, and reads that release and its tag ref over
REST and downloads only the operation's consumed files (three stage-base files, or
only `service-schema.json` for `deploy-runtime` and `migrate`) before App
credentials;
[deploy-operation](../../.github/actions/deploy-operation/action.yml) proves the
travelled release bytes against the published digests and strictly loads the schema
asset or runtime policy, then obtains the operation-specific restricted STS session
and runs the operation. `publish-client` uses neither composite for its download or
its write: it proves and downloads the Client bundle in `verify` and publishes from
`deploy`'s own steps under `beta-client-publish-role`. Only mutation requires
`ENABLE_BETA_MUTATION=true`; read-only `state` remains available when it is
closed. The environment restricts branches to main; no required-reviewer rule is
currently configured. Approval and writer allocation remain separate operational
gates.

| Workflow | Dispatch operation | Additional inputs / AWS boundary |
| --- | --- | --- |
| [check.yml](../../.github/workflows/check.yml) | none (PR / push main) | Source checks only; no dispatch surface |
| [runtime.yml](../../.github/workflows/runtime.yml) | `state` | `state`: CFN and SSM read-only session, no tasks/PassRole/deploy role or schema assertion, works with the switch closed, publishes no artifact |
| [mutate.yml](../../.github/workflows/mutate.yml) | `deploy-foundation`, `deploy-billing`, `deploy-platform`, `deploy-egress`, `delete-egress`, `deploy-runtime`, `stop-runtime`, `deploy-agent`, `restore-release`, `migrate`, `admission-status`, `add-testers`, `set-testers`, `rearm-object-deletion`, `publish-client`, `read-agent-run` | Chain: `preflight` (no credentials) → `verify` (read-only release token only, and a separate read-only `AnyWear-Client` token for `publish-client`; publishes the Service bytes as `service-release-bytes-<run_id>-<run_attempt>` with the published digests as its `release_assets` output, or the verified Client tree as `client-publish-bytes-<run_id>-<run_attempt>` with its digest as `client_bundle_digest`) → `deploy` (the only job holding an AWS credential; the read-only `AnyWear-E2E` admission check runs after checkout and `npm ci`, before the release-byte download and the mutating composite, and refuses before any AWS credential request; `prove-release-bytes` then runs first inside that composite, which `publish-client` skips) → `e2e-gate` (`deploy-runtime` and `publish-client` only, after `deploy` succeeded: no environment, no `id-token`, no AWS permission, one write-scoped `AnyWear-E2E` App token, which also reads the dispatched run back; for `delivery_trigger=deploy` or `publish` it dispatches the E2E gate run and observes it to a terminal state under a 55-minute ceiling, recording exactly one `passed`, `failed` or `unobserved` outcome (`unobserved` means the dispatched run could not be read, so no verdict was formed and the gate job fails), while `manual` dispatches a `smoke` and ends). No separate observation or record job. `delivery_trigger`/`dispatched_by` are accepted only by `deploy-runtime` (`deploy`/`manual`) and `publish-client` (`publish`/`manual`); retention protection is accepted but only varies for `deploy-*`/`restore-release`; stack-specific deployment and selected verification tasks |
| [schedule.yml](../../.github/workflows/schedule.yml) | `reconcile`, `smoke`, `full` (daily `17 3 * * *`, plus dispatch) | The scheduled entry: `preflight` proves reviewed main, the stage switch and the operation/input scope with no credential, and `e2e-gate` mints the same `AnyWear-E2E` `actions: write` App token, dispatches `beta-e2e.yml` (`reconcile` as `trigger=scheduled`, `smoke` as `deploy-smoke`, `full` as `release-gate` with `expected_service_commit`, any `expected_client_commit` and the optional agent triple `expected_agent_commit`, `expected_agent_image_digest` and `agent_url`, given together) and observes the created run with the deploy chain's 55-minute ceiling and recorder. No `environment`, no `id-token`, no AWS credential, no admission read of its own |
| [production.yml](../../.github/workflows/production.yml) | none (`workflow_call` only) | Future Production scaffold; source-disabled pre-AWS blocker; not an entry |

`deploy-platform`, `deploy-runtime`, `restore-release` and `migrate` require the
reviewed Service release tag and source commit; `publish-client` requires the
reviewed Client run id, run attempt and `dist/bundle-manifest.json` digest; every
other operation rejects them.
`deploy-runtime` and `publish-client` additionally accept `delivery_trigger` and
`dispatched_by`, and
every other operation refuses a trigger that names an entry event (#226, #344).
Because one dispatch surface now hosts several operations, the per-operation
input scope is enforced in `scripts/runtime-operation.mjs` preflight rather than
by file presence: the tester payload belongs only to `add-testers`/`set-testers`,
there is no admission-mode or bound input, and retention protection may vary only
for `deploy-*`/`restore-release` (every other operation runs `true`). The identity
phase is not an input: `mutate.yml` declares no `identity_phase`, and any value an
old sender still exports fails in the credential-free preflight before any
credential (#382). The retained sizing profile is preserved
rather than set: `deploy-runtime` reads the live `BetaApiSizingProfile` and passes
it back unchanged, and no dispatch input carries a sizing value.
Non-deployment operations fixing `true` source context does not change
CFN or prove observed IAM/retention state. Deployment and tester-write dispatches
require explicit authorization. Beta's paid compute and egress stop by deleting
the Runtime and Egress stacks, and start by recreating Egress then Runtime; the
Runtime deploy sets the API origin parameter on the Platform stack before its
`/health` read, so no Platform dispatch sits between them. No operation selects a
stopped Platform template. Source delivery alone does not grant an environment
writer or establish runtime acceptance.

### The deploy chain receiver, the Client publication and their E2E gate job (#226, #338, #344)

A `deploy-runtime` run accepts two context inputs that no other operation takes
except `publish-client`: `delivery_trigger` (choice
`deploy | manual | publish`, default `manual`, required) and
`dispatched_by` (string, default `''`). The Service deploy chain sends
`deploy` with its own HTTPS run URL, the Client publication chain sends `publish`
with its run URL, and a human sends the `manual` default with no
URL. No value names the release chain: a version tag asserts the sealed artifact
and changes nothing in Beta, so the chain has no dispatch value and a tag-shaped
dispatch is rejected at the dispatch layer before a run exists. The other fourteen
operations refuse a trigger that names an entry event. `release_version` does not exist: no tag reaches Infra, so the input has no
producer and no tag-to-commit proof runs here.

A `publish-client` run additionally takes the Client publication identity:
`client_run_id` and `client_run_attempt` (positive integers) and
`client_bundle_digest` (64 lowercase hex, the SHA-256 of the Client run's
`dist/bundle-manifest.json`). All three are required for that operation and
refused on every other one, so a publication identity cannot ride a deployment.
The `verify` job proves the named run over REST — repository id `1176104200`,
`.github/workflows/release.yml`, `main`, the dispatched attempt, and the run state:
`in_progress` is the accepted normal path once its two bundle jobs have both
concluded `success`, because the Client `handoff` job holds that run open until it
has polled this Infra run's `deploy` job. The jobs are matched by the display names
the REST jobs API reports — `Build the reviewed Beta web client` and
`Verify the built Beta web client`, the Client workflow's `name:` values, not its
`build`/`verify` keys — and a refusal names the expected display name.
`completed` is accepted only as `success`, and any other status or conclusion is
refused naming the status, the conclusion and both job states — before it downloads
the `client-dist` artifact, recomputes the digest and publishes the verified tree.
The `deploy` job re-hashes that tree, assumes `beta-client-publish-role` under a
read-only session, resolves the live interface and refuses a mismatch before the
first write. Nothing is written before both proofs pass.

After a successful `deploy-runtime` or `publish-client`, `e2e-gate` dispatches the
E2E gate run. It declares no `environment`, holds no `id-token` and no AWS
permission, keeps `contents: read`, and mints exactly one App installation token
narrowed to `AnyWear-E2E` with `actions: write` only; the same token reads the
dispatched run back. For `delivery_trigger=deploy` or `publish` the job is the
gate: its final step reads the dispatched run to a terminal state, so this run — and
with it `anywear-infra-runtime` — stays alive for the gate run instead of releasing
the environment to the next writer, and it records exactly one `passed`, `failed` or
`unobserved` outcome in the step summary and the job output. `unobserved` means no
verdict was formed because the dispatched run could not be read; the step exits
non-zero, and it is never recorded as a gate verdict the tuple failed. The
observation's ceiling is 55 minutes from the moment the dispatched run was created,
under the token's one-hour lifetime; the job's `timeout-minutes` is 65, so the
deadline fires first and the recorder still runs. A red E2E run leaves the
deployment's (or the publication's) own success standing, and the run is a red gate
run, not a failed deployment. A `delivery_trigger=manual` dispatch keeps the no-wait
shape: a `smoke` run is dispatched and the job ends.

| `delivery_trigger` | E2E `operation` | `trigger` | `expected_service_commit` | `worker_slot_offset` | `dispatched_by` |
| --- | --- | --- | --- | --- | --- |
| `deploy` | `full` | `deploy-gate` | the deployed Service commit | `0` | this Infra run URL |
| `publish` | `smoke` | `deploy-smoke` | — | `0` | this Infra run URL |
| `manual` | `smoke` | `deploy-smoke` | — | `0` | this Infra run URL |

The gate dispatch is made on every invocation: a re-run is a deliberate redeploy,
not a duplicate to suppress. The `anywear-infra-runtime` concurrency group
(`cancel-in-progress: false`, `queue: max`) orders the second dispatch behind the
holder instead of replacing it, and no pre-dispatch listing of the target's active
runs is read. The dispatch step records exactly one receipt — `created` once the
POST returned a parsable response, `not_submitted` when the POST was refused, or
`acceptance_unknown` when it may have been accepted before it broke — so the gate job
can tell a dispatch that never happened from one whose run it cannot name. The
dispatch calls the workflow-dispatch REST endpoint with
`return_run_details: true` through `gh api` (`gh workflow run` does not expose the
flag) and prints the created run's URL from the response. When the response carries
a positive `workflow_run_id`, the job reads
`repos/anywear-ai/AnyWear-E2E/actions/runs/<id>` by id through the shared
`scripts/lib/created-run-read.mjs` and accepts the run when the
returned `id` equals that id; the read tolerates the runs API's eventual
consistency by retrying only a `404` against the same id, up to five reads with a
doubling wait between them (1 000, 2 000, 4 000 and 8 000 ms, 15 seconds in total),
and any other failure is terminal on the read that produced it. It does not read
`display_title`, so a run whose
title has not propagated yet is not a failure. Only when the response carries no
run id does the job poll the target's active runs for this run's URL in their
names — the E2E `run-name` still renders `dispatched_by` — a fixed small number of
attempts with a short wait between them, and it fails only after those attempts are
exhausted, naming the marker and the attempt count; that path still catches a
dispatch dropped at birth by a full queue. The Infra `run-name` is `Beta
<operation>: <delivery_trigger> · <service_artifact_tag> · by <dispatched_by or
@actor>`, so the entry event is readable from the run list.

Every STS assumption includes an inline session restriction of at most 2048
characters. Task register/run/PassRole are limited to the operation's exact
families/roles; source guards also validate helper command/action. Direct writes
to ECR/SSM and unrelated tasks/deployments are rejected. Final qualification uses
a distinct session allowing only `artifact-verify` plus verification/execution
PassRole. Inherited credentials/profile/config are discarded. No role/grant/trust
or CDK resource is added. Existing OIDC trust binds Infra/environment, not workflow;
these reviewed source/session checks do not enforce workflow identity in IAM or
restrict the existing task roles' application privileges. Downstream CDK authority
remains unchanged. Unsupported reads still fail against existing role grants.
Every runtime CDK call synthesizes the one reviewed path for this account, and
Foundation never constructs or adopts the external legacy roles. Issue #382
deleted the separate `cdk` source/simulation fixture, so there is no second
synthesis mode to run; the Dev/Beta pipeline identities are live IAM state that
is neither imported nor adopted, and retiring them takes an independently
reviewed effective-IAM write and read-back
([retirement procedure](cutover-and-recovery.md#retirement-and-final-qualification)).

| Operation | Behavior |
| --- | --- |
| `deploy-foundation` | Reconcile the existing Foundation from the one reviewed synthesis path; takes no Service artifact identity and no committed selection |
| `deploy-billing` | Reconcile existing Billing in `us-east-1` |
| `deploy-platform` | Deploy the persistent Platform stack from one reviewed Service artifact identity (`service_artifact_tag` + `service_commit`): the verify job reads the release and its tag ref over REST with a read-only token, requires the two Lambda bundles and the runtime policy to be present, uploaded and digest-valid (extras such as the retired legacy manifest are ignored) and downloads only those three; the deploy job proves the travelled bytes against those published digests before any credential and resolves the release tag, Service commit and ECR image digest. A Platform deploy requires the Runtime slice to be terminal when present (one writer) and reads its `ApiLoadBalancerDnsName` as the distribution origin. `deploy-runtime` sets this same origin parameter as a start's edge repair when the recorded value differs from its new load balancer, so `deploy-platform` is not a start step. The Environment deployment, the stack's events and the step log are the deployment's record |
| `deploy-egress` / `delete-egress` | Create or delete only `AnyWearEgressStack-beta`, the disposable NAT/EIP/default-route/S3-endpoint edge. It imports the Platform VPC, NAT-placement subnet and private route-table ids from the Platform CloudFormation exports and creates only the 0.0.0.0/0 routes in those tables (no route table, no association). `delete-egress` refuses unless the Runtime stack is absent and refuses while `AnyWearAgentRuntimeStack-beta` exists, so the stop order is the agent stack, then Runtime, then Egress. Include these inputs only for their own operation |
| `deploy-runtime` / `stop-runtime` | Deploy or delete only `AnyWearRuntimeStack-beta`, the disposable release slice. `deploy-runtime` takes the sealed Service artifact identity, downloads and strictly validates `service-schema.json`, resolves the ECR image digest, synthesises the Runtime stack from this repository on the one synthesis path before mutation, and — **before synthesis and any stack mutation** — runs the [schema-boundary gate](#schema-boundary-gate-and-applied-evidence): one bounded read-only `schema-journal` task from the existing `verify` family under the existing verification-task role compares the sealed artifact's declaration with the live applied Drizzle journal. A refusal (`asset-invalid`, `reader-unavailable`, `reader-failed`, `reader-connect-timeout`, `reader-configuration-invalid`, `reader-secret-unavailable`, `reader-image-journal-invalid`, `reader-connection-failed`, `reader-credential-refused`, `reader-privilege-insufficient`, `reader-applied-journal-invalid`, `reader-evidence-unavailable`, `live-version-unproven`, `below-minimum-version`, `journal-entry-differs`, `applied-beyond-release`, `below-minimum-migration-count`) stops the run with the stack's `LastUpdatedTime`, template and parameters unchanged and no change set. On the Service deploy chain's `delivery_trigger=deploy` the two owed reasons are the one exception: a refusal whose violations are all `below-minimum-version` and/or `below-minimum-migration-count`, with the sealed asset validated, is carried forward in the same run ([the schema carry-forward](#schema-boundary-gate-and-applied-evidence)), and only a manual dispatch or a refusal of any other kind stops the run. A compatible boundary is logged, then the operation classifies the change set: a converged set is deleted and nothing executes, and any other delta executes after the change set is **printed in full** — every row's `action`, `logical_id` and `replacement` — in the mutating job's step log. **`Replacement: false` on every row is the acceptance requirement**, read from that printed set: #377 removed the admission branch that once deleted a change set containing a `Remove` or a replacement, so `deploy-runtime` no longer refuses one and the printed set is the evidence an operator judges. (`deploy-agent` is deliberately stricter: it deletes and refuses such a set.) An absent stack stays Add-only, and a different artifact identity executes as before. Once the Runtime stack is terminal it proves both ECS service identities inside the recorded 600-second settle window and prints the `beta-anywear-ecs-identity` line with its `settle` facts — or writes the one `beta-anywear-ecs-steady-state-unmet` line and fails ([steady state, the settle window and the worker's contract](#steady-state-the-settle-window-and-the-workers-contract)) — then repairs the Beta edge: it compares the Platform stack `AnyWearPlatformStack-beta`'s `ApiOriginDomainName` parameter with the same run's `ApiLoadBalancerDnsName`, sets that one parameter when they differ (before `/health` and the bake, and with no write when they are equal) and prints `api_origin_repointed <old> -> <new>`. It then reads `/health` and bakes the unchanged 300-second six-signal gate under the read-only runtime session, compares the deployed template hash and the five parameters with the requested deployment, and prints the bake result and the `/health` floor. `stop-runtime` reads the agent stack, deletes it first when it exists and refuses a non-terminal one without deleting anything, then deletes that stack; an absent Runtime stack is the accepted no-op. Neither takes an identity phase: the synthesis has one fixed shape |
| `deploy-agent` | Deploy the second sealed-artifact identity's compute (`AnyWearAgentRuntimeStack-beta`) from one reviewed AnyWear-Agent release (#415). It takes `agent_artifact_tag` (`agent-artifacts-<40 hex>`), `agent_commit` and `service_commit`; `service_artifact_tag` must be empty, `delivery_trigger` is only the `manual` default and `dispatched_by` must be empty, so this operation never holds and never dispatches. The judgment order is **bytes → identity → pair → bootstrap → schema → migrate → change set → settle → health → bake**, and every refusal before the first mutation leaves Beta unchanged. The `verify` job (no environment, no OIDC, no AWS call) proves the immutable release and its **exactly three** assets (`agent-image-build.json`, `agent-image.json`, `agent-schema.json`), downloads only the two it acts on, strictly loads both, and replays the sealed `service_contract` — the `api` gitlink and the anchored `MINIMUM_CLIENT_VERSION` line — on the declared Service revision with one read-only two-repository App token. The `deploy` job re-hashes the travelled bytes before any credential, assumes the deploy session for the agent stack's reads and change set, resolves the immutable `agent-artifacts-<sha>` ECR tag to exactly one digest and cross-checks it with `agent-image.json`, then reads the live Service commit from the Runtime stack and the `api` gitlink it pins through its own read-only `AnyWear-Service` token. The two pair rules run **before `agent-bootstrap` and before any change set**: rule 1 (`api_commit` equal) and rule 2 (`client_version` at or above the live `/health` floor) each print both sides and two fixes; a mismatch leaves no database, no secret value and no change set (`create-change-set` is never called). Under the same runtime session it reads the two published Cognito identifiers from `/anywear/beta/cognito_user_pool_id` and `/anywear/beta/cognito_client_id` immediately after `api_base_url` and before any mutation; an absent, empty, whitespace-padded or malformed pool id refuses the run with no one-shot task and no change set ([agent Cognito configuration](#agent-cognito-configuration-439)). It then runs the three Platform-owned one-shot families — `agent-bootstrap` (the only agent family holding the Aurora master credential; it writes the `/anywear/beta/agent_database` secret's value and is idempotent), the read-only `agent-schema-journal` probe and `agent-migrate` — each registering its task definition and retiring it in the same run, with only an ARN in the task definition and no DSN string. The schema admission is the agent's own predicate: a missing database or applied-journal table is **zero applied and admitted**, an existing journal must be a **prefix** of the release journal (equal `created_at`/`sha256` at each shared index), `journal-entry-differs` and `applied-beyond-release` refuse, and Service's `checked_entries >= minimum_migration_count` rule is deliberately not copied because the migration runs after the gate. The change set must contain only `Add`/`Modify`: any `Replacement: True` and any `Remove` is printed row by row, deleted and refused. After the execute the stack is read back terminal with the four parameters — `AgentImageDigest`, `AgentCommitSha`, `AgentTargetGroupArn`, `AgentDatabaseSecretArn` — matching the request; `beta-anywear-agent` settles inside the recorded 600-second window; after the settle it reads the settled service's own registered task definition (`ecs describe-task-definition`, an existing runtime-session grant) and proves the deployed template's Cognito parameters and container, so the two stage-base Cognito identifiers print as one `beta-anywear-agent-cognito-configuration` line against the pair read before the mutation; the same registered definition and the deployed template's task role prove the five reviewed model environment values — the four `AGENT_MODEL_*` names and `AGENT_VISION_MODEL_ID` — and the task role's two `secretsmanager` grants — the DSN and the model reference — counted as grants rather than as CDK statement packing, printing one `beta-anywear-agent-model-configuration` line — the operation takes no model input ([agent model configuration](#agent-model-configuration-436)); `GET /chat/health` must return the dispatched `agent_commit`, the resolved `agent_image_digest` and the pair's `service_contract.api_commit` with integer `minimum_client_version`/`service_contract.client_version`; and the 300-second three-signal bake (`agent_target_5xx_rate`, `agent_target_p95_latency`, `agent_ecs_running_not_desired`) fails the run on any breach or on missing evidence, with its probes generated by the bake itself so the request floor can be met before any caller exists — those probes are unauthenticated `GET /chat/readyz` requests, an answered status other than `200` fails `agent_target_5xx_rate` and the failure line names the route and the status, and a probe that never answers is missing evidence rather than a breach. The three signals are exactly the three deployed alarms `beta-anywear-agent-5xx`, `beta-anywear-agent-p95-latency` and `beta-anywear-agent-running-not-desired`. A publication that pushed the image and stopped before its sealed release is recovered per [recovering a failed agent publication](#recovering-a-failed-agent-publication-424); this operation consumes only the completed immutable release |
| `restore-release` | Reconcile only `AnyWearPlatformStack-beta`; require protected retention and an existing terminal Runtime ("start first") before and after; treat a non-terminal `AnyWearAgentRuntimeStack-beta` as a refusal and an absent one as normal, before and after the deploy; never deploy, verify or recover the Runtime or agent slice, and read no admission state |
| ~~`deploy-workload`~~ | Historical: removed in #158 step C, renamed to Runtime in #166; since #195 the slice is deployed by this repository's `deploy-runtime` operation, not by AnyWear-Service |
| `migrate` | Run the sealed Service artifact's forward migration on Beta as one one-shot task, with no application deployment. It takes the reviewed Service artifact identity (`service_artifact_tag` + `service_commit`), consumes exactly `service-schema.json` and deploys nothing: the verify job downloads that one asset, the deploy job proves and strictly loads it before any credential, and the operation resolves the immutable ECR tag to exactly one image and launches one `beta-anywear-migrate` task with the command `["node","dist/migrate.js"]` at `<ServiceRepositoryUri>@<digest>`. It reads Beta's stacks to refuse a stopped or racing environment by name, before the task is registered — `migrate requires the explicit Service release tag`, `migrate requires a terminal AnyWearPlatformStack-beta`, `migrate requires AnyWearEgressStack-beta; Beta is stopped, run its start sequence`, `migrate requires a terminal AnyWearEgressStack-beta`, `migrate requires a terminal AnyWearRuntimeStack-beta` and `migrate requires a terminal AnyWearAgentRuntimeStack-beta` (the agent stack's lifecycle is nested inside Runtime's; an absent agent stack is normal) — and needs no Runtime stack: an absent one proceeds. Beta's Egress and Runtime stacks are on by default, and this operation creates, starts or deletes neither. The order is publication (a precondition outside the launcher), then the schema is carried forward — by the delivery chain's own `schema-carry-forward` inside `deploy-runtime` when the chain dispatches it, or by this operation on a hand dispatch — then the deployment; this operation remains the explicit convergence for a schema-only step and is the operation a refused `deploy-runtime` names. The wait is the ECS `TasksStopped` waiter's shipped 100 attempts of 6 seconds (about 600 seconds); a run that reaches that ceiling fails, leaves the task running and names the task it left. The run is complete when its log stream `beta-anywear-migrate/OneShot/<task-id>` under `/anywear/beta/one-shot` carries `Reset the legacy domain and work rows before applying migration 0027` with its per-table `rowsRemoved` counts and then `Database migrations completed` with `schemaVersion: 24`, and the stopped task reports exit code 0 with a container image digest equal to the resolved digest |
| `publish-client` | Publish the Client bundle the named AnyWear-Client run built (#344). It changes no stack and launches no task: the `verify` job proves the Client run and its `build`/`verify` jobs over REST with a read-only Client App token, downloads `client-dist` through the REST artifact endpoint, recomputes the SHA-256 of `dist/bundle-manifest.json`, requires the dispatched `client_bundle_digest` and publishes the verified tree as `client-publish-bytes-<run_id>-<run_attempt>`. The `deploy` job re-hashes the travelled tree, assumes `beta-client-publish-role` under a session carrying only `sts:GetCallerIdentity`, `cloudformation:DescribeStacks` and `ssm:GetParameter`, resolves the live interface from `AnyWearPlatformStack-beta` (`ApiBaseUrl`, `ClientBucketName`, `ClientDistributionId`) and `/anywear/beta/cognito_user_pool_id` / `/anywear/beta/cognito_client_id`, and refuses a mismatch with the bundle's `build-metadata.json` naming the key and both values **before the first S3 write**. It then assumes the same role again under a session narrowed to the resolved bucket and distribution, runs exactly `aws s3 sync .client-artifacts/dist s3://<bucket> --delete` and one `cloudfront create-invalidation --paths '/*'`, and writes `publication-record.json` — `schema_version: 2`, `component: AnyWear-Client`, the Client `source_commit`, `publisher` (`repository`, `run_id`, `run_attempt`, `bundle_manifest_sha256`, `build_metadata_schema_version`) naming the Client run whose bytes were copied, this Infra `run_id`/`run_attempt`, `operation: publish-client`, the `bucket`, `distribution_id` and `invalidation_id`, the three `interface` values and `published_at` — uploaded as `client-publication-record-<run_id>-<run_attempt>`, retained 90 days. The role ARN is a reviewed workflow literal; the role's grants are unchanged and only its trust moved to the Infra environment, so effective deployed trust needs #54 evidence before the first run |
| `read-agent-run` | Print one run's evidence from the sealed AnyWear-Agent image; the action selects the wire read or the subtask read (#463, #481). It has `migrate`'s shape — one operation, one `beta-anywear-agent-verify` one-shot, no stack — and declares the `beta-evidence` family. The dispatch is `operation` plus `agent_artifact_tag=agent-artifacts-<40 hex>`, `agent_commit=<the agent merge sha>`, `service_commit=<the provenance the sealed artifact declares>`, `chat_run_id=<canonical lowercase UUID>` and, since #481, `read_action` — `run-evidence`, the empty default, or `run-children` — with `chat_run_cursor=<the previous page's next_cursor>`, which only `run-children` accepts (with `retention_protection=true`); `service_artifact_tag` must stay empty. `verify` proves the immutable agent release, downloads `agent-image.json` and `agent-schema.json`, and replays the sealed `service_contract` at `service_commit` with the same read-only two-repository token `deploy-agent` uses; `deploy` proves the travelled bytes before any credential, resolves `agent-artifacts-<sha>` to exactly one ECR digest and requires it to equal `agent-image.json`'s, then launches one `beta-anywear-agent-verify` task under the existing agent verify task role with the selected action's exact command: `["node","dist/agent-verify.js","run-evidence","<chat_run_id>"]`, `["node","dist/agent-verify.js","run-children","<chat_run_id>"]`, or that same `run-children` vector with `"<chat_run_cursor>"` appended when a cursor was dispatched. The record is read back from the stopped task's own `beta-anywear-agent-verify/OneShot/<task-id>` stream under `/anywear/beta/one-shot` (1000 messages per page, 16 pages, 4096 messages, 512 KiB of message bytes, five complete scans two seconds apart, and two matching scans before the record is trusted) and printed once plus one summary line. `run-evidence` prints one canonical `anywear_agent_run_evidence` line plus `Run evidence <run_id>: status=… attempt=… event_total=… last_seq=… finish=present@<seq>` or `finish=absent`: the run's whole `chat.events` page read from `after_seq 0` (1000-row bound, so `last_seq` is the API page's own value), capped at 204800 bytes, where an over-bound page or record is a named refusal that prints nothing. `run-children` prints one canonical `anywear_agent_child_evidence` line — exactly `record_type`, `schema_version`, `run_id`, `children`, `next_cursor` and `truncated`, each child carrying exactly `id`, `specialist`, `status`, `error_code`, `parent_step_no`, `slot`, `tool_call_id`, `checkpoint_ns`, `adopted_at`, `result` and `result_truncated` — plus `Child evidence <run_id>: children=<n> statuses=<…> truncated=<true|false> next_page=<yes|no>`: at most 50 `chat.child_runs` rows ordered `(parent_step_no, slot, id)`, a result carried whole up to 4096 canonical bytes and marked `result_truncated` beyond that, and a page over the 204800-byte line bound cut to the rows that fit with the last returned row as `next_cursor`, rather than refused. `next_cursor` is `null` only on the last page, so passing it back returns the rows strictly after it. A record of the wrong type, a malformed one, an ambiguous one or two different records is `reader-evidence-unavailable` and is never printed. The task definition is deregistered in the same run, and no stack, ECS service, IAM statement, session-policy statement or one-shot environment value changes. [The binary-keyed refusal table](#the-read-agent-run-refusal-table-463-481) reads the exit codes |
| `verify` | Invoke Service's verification command; verify the selected runtime without migrating |
| `state` | Print the Platform/Runtime status, Runtime existence and the tester allowlist count and hash to the step log and summary; no DB/schema/policy qualification and no admission state |
| `admission-status` | Read the tester allowlist count and hash through the deployed Service lifecycle `status` command and compare them with one SSM read-back of `/anywear/beta/tester_allowlist`. Prints `{"operation":"admission-status","tester_count":N,"tester_allowlist_hash":"<64 hex>","matches":true}`; no mode field |
| `add-testers`, `set-testers` | Replace the exact normalized tester list through the deployed Service lifecycle `set-testers` command. There is no admission or lifecycle precondition: the operation is one SSM write, then one read-back compares the persisted list's count and hash with the Service status line. Prints the same count/hash proof for the list it persisted |

### The read-agent-run refusal table (#463, #481)

`read-agent-run` launches `agent-verify run-evidence` or `agent-verify
run-children`, whose exit codes are the **AnyWear-Agent** binary's own. They are
not the sibling Service `verify`
binary's: `SCHEMA_READER_EXITS` in `scripts/lib/schema-gate.mjs` maps exit 3 to
the residual `reader-failed` ("the image named no class for exit 3") for the
`schema-journal` action the schema boundary reads, while `run-evidence` uses 3
for `run-not-found`. The numbers overlap on purpose and mean different classes
in the two binaries, so every row below is keyed by binary and operation; a bare
"exit 3" sentence would be wrong for the Service binary.

| Binary / operation | Action | Exit | stderr | `read-agent-run` Infra reason | Trigger |
| --- | --- | --- | --- | --- | --- |
| `agent-verify` / `read-agent-run` | `run-evidence` | 0 | the canonical `anywear_agent_run_evidence` record on stdout | the record printed in the step log plus one summary line | a complete read |
| `agent-verify` / `read-agent-run` | `run-evidence` | 1 | `{"event":"agent-verify-failed","subcommand":"run-evidence","reason":"read-failed",…}` | `reader-failed` | secret unreadable, cluster unreachable, `statement_timeout` fired, an unreadable row, or a missing database (`3D000`) — deliberately a failed read here, unlike `schema-journal`'s zero applied |
| `agent-verify` / `read-agent-run` | `run-evidence` | 2 | the usage line | `reader-arguments-refused` | wrong subcommand, a missing, malformed, duplicated or extra run id; the argv the allow-lists built is not the argv that ran |
| `agent-verify` / `read-agent-run` | `run-evidence` | 3 | `{"event":"agent-verify-refused","reason":"run-not-found",…}` | `run-not-found` | `chat.runs` has no row for the id; a finding, recorded rather than retried |
| `agent-verify` / `read-agent-run` | `run-evidence` | 4 | `{"event":"agent-verify-refused","reason":"page-over-bound",…}` | `page-over-bound` | more than 1000 events; nothing is printed on stdout |
| `agent-verify` / `read-agent-run` | `run-evidence` | 5 | `{"event":"agent-verify-refused","reason":"record-over-bound",…}` | `record-over-bound` | the canonical line would exceed 204800 bytes; nothing is printed on stdout |
| `agent-verify` / `read-agent-run` | `run-children` | 0 | the canonical `anywear_agent_child_evidence` record on stdout | the record printed in the step log plus one summary line | a complete page; pass `next_cursor` back as `chat_run_cursor` for the next one |
| `agent-verify` / `read-agent-run` | `run-children` | 1 | `{"event":"agent-verify-failed","subcommand":"run-children","reason":"read-failed",…}` | `reader-failed` | the same failed read classes as `run-evidence` exit 1 |
| `agent-verify` / `read-agent-run` | `run-children` | 2 | the usage line | `reader-arguments-refused` | wrong subcommand, a missing, malformed, duplicated or extra run id, or a malformed or extra cursor; refused before any AWS or database call |
| `agent-verify` / `read-agent-run` | `run-children` | 3 | `{"event":"agent-verify-refused","reason":"run-not-found",…}` | `run-not-found` | `chat.runs` has no row for the id |
| `agent-verify` / `read-agent-run` | `run-children` | 4 or 5 | no such refusal exists for this action | `reader-failed` | an unexpected exit: the child read has no page-over-bound or record-over-bound refusal because its bounds cut instead, so any code outside 0–3 is the residual failed read |
| `agent-verify` / `read-agent-run` | either | — | — | `reader-evidence-unavailable` | the task exited 0 but its stream never produced one complete parseable record within the 512 KiB / five-scan bound: split, late, ambiguous, malformed, changing, or the other record type. For `run-children` the same refusal covers a child count over 50, a non-exact child member set, a run id other than the dispatched one, `truncated: true` without a cursor, or a `result` over 4096 canonical bytes without `result_truncated`. This and a printed record are mutually exclusive |
| `run-one-shot-task.sh` / `read-agent-run` | either | — | the launcher's own stdout and stderr in the step log | `reader-failed` (launch) | the launcher produced no single task-and-definition identity; its sentence names the launch state and the launcher's own exit |
| — / `read-agent-run` | either | — | — | `reader-unavailable` | the operation has no one-shot probe at all (a source defect, never a runtime state) |

The `schema-journal` action keeps its own table under
[the schema-boundary gate](#schema-boundary-gate-and-applied-evidence); the two
tables are separate readings of separate binaries. A refused `read-agent-run`
dispatch is retried as a **new dispatch of the same operation** — a second read
of the same run is a second observation, not a correction. `run-not-found` is
not retried, because "the row is gone" is itself the finding. A `run-children`
read is paged by dispatching the same operation again with the printed
`next_cursor` copied byte for byte into `chat_run_cursor`; the cursor is never
edited, reconstructed or reused with another run id, and `next_page=no` in the
summary line is the observation that the run's child rows are exhausted.

### Agent model configuration (#436)

The agent image reads five model values from its task environment, and `deploy-agent`
takes no input for any of them. They are reviewed stage configuration in
`lib/contracts.mjs` — one frozen `AGENT_MODEL_DECLARATION` resolved by
`agentModelEnvironment()` — so the operation's parameter surface stays exactly the
four release-identity parameters:

| Environment entry | Reviewed value |
| --- | --- |
| `AGENT_MODEL_PROVIDER` | `deepseek` |
| `AGENT_MODEL_ID` | `deepseek-flash` (DeepSeek's model id for every Agent chat turn: text-only, default and `wardrobe_scout` runs) |
| `AGENT_MODEL_BASE_URL` | `https://api.deepseek.com` (the documented OpenAI-format base; the client appends `/chat/completions`) |
| `AGENT_MODEL_API_KEY_SECRET_ARN` | `arn:aws:secretsmanager:ap-east-1:650880818323:secret:/anywear/beta/agent_model_api_key` |
| `AGENT_VISION_MODEL_ID` | `deepseek-flash` (DeepSeek's model id for image-bearing runs; Issue #500) |

`AGENT_MODEL_ID=deepseek-flash` applies to every Agent chat turn and
`AGENT_VISION_MODEL_ID=deepseek-flash` to a run whose actual model input carries a
hydrated image (the 2026-12-15 decision, Issue #500). Both ids use the same
provider, base URL and API-key secret, and no Agent chat turn uses
`deepseek-v4-pro`. `AGENT_VISION_MODEL_ID` stays the fail-closed image gate: when
it is unset, the agent reports image input unavailable and an image-bearing turn is
refused with `image_input_unavailable`.

The API-key value is a **partial** ARN, not a complete one: the stack imports
`/anywear/beta/agent_model_api_key` by name (`Secret.fromSecretNameV2`), so the task
role's statement covers
`arn:aws:secretsmanager:ap-east-1:650880818323:secret:/anywear/beta/agent_model_api_key-??????`
— every six-character version suffix of exactly that one secret — and Secrets Manager
resolves a partial ARN while it names one secret. The reviewed name ends in `_key`,
not a hyphen plus six characters, so it cannot be mistaken for a complete ARN; the
resolver refuses a name with that shape.

#### The secret the operator creates

The value never enters source, the template, the stack parameters, the deploy log or
the three agent release assets. The operator writes it once, in their own session
under a separate explicit authorization, after this change merges and before the
coordinated re-deploy — `create-secret` when the name is absent, and
`put-secret-value` on the same name when an earlier ARK key is already there:

```sh
# account 650880818323 / ap-east-1, the operator's own session
aws secretsmanager create-secret --region ap-east-1 \
  --name /anywear/beta/agent_model_api_key \
  --description 'DeepSeek chat model API key for beta-anywear-agent; bare key, no JSON envelope' \
  --secret-string file://<protected-file> \
  --query '{ARN:ARN,Name:Name,VersionId:VersionId}' --output json

aws secretsmanager describe-secret --region ap-east-1 \
  --secret-id /anywear/beta/agent_model_api_key \
  --query '{ARN:ARN,Name:Name,KmsKeyId:KmsKeyId}' --output json

aws sts get-caller-identity --query '{Account:Account,Arn:Arn}' --output json
```

If the name already exists — the ARK value this switch replaces — `create-secret` fails
on it. Write the new value on the same name instead, then run the same two reads:

```sh
aws secretsmanager put-secret-value --region ap-east-1 \
  --secret-id /anywear/beta/agent_model_api_key \
  --secret-string file://<protected-file> \
  --query '{ARN:ARN,Name:Name,VersionId:VersionId}' --output json
```

- `--name` must match `/anywear/beta/agent_model_api_key` byte for byte; any other
  name makes the task's startup lookup fail closed to
  `503 {"error":"model_not_configured"}` with `/chat/health` still green.
- The protected file's bytes must be exactly the bare key: `readSecretString` returns
  `SecretString` as-is, so a JSON envelope, surrounding quotes or a trailing newline
  become part of the key the provider rejects.
- Pass no `--kms-key-id`: the secret must use the AWS-managed `aws/secretsmanager`
  key, because the name-only import synthesizes no `kms:Decrypt` statement.
- `describe-secret` returns the complete ARN including the suffix, the name and
  `KmsKeyId`, and never the value. Record those lines and the
  `get-caller-identity` line on the issue as acceptance evidence, never the value.

#### The read-back the deploy proves, and what it refuses

After the settle, `deploy-agent` reads the settled service's own registered task
definition (`ecs describe-task-definition`, an existing runtime-session grant) and the
deployed template it already fetched, and prints one line:

```json
{"gate":"beta-anywear-agent-model-configuration","result":"proven","task_definition":"arn:aws:ecs:ap-east-1:650880818323:task-definition/beta-anywear-agent:<n>","environment":["AGENT_MODEL_PROVIDER","AGENT_MODEL_ID","AGENT_MODEL_BASE_URL","AGENT_MODEL_API_KEY_SECRET_ARN","AGENT_VISION_MODEL_ID"],"provider":"deepseek","model_id":"deepseek-flash","vision_model_id":"deepseek-flash","base_url":"https://api.deepseek.com","secret_arn":"arn:aws:secretsmanager:ap-east-1:650880818323:secret:/anywear/beta/agent_model_api_key","task_role_secret_grants":2,"task_role_secret_statements":1}
```

It refuses the run, naming the field, when the registered task definition

- is not exactly one container, or has no environment;
- declares a duplicate environment name;
- is missing one of the five reviewed model environment names — the four
  `AGENT_MODEL_*` names or `AGENT_VISION_MODEL_ID` — or carries a different value
  for one;
- carries any other `AGENT_MODEL_*` or `AGENT_VISION_*` name;
- declares a container `secrets` block — the key reaches the task by reference only;

or when the deployed template's task role

- does not carry exactly two `secretsmanager` grants — the DSN container and the
  model reference — counted as grants, not as statements;
- does not carry exactly one grant on
  `arn:aws:secretsmanager:ap-east-1:650880818323:secret:/anywear/beta/agent_model_api_key-??????`
  with `secretsmanager:GetSecretValue` and `secretsmanager:DescribeSecret`;
- carries a third `secretsmanager` resource anywhere on the role's policies;
- carries any `kms:` action;
- names the stage VLM credential.

The proof counts grants, not statements. `cdk.json` sets
`@aws-cdk/aws-iam:minimizePolicies`, so the app packs the DSN grant and the model
grant into **one statement holding both resources**, and the same proof accepts that
shape and the two-statement shape a synthesis without the flag produces. It proves
exactly two `secretsmanager` grants, that the model grant carries exactly the two
reviewed actions on the secret's `-??????` versions, and that no third
`secretsmanager` resource, `kms:` action or VLM name exists. The line's
`task_role_secret_statements` reports the observed statement count — 1 under the
app's packing — so it is an observation, not the acceptance number; the grant count
is.

The read-back makes no Secrets Manager call: the deploy session's allow-list refuses
one and it has no model-secret grant. Whether the secret the reference names exists
and holds a usable key is therefore the operator's `describe-secret` record plus the
later task's own startup read, and a missing grant or a KMS denial fails the
deployment through the ECS circuit breaker instead of degrading it.

#### Changing or retiring the model

The model ids are reviewed defaults, not a deploy input: a provider, model-id,
vision-model-id or base-URL change is one reviewed diff to
`AGENT_MODEL_DECLARATION` in `lib/contracts.mjs` plus one `deploy-agent` of the
same image — no reseal, no new parameter, no stage-contract name. To retire a
model:

1. Read the provider's published model list for a successor, for example DeepSeek's
   [Models & Pricing](https://api-docs.deepseek.com/quick_start/pricing/) page.
2. Change the `modelId` and/or `visionModelId` line (the base URL too only if the
   provider moved) and pin the new id in `test/contracts/surface.test.mjs`,
   `test/infra.test.ts` and the
   proof-record fixture in `test/scripts/agent-deploy.test.mjs`, so the value stays a
   reviewed diff rather than a deploy-time choice.
3. Merge and dispatch `deploy-agent` with the same three inputs; the read-back
   refuses the run if the deployed task does not carry the new value.

#### Rotating the key

`PutSecretValue` on the same name changes no template, so the change set converges,
the service does not restart, and the running task keeps the key it read at startup.
Rotate by writing the new value on the same name and then replacing the task — the
next `deploy-agent` (a new task-definition revision) or a forced service deployment —
so the new task reads the new value. Replacing the secret with a different **name** is
a reviewed source diff: change `apiKeySecretName`, create the new secret, and the next
`deploy-agent` changes the environment value and the grant and rolls the service.

#### What this source proves, and what the coordinated deployment proves

The merged source and its template prove the configuration half: the five values in
the task definition, no `Secrets`, the two `secretsmanager` grants on the task role
(the DSN and the model reference) and no KMS statement
(`test/infra.test.ts`, `test/scripts/agent-deploy.test.mjs`,
`test/contracts/surface.test.mjs`). The end-to-end half — a signed-in `POST /chat`
returning the event stream — is deferred to the single coordinated `deploy-agent`
after #436, #439, #440 and #437 have merged. The agent's auth gate is [#439](#agent-cognito-configuration-439),
merged beside this section: its two identifiers sit in the same task definition, so
the gate answers `401` for an unverifiable bearer instead of the
`503 auth_not_configured` that a task without them produces, and the agent's Service
base URL is [#440](#agent-service-base-url-440), merged beside this section into the
same task definition, so the chat runtime has no missing Service address once that
deployment has run. That run's
`beta-anywear-agent-model-configuration` line, the settled task definition,
`/chat/health` and the 300-second bake are its configuration evidence, and one
signed-in `POST /chat` is the end-to-end check.

### Agent Cognito configuration (#439)

The agent verifies a signed-in user's bearer against its own copy of the Service's
verifier: [`AnyWear-Agent/src/runtime/bootstrap.ts`](https://github.com/anywear-ai/AnyWear-Agent/blob/main/src/runtime/bootstrap.ts)
builds a `CognitoJwtVerifier` with `tokenUse: 'access'` from `COGNITO_USER_POOL_ID`
and `COGNITO_CLIENT_ID`, and [`src/config.ts`](https://github.com/anywear-ai/AnyWear-Agent/blob/main/src/config.ts)
reads those two names from the task environment and nowhere else. Until #439 the
container carried neither, so `createVerifier` returned `undefined` and
`authenticate` answered every `POST /chat` carrying any bearer with
`503 {"error":"auth_not_configured"}` before the token or the model gate was
examined. That refusal was invisible to `GET /chat/health` and `GET /chat/readyz`,
which are public and report identity fields rather than the task environment, which
is why this deployment carries its own read-back.

`deploy-agent` takes no input for either value. The agent stack resolves them at
synthesis from the two stage-base parameters the Platform stack publishes — the same
pair the API task already carries under the same two spellings — so one Cognito
access token is valid for both processes:

| Environment entry | Stage parameter |
| --- | --- |
| `COGNITO_USER_POOL_ID` | `/anywear/beta/cognito_user_pool_id` |
| `COGNITO_CLIENT_ID` | `/anywear/beta/cognito_client_id` |

Both reach the template as defaulted `AWS::SSM::Parameter::Value<String>` imports,
so they resolve at deploy time and add no required parameter: the four
release-identity parameters stay the whole deploy parameter surface and the same
sealed agent release redeploys. They are **identifiers, not credentials**: no Secrets
Manager read, no container `secrets:` injection and no new grant on the agent task
role. Verifying a token fetches Cognito's public JWKS over the network, which is
ordinary egress through the NAT route the stack already needs.

#### The read the deploy refuses on, and the read-back it proves

Before the first mutation — immediately after the `api_base_url` read and before
`readServiceFloor`, the two pair rules, `agent-bootstrap`, the schema-journal probe,
`agent-migrate` and the change set — `deploy-agent` reads both parameters under the
runtime session. A value that is absent, empty or whitespace-padded, or a user pool
id that is not `<region>_<id>`, refuses the run naming the parameter: nothing is
deployed, no secret value is written, no migration runs, no change set exists and the
running revision keeps answering the 503. Without that read CloudFormation would
fail the stack update later, at SSM parameter resolution, after the two one-shot
mutations had already run. The malformed pool id matters twice over, because the
verifier derives its JWKS host from that `<region>` prefix.

After the settle, the existing read of the settled service's own registered task
definition (`ecs describe-task-definition`, an existing runtime-session grant) and
the deployed template the operation already fetched prove both entries against the
pair read before the mutation, and the run prints one line before the model line:

```json
{"gate":"beta-anywear-agent-cognito-configuration","result":"proven","task_definition":"arn:aws:ecs:ap-east-1:650880818323:task-definition/beta-anywear-agent:<n>","environment":["COGNITO_USER_POOL_ID","COGNITO_CLIENT_ID"],"user_pool_id":"<published pool id>","client_id":"<published client id>","parameters":{"COGNITO_USER_POOL_ID":"/anywear/beta/cognito_user_pool_id","COGNITO_CLIENT_ID":"/anywear/beta/cognito_client_id"},"container_secrets":0}
```

It refuses the run, naming the entry and both values, when the registered task
definition

- is not exactly one container, or has no environment;
- declares a duplicate environment name;
- is missing `COGNITO_USER_POOL_ID` or `COGNITO_CLIENT_ID`, or carries a value that is
  not the published one;
- declares a container `secrets` block — the identifiers are not credentials,

or when the deployed template

- does not carry each name exactly once in the container environment;
- carries a literal value, or a `Ref` to a parameter that is not declared;
- resolves the parameter from a `Default` other than the exact `/anywear/beta/cognito_*`
  path, or with a `Type` other than `AWS::SSM::Parameter::Value<String>`;
- declares a non-empty container `Secrets`.

The expected values are the ones read before the mutation; the observed values are
the ones CloudFormation resolved independently during this deploy. Equality therefore
proves this deploy carried the published pair. It deliberately does not compare the
agent's pair with the live `beta-anywear-api` task definition: that is one comparison
of two live task definitions and belongs to the coordinated re-deploy's evidence.

The identifiers are read only, never written: no `ssm put-parameter` is added and
changing the pair is a `deploy-platform` concern, not this operation's.

#### While a task definition carries neither key

An already-deployed revision that carries neither key keeps today's behavior:
`createVerifier` returns `undefined` and `authenticate` writes
`503 {"error":"auth_not_configured"}` before it reads the token and before
`postChat` reads the model and Service gates, so no chat run starts. That is the
requirement's "no default" branch, not a mode the new template can produce. The
`401 {"error":"unauthorized"}` for a request with no `Authorization` header is
unchanged by this change.

Once the task carries the pair, a bearer the verifier cannot verify — a wrong
signature, another pool, another app client of the same pool — is answered
`401 {"error":"unauthorized"}` like the Service answers `401 {"error":"Invalid token"}`,
and a valid Beta access token passes the gate to the next refusal: the client-version
floor, `503 {"error":"model_not_configured"}` or `service_not_configured`, or the chat
stream once #436, #440 and #437's coordinated re-deploy supplies the rest.

#### What this source proves, and what the coordinated deployment proves

The merged source and its template prove the configuration half: both environment
entries, each a `Ref` to a defaulted `AWS::SSM::Parameter::Value<String>` whose
`Default` is the exact `/anywear/beta/cognito_*` path, with no literal identifier and
no `Secrets` (`test/infra.test.ts`); the pre-mutation refusal and the post-settle
read-back, including the refusal of a missing name, a wrong value, a duplicate name, a
literal template value, a wrong `Default`, a wrong parameter `Type` and a `secrets`
injection (`test/scripts/agent-deploy.test.mjs`); and the unchanged four-parameter
surface.

The deployed half belongs to the coordinated `deploy-agent` after the re-deploy:
its cognito-configuration line, the settled task definition, the equality of the
agent's and API's two live `COGNITO_*` values, `POST /chat` answering `401` both for a
missing and for an unverifiable bearer instead of `503 auth_not_configured`, and one
live Beta access token passing the gate.

### Agent Service base URL (#440)

The agent's `wardrobe_scout` tools call the Service — `query_wardrobe` reads
`GET /wardrobe` and `start_vto` starts `POST /vto/generations` — and the image reads
that address from one environment name, `SERVICE_API_BASE_URL`, with no fallback.
`deploy-agent` takes no input for it: the agent stack resolves it at synthesis from
the stage-base parameter the Platform stack already publishes, so the four
release-identity parameters stay the whole deploy parameter surface.

| Environment entry | Stage parameter |
| --- | --- |
| `SERVICE_API_BASE_URL` | `/anywear/beta/api_base_url` |

The entry reaches the template as a defaulted `AWS::SSM::Parameter::Value<String>`
import, so CloudFormation resolves the published value at deploy time and the same
sealed release redeploys. It is a URL, not a credential: no Secrets Manager read, no
container `secrets:` injection and no new grant on the agent task role.

#### Why the published API base, not the load balancer

The value is the public API CloudFront base the stage publishes, not the Service
load balancer's DNS name. The load balancer is `internet-facing`, so reachability is
not the obstacle — admission is. Its security group admits port 80 only from
CloudFront's origin-facing prefix list (`pl-14b2577d`), and a private-subnet task
reaches it through the NAT gateway, whose address is not on that list, so the
connection is dropped before any listener runs. Both listener rules also require the
`X-AnyWear-Origin-Verify` header that only the distribution injects, and the default
rule answers a fixed `403 {"error":"forbidden_origin"}`. Calling the load balancer
directly would cost a Runtime-stack ingress rule plus that shared header in the
agent's task environment; the published base costs the public edge instead — NAT and
CloudFront before the load balancer — and adds no rule, no secret and no second
base.

#### What the deploy already proves, and what it does not

`deploy-agent` already reads the parameter before its first mutation, under the
runtime session; a value that is absent, empty or not `https://` refuses the run
with `The stage contract api_base_url is unavailable` before `readServiceFloor`,
#439's Cognito read, the pair rules, `agent-bootstrap`, the schema-journal probe,
`agent-migrate` and the change set, so Beta is unchanged. The same value feeds the
run's three endpoint reads — `GET {base}/health` for the Service floor,
`GET {base}/chat/health` for the agent's identity, and the 300-second bake's
`GET {base}/chat/readyz` — so every run exercises the published base against the
live Service and agent, and a base that cannot answer fails the run before the bake.

All three calls originate from the deploy job's network position, not the task's.
They prove the base is a real, answering Service endpoint; they do not prove the
settled task definition carries the entry, and they do not prove a task in the
private subnets reaches that endpoint.

#### What this source proves, and what the coordinated deployment proves

The merged source and its template prove the configuration half: one
`SERVICE_API_BASE_URL` entry, a `Ref` to a defaulted
`AWS::SSM::Parameter::Value<String>` whose `Default` is exactly
`/anywear/beta/api_base_url`, no `cloudfront.net` literal in the environment and no
`Secrets` (`test/infra.test.ts`). The deployed half belongs to the coordinated
`deploy-agent` after this merge: the settled task definition, `POST /chat` answering
from the wardrobe instead of `503 {"error":"service_not_configured"}`, and
`query_wardrobe` / `start_vto` `tool-result` events carrying data rather than
`service_unavailable` or `service_timeout`. The run prints no line for this value;
the settled task definition is where an operator first sees it.

### E2E gate outcomes and recovery (#338, #358)

A `deploy-runtime` run that took the hold ends with exactly one outcome line in its
step summary and its `outcome` step output, and that outcome is one of three values.
`passed` means the dispatched `full` gate run concluded `success`; the run object
is the verdict, and no record or artifact is produced. `failed` means a verdict is
known, in any of three ways: the dispatched `full` run reached a terminal state as
`failure`, `cancelled` or `timed_out`; it had not reached a terminal state when the
55-minute hold ceiling was reached (recorded as a `::warning`, never an error); or
the dispatch step's receipt proves nothing was submitted (`not_submitted`) and
created no run. `unobserved` means no verdict was formed: the dispatch step recorded
no receipt or an `acceptance_unknown` one, or the run it named could not be read —
every bounded by-id read answered `404`, or a read failed another way (`401`,
`403`, a `5xx`, a transport timeout, a body that is not a run, or a `200` naming a
different id). The outcome line then names the run when one was recorded, the reads
it made, the waits between them (15 000 ms in total) and the dispatch receipt, and
asserts no verdict; the step exits non-zero so the operator re-runs it. The `deploy`
job's own success stands in every case — a red gate run is a red E2E run, never a
failed deployment — so do not redeploy to recover. Re-run the gate on the live tuple
instead, with one `AnyWear-E2E` `beta-e2e.yml` dispatch carrying all five inputs:

- `operation=full`
- `trigger=release-gate`
- `expected_service_commit=<the live Service commit>`
- `worker_slot_offset=0`
- `dispatched_by` left empty — the run name then states `@<actor>`, the identity
  GitHub recorded when it created the run

When an `AnyWear-Infra` writer holds the Beta tuple, the queued alternative is
`AnyWear-Infra`'s `schedule.yml` with `operation=full` and the expected Service
commit: it waits in `anywear-infra-runtime` and dispatches the same `release-gate`
gate as its own child, which then carries that Infra run's URL.

Those are the workflow's own inputs and its `release-gate` validation admits them:
the operation must be `full`, the expected Service commit is required, and the
worker slot offset must be `0`. `manual` and a direct `release-gate` dispatch must
both leave `dispatched_by` empty; `deploy-gate`, `deploy-smoke` and `scheduled`
require the dispatching run's HTTPS URL, and a non-empty value is accepted only from
a run an app identity created. Only a `full` run is the gate verdict, so neither a
`smoke` dispatch nor a re-run of a failed gate run recovers the tuple.

A run whose job list cannot be read is not an `unobserved` gate outcome: the run's own
conclusion stands and the outcome line says `failed job(s): none named (the job
list could not be read: …)` on a `::warning`, so an unread job list never invents a
verdict or hides one.

The escape from a stuck hold — or from a refused admission — is to cancel the
**gate** run, never the deployment run. Cancelling the gate run makes the observed
run terminal, so the gate job records `failed` and ends at once, and it empties the
admission check immediately. Cancelling the deployment run releases
`anywear-infra-runtime` but leaves the child gate run running against a tuple
nobody is holding.

The admission read gates every `mutate.yml` operation, not only `deploy-runtime`. It
is the first work in the `deploy` job, after checkout and `npm ci` and before the
release-byte download and the mutating composite, so a refusal is a normal failing
step that names the gate run holding the environment and happens before any AWS
credential is requested. Wait for the named run, or cancel it and re-dispatch the
deployment. It reads the AnyWear-E2E repository's own run list, one page per poll,
and filters client-side on each run's `path`, `display_title` prefix and nonterminal
status, so a renamed workflow file cannot hide a holder. It accepts exactly one pair:
the `.github/workflows/beta-e2e.yml` path and the `Beta E2E gate: full` run-name
prefix. Steps 2–5 of the rename accepted both the retired and the current literal on
purpose: a run keeps the `path` it was dispatched under, so runs written under either
name could still be nonterminal while the window closed, and missing one would admit
a deployment rather than fail it. Step 6 is that shrink, and the both-literal set must
not return — the retired gate file and its stub are gone, so nothing can be dispatched
under the retired name, and re-adding it would only widen the predicate.
A `publish-client` run passes the same gate and then takes its own three steps; the
scheduled entry runs no admission read of its own because it dispatches E2E and
mutates nothing.

### The scheduled entry (#344)

`schedule.yml` is Infra's scheduled gate entry. It runs daily at
`17 3 * * *` UTC and on a manual dispatch of `reconcile`, `smoke` or `full`, and it
is the single writer's starter for the E2E gate on the served tuple: it holds
`anywear-infra-runtime` for the whole run, so a nightly reconcile queues behind an
in-flight mutation instead of racing it.

| Operation | E2E `trigger` | Expected commits | What it asks |
| --- | --- | --- | --- |
| `reconcile` | `scheduled` | none | Expire the left-behind identities and resources the run names, and report each retained identity with its own deadline |
| `smoke` | `deploy-smoke` | none | The diagnostic suite against the live tuple |
| `full` | `release-gate` | `expected_service_commit` (40-hex, required); `expected_client_commit` optional; `expected_agent_commit`, `expected_agent_image_digest` and `agent_url` optional, given together | The regression suite; the run's own conclusion is the gate verdict, and it produces no record |

`preflight` proves reviewed main, `ENABLE_BETA_MUTATION=true` and the
operation/input scope — `full` requires a 40-hex Service commit, only `full` accepts
either expected commit or the agent triple `expected_agent_commit`,
`expected_agent_image_digest` and `agent_url`, given together or not at all — with
no token. A `full` dispatched without that triple renders `agent=-` in the run
name's third segment and asserts no pair. `e2e-gate` mints exactly one App installation
token narrowed to `AnyWear-E2E` with `actions: write` only, dispatches
`beta-e2e.yml`, and records exactly one `passed`, `failed` or `unobserved` line in
the step summary and the `outcome` job output, using the same 55-minute ceiling and
recorder as the deploy chain's gate job. The job name `e2e-gate` is fixed: the E2E
repository's admission read keys on the writer pair `mutate.yml` → `e2e-gate`
and `schedule.yml` → `e2e-gate` (during the #491 transition it accepts both the old
job names and `e2e-gate`), so renaming it hides this writer from the gate run it
starts. The entry declares no `environment`, no `id-token` and no AWS credential, and
creates no record of its own. The trigger names are E2E's own contract: the schedule
event carries no inputs, so the workflow names `reconcile`, and the E2E
`worker_slot_offset` keeps its reviewed default (`0`), which all three triggers
require.

### Schema-boundary gate and applied evidence

`deploy-runtime` refuses before any mutation unless the live database is inside the
sealed artifact's declared range, except on the Service deploy chain's
`delivery_trigger=deploy`, where the one refusal a migration repairs — an owed
minimum and nothing else — is carried forward in the same run before synthesis. The
gate runs after the stage-contract read and the parameter resolution and before
template synthesis, so a refusal that is not carried leaves the Runtime stack's
`LastUpdatedTime`, template and parameters unchanged and creates no change set.

- **The release declaration.** `service-schema.json` (the `verify` job publishes it
  as `deploy-runtime`'s only travelled asset, and the deploy job's byte proof
  re-hashes and strictly validates it before any credential) states the release's
  ordered Drizzle journal, `current_version`, `minimum_version`,
  `minimum_migration_count` and one
  `{id, idx, created_at, sha256}` row per migration. An unknown `schema_version`,
  a changed member or an internal misalignment refuses as `asset-invalid` before
  any AWS call.
- **The live read.** One bounded, read-only `schema-journal` one-shot from the
  existing `verify` task family prints exactly one canonical-JSON
  `anywear_applied_schema` line (applied version or null, journal-table presence,
  at most 256 ordered `{id, hash, created_at, tag}` rows, local journal length).
  The gate reads the stopped task's CloudWatch stream with the reviewed bound (16
  pages x 1000 events, 4096 messages, five two-second attempts, two matching
  complete scans), proves the task/definition/log identity and command, and
  refuses `reader-evidence-unavailable` on malformed, ambiguous or changing
  evidence.
- **The reader rule.** The selected release image is read first, and a non-zero
  exit is a hard refusal, never a fallback: it is never retried on another image
  and the gate reads no CloudWatch stream on that path, so the class is the exit
  code alone. Exit 3 is the residual `reader-failed` — the image named no class,
  which is what an image older than #257 does — with the failing task stream as
  the follow-up. Exit 4 is the `schema-journal` connect timeout
  (`CONNECT_TIMEOUT`): the gate refuses `reader-connect-timeout`, names the
  connect timeout, says the database did not answer in time, says to dispatch the
  run again, and says it is not a schema-boundary disagreement. Exits 5-11 each
  name the class the Service action proved. The rule performs one bounded read
  under the existing verification-task role and the existing task definition (no
  task-definition change), and the nine exit-coded reasons with the one operator
  action each message carries are:

  | Exit | Reason | Operator action |
  | --- | --- | --- |
  | 3 | `reader-failed` | open the task stream; an image older than #257, an error outside the stages and a close failure after a good read all land here |
  | 4 | `reader-connect-timeout` | dispatch the run again; a sleeping database is a retry, not a code or migration decision |
  | 5 | `reader-configuration-invalid` | correct the task's database inputs |
  | 6 | `reader-secret-unavailable` | check the secret and the reader permission |
  | 7 | `reader-image-journal-invalid` | fix the release |
  | 8 | `reader-connection-failed` | dispatch the run again |
  | 9 | `reader-credential-refused` | correct the username or password |
  | 10 | `reader-privilege-insufficient` | restore the SELECT grants |
  | 11 | `reader-applied-journal-invalid` | inspect the Beta database |

  Exit 0 without a marker (a release image that predates the reader) triggers
  exactly one fallback read from the deployed image and records
  `reader.source=deployed-image`; if neither image reports the journal the run
  refuses `reader-unavailable`. At most two one-shot launches happen per gate
  invocation, at the existing Fargate size and under the existing one-shot
  timeout: the ECS `TasksStopped` waiter's shipped 100 attempts of 6 seconds
  (about 600 seconds), inside the runner's 4,200-second process timeout and the
  `deploy` job's 120 minutes. A run that reaches the waiter's ceiling fails,
  leaves the task running and names the task it left. A launch that starts no
  task, or prints no single readable task identity, makes the gate refuse
  `reader-failed` with a sentence stating which launch state it observed, and
  the launcher's own stdout and stderr are written to the step log above that
  refusal; that launch state is never inferred from the launcher's exit status
  alone.
- **The follow-up the message cannot carry.** The exit code proves one class and
  the message carries one action; three classes need a second step. For
  `reader-configuration-invalid` (5) read the task stream: it names which
  database input is missing or malformed, and the verify task definition lists
  the four inputs to check — `DB_SECRET_ARN`, `DB_HOST`, `DB_PORT` and `DB_NAME`.
  For `reader-secret-unavailable` (6) the message already carries the denied-read
  remedy; a throttled read means dispatch the run again, and a repeat means the
  secret or the reader role. For `reader-connection-failed` (8) a repeat means
  the endpoint, the database name or the network: the class merges the session
  that did not open and the read that did not complete, and it deliberately does
  not claim which one fired.
- **The comparison.** Every violation is collected: no recorded live version
  (`live-version-unproven`), an applied version below `minimum_version`
  (`below-minimum-version`), a differing `{sha256, created_at}` at a shared index
  (`journal-entry-differs`), an applied row the release does not contain
  (`applied-beyond-release` — the #156 defect: the old predicate compared only
  `min(selected, applied)` entries and reported an ahead database compatible),
  and a shortfall below `minimum_migration_count`
  (`below-minimum-migration-count`). A shortfall at or above the count boundary
  is compatible and records `pending_migrations`; an applied version ahead of the
  release with a contained journal is an observation (`version_ahead`), not a
  separate refusal. The comparison is positional against the release journal, so
  a duplicate or out-of-order live row cannot be absorbed.
- **The schema carry-forward on the delivery path (#421).** On the Service deploy
  chain's `delivery_trigger=deploy`, a boundary read whose violations are all
  `below-minimum-version` and/or `below-minimum-migration-count`, and whose sealed
  asset validated, proves the live applied journal is a matching prefix of the
  release's journal and the recorded version is not ahead of the release — so the
  only writes that migration can make move the recorded version up to this
  release's value. That same `deploy` run then carries the migration forward: it
  prints the refusal it carried, writes one `schema-carry-forward` step line
  naming the release tag, the Service commit and the owed migration ids, runs the
  release's own `dist/migrate.js` as one `beta-anywear-migrate` one-shot on the
  release image under the existing migration task role (the same stack
  preconditions, command, task family and identity the standalone `migrate`
  operation uses), re-reads the boundary through the same gate, and proceeds to
  template synthesis **only** on a `compatible` re-read, whose second
  `schema-boundary` line carries the advanced journal. Every other refusal — a
  divergence, an ahead database, an unproven journal, an invalid asset and every
  reader failure — refuses before any stack mutation and launches no task, and a
  **manual** `deploy-runtime` keeps the read-only `verify` family only: on an owed
  boundary it fails with the action naming `operation=migrate`,
  `service_artifact_tag` and `service_commit`, and the person dispatches `migrate`
  and then `deploy-runtime` again. A migration task that fails, or a re-read that
  still refuses, ends the run before synthesis and the change set; its one
  `$GITHUB_STEP_SUMMARY` line states that the `beta-anywear-migrate` task ran, that
  the applied journal may have advanced and that no change set exists, and names
  the task's own `beta-anywear-migrate/OneShot/<task-id>` stream as the follow-up —
  a stack precondition that refuses before the launch says instead that no task was
  registered. A `compatible` read registers no migration task and adds no second
  read.
- **The operator action each refusal carries (#421).** Every non-reader refusal
  appends exactly one `Operator action: <action>` clause and closes with the stage
  it refused at: `nothing was synthesised or changed` before any mutation, or, on
  the carry-forward's re-read, the statement that the migration task ran, the
  applied journal may have advanced and no change set exists. Only the two owed
  reasons name the migration dispatch; the four non-owed rows carry no
  `operation=migrate` clause and no `service_artifact_tag`/`service_commit` value,
  because a migration cannot repair them.

  | Reason | Operator action |
  | --- | --- |
  | `below-minimum-version`, `below-minimum-migration-count` | dispatch `mutate.yml` `operation=migrate` with `service_artifact_tag=<release tag>` and `service_commit=<release service commit>` for the release's first owed migration, then dispatch `deploy-runtime` again |
  | `live-version-unproven` | establish the Beta database's applied journal before dispatching `migrate` |
  | `journal-entry-differs` | review the release's edited migration against the applied journal and publish a forward fix |
  | `applied-beyond-release` | deploy the release whose journal the database has applied, or publish a reviewed forward fix |
  | `asset-invalid` | re-publish the sealed artifact with a valid `service-schema.json` |
- **What the run shows.** On success the deploy step logs one `schema-boundary`
  line: `result=compatible`, the asset digest (`asset.sha256`, bare 64 hex), the
  artifact identity (`{tag, service_commit}`), the reader identity
  (`{source, service_sha, image_digest}`), the compared `applied_rows` and the
  boundary body. On refusal the thrown `SchemaBoundaryError` names the reason and,
  for a non-zero reader exit, prints the exit code, the failed part and exactly
  one of the reader-rule actions; exit 3 and an unassigned code say no class was
  named and print the code. It also names every violation with both sides and the
  reader/task identity, and it carries `evidence.applied_rows` and
  `evidence.reader(s)` for the log; no CloudWatch stream is read on any non-zero
  exit. A non-reader refusal appends its one action from the table above, carries
  `evidence.asset_valid` and, when the shortfall is the owed minimum, the
  `evidence.owed_migrations` it names, and closes with the stage's sentence. The
  stack's unchanged `LastUpdatedTime`, template and parameters are the
  proof it was not touched. The admitted body the gate validates is:

  ```json
  {"result":"compatible",
   "asset":{"sha256":"<64 hex>","current_version":22,"minimum_version":20,
            "minimum_migration_count":24,"journal_length":26},
   "applied":{"schema_version":22,"journal_length":26},
   "comparison":{"checked_entries":26,"prefix_sha256":"<64 hex>","pending_migrations":0},
   "reader":{"source":"selected-image","service_sha":"<40 hex>","image_digest":"sha256:<64 hex>"}}
  ```

  `prefix_sha256` is `sha256(canonicalJson(appliedRows.slice(0, checked_entries)
  .map(({created_at, hash}) => ({created_at, sha256: hash}))))`; the gate recomputes
  it from the rows it compared, and it is part of the returned boundary body only.
- **The consequence.** A refused run has no change set, no mutation and no deployed
  identity; the failing step's message is the refusal. A database migrated by a
  newer image is no longer rollback-compatible: the journal comparison refuses it
  and a reviewed forward fix is required. The one exception is a re-read that still
  refuses after the carry-forward: its `beta-anywear-migrate` task did run, the
  applied journal may have advanced, and no change set exists.

A dispatch uses explicit inputs, for example:

```sh
gh workflow run mutate.yml --repo anywear-ai/AnyWear-Infra --ref main \
  -f operation=deploy-platform \
  -f service_artifact_tag="$SERVICE_ARTIFACT_TAG" -f service_commit="$SERVICE_COMMIT"
```

For state-only observation dispatch `runtime.yml`; it takes no value and works
with the stage switch closed. For mutation select `mutate.yml` and its operation,
adding identity/retention only for `deploy-*`/`restore-release`, tester payload
only for `add-testers`/`set-testers`, and the artifact identity only for
`deploy-platform`, `deploy-runtime`, `restore-release` and `migrate`. There is no
admission-mode input. A hand-dispatched `deploy-runtime` leaves both context
inputs at their defaults (`delivery_trigger=manual`, empty `dispatched_by`): the
`deploy` value and its run URL belong to the Service deploy chain, and no value
names the release chain: a version tag asserts the sealed artifact and changes
nothing in Beta, so a tag-shaped dispatch is rejected at the dispatch layer.
A deployment that changes a configured stack needs no separate observation
dispatch: the run's own conclusions, the `beta` Environment deployment and the
stack's CloudFormation events are the deployment's evidence. Read-only `state`
through `runtime.yml` remains the way to document live state outside a deployment
run, and it changes nothing. Initial role bootstrap uses the
[Foundation-only procedure](cutover-and-recovery.md#foundation-only-bootstrap),
because no sealed Service artifact is needed to create the artifact publisher role.

### Foundation service set (retired by #195)

The `infraServices` CDK context and the two per-service deployment roles it named
(`beta-<service>-deploy-role` and `beta-<service>-deploy-cfn-role`, with the
immutable OIDC subject derived from the descriptor) were retired by #195 with the
Service deploy chain. `bin/infra.ts` now rejects a stale `infraServices` context
explicitly before creating any resource, the synthesized Foundation contains no
per-service role, and the stage contract no longer exports the role-naming
helpers. The Runtime stack deploys through the existing `beta-infra-deploy-role`
and the standard CDK bootstrap path; `deploy-runtime` is the operation. Issue
#199's separately authorized `deploy-foundation` removed the four retired
resources from the live Foundation.

## Retained Beta sizing (retained on the Runtime stack)

Issue #95 adds one retained sizing parameter without changing lifecycle
authority. `BetaApiSizingProfile` defaults to `s1` (API CPU 512 / memory 1024
MiB); `s2-api` selects CPU 256 / memory 512 MiB together. The S2 profile remains
an unqualified candidate until same-image acceptance and recovery evidence are
recorded. Worker remains CPU 1024 / memory 2048 MiB, and API desired/minimum
counts stay 1/1.

`BetaApiSizingProfile` is a parameter of `AnyWearRuntimeStack-beta` and remains
on it while paid compute is stopped. `deploy-runtime` reads the live retained
value and passes it back unchanged, so an ordinary deployment preserves it; the
operation exposes no sizing input, and it fails closed on an unreviewed retained
value. A pre-parameter deployment means `s1`. Unknown retained values fail closed
in the state observer and in the deploy parameter resolver. The parameter starts
and stops nothing and grants no environment writer. State-only observation
reports the retained profile but cannot prove a running task size.

The second retained switch — the sizing-telemetry parameter and the container
environment entry it fed — was removed by #183 together with the Service sizing
observations that read it, so no sizing or telemetry input remains. The
`deploy-runtime` transition that dropped both from the live stack completed on
2026-10-23 (run 39929648413, a passed 600-second bake with 40 probes under the
then-current calibration), and its recorded identity accepted only the template it
deployed. Issue #220 recorded the next Runtime identity transition — the
age-alarm calibration — and it deployed in `mutate.yml` `deploy-runtime` run
39988090020, so the live check again accepts only that recorded identity:
the `ed4e99ee…` template the #183 transition deployed is retired as the predecessor,
and the deployed `Original` normalises to the new recorded identity. A
stop/start is never the way to drop a retained parameter: a stop deletes the Runtime
stack, and a start already deploys a template without it.

## Tester allowlist and status

The tester allowlist is the only admission input and the only tester operation
surface. Dispatch alone supplies `tester_emails` as a JSON string; normalization
happens before credentials, so the dispatch value is normalized before any AWS
session exists. `admission-status` requires the empty array `[]`; add/set use exact
normalized email addresses, at most 50 users and the bounded SSM payload size. An
empty payload says nothing about the current list.

A tester run writes no operation record and no payload-hash artifact. What an
operator reads is the run itself. A write is one SSM write through the deployed
Service lifecycle `set-testers` command — with no admission or lifecycle
precondition — followed by one read-back: the Service `status` line and the SSM
value must agree on `tester_count` and `tester_allowlist_hash`. `admission-status`
performs the same comparison without writing. The step log prints one JSON line per
operation — `{"operation":"admission-status","tester_count":N,"tester_allowlist_hash":"<64 hex>","matches":true}`
for a status read, and the same count/hash proof for a write — and no line carries a
tester address. On success the step summary also carries the closing
`Infra operation <operation>; source <sha>` line. No record, no `.sha256` companion
and no artifact is produced or published (#207).

### Registration contract

Cognito `PreSignUp` is the one admission decision, for every `triggerSource`. It
reads only `/anywear/beta/tester_allowlist` (one `ssm:GetParameter`, one attempt, a
2-second deadline inside a `PreSignUpLambda` timeout of 10 seconds) and admits
exactly a normalized member; a missing, malformed, oversized, unavailable or denied
read refuses registration with the same message and a distinct log reason. An
account that exists is never re-gated: the allowlist constrains registration only.
`PostConfirmation` provisions unconditionally and has no admission SSM grant, and
`migrate`, `restore-release` and `runtime.yml state` read no admission state. The
user-pool `custom:e2e_bootstrap` attribute stays in the pool schema (AWS cannot
delete it) but is inert: no reader, no writer and not part of the app client's read
attributes.

### Tester status contract

The deployed Service lifecycle `status` prints exactly one JSON status line:

```json
{"action":"status","tester_count":2,"tester_allowlist_hash":"<64 lowercase hex>", "...": "backlog fields"}
```

`tester_allowlist_hash` is `sha256(JSON.stringify(<normalized, sorted, unique,
lowercase emails from the SSM value>))`, lowercase hex. The Infra reader selects the
line by `action === "status"`, requires the integer `tester_count` (0–50) and the
64-hex hash, and rejects any line that looks like a status but is malformed. It
does not read, require or mention an admission mode or record. Optional backlog
fields are validated when present but are diagnostic evidence, not an admission
decision. The bounded-log read still proves the stopped task's exact definition and
CloudWatch stream with matching complete scans; missing, duplicate or malformed
status evidence fails.

After cutover, Service's `beta-testers` entry point retains application-data
`cleanup` only. Infra owns status/add/replace. `beta-service-data-role` can run
only the reviewed verification/tester-cleanup families and pass their exact task
roles; `beta-service-artifact-role` has ECR publication rights without data/runtime
rights. Cleanup uses the separate `beta-anywear-tester-cleanup-task` role exposed
as `CleanupTaskRoleArn`; it does not receive the lifecycle task's admission-parameter
permissions. E2E delegates application cleanup through the pinned Service cleanup
entry point in its scheduled window. Its E2E gate role passes only the
read-only verification/execution task roles and cannot schedule tester cleanup or
tester configuration directly. Migrate older direct recovery helpers
before retiring the old role; no shared-role fallback is allowed. Enumerate nested
cleanup jobs and ECS tasks before narrowing or retiring access.

The approved cleanup permissions include `ReceiveMessage`, `DeleteMessage` and
`ChangeMessageVisibility` on both exact DLQs. IAM limits AWS actions/resources;
it cannot filter individual DLQ message IDs, SQL statements or ECS container
commands. Exact cleanup is constrained by the trusted helper in the selected
immutable Service artifact, the reviewed exact payload and the coordinated writer allocation. Reading `DatabaseSecret` does not create a database principal with
read-only grants. Verification's read-only behavior comes from the reviewed
command and its read-only transaction, including the authenticated inspection's
`repeatable read read only` transaction; secret access alone does not enforce it.

Issue #86's fixed cleanup capability lives in Workload as the versioned
`beta-anywear-tester-cleanup` Standard state machine, with a 30-minute timeout.
`CleanupStateMachineVersionArn` is the execution input; the unversioned
`CleanupStateMachineArn` is for inventory. Its published definition binds both
complete ECS task-definition ARNs, their selected image, roles, private network
and commands. A latest task-family revision is never an execution input.
Each task supplies a distinct 64-character SHA-256 ECS client token derived
from the machine execution ARN and fixed verify/cleanup suffix. No general
state retry reruns cleanup after an uncertain outcome.
The envelope supplies schema version 1, string `operation_id`, `run_scope`,
`request_sha256`, `service_commit_sha`, `service_image_digest` and serialized
`cleanup_request`. Service identity must equal the deployed Workload parameters
before verification starts. The original envelope is serialized before either
task adds result data, then passed to Service's fixed
`dist/ops/beta-cleanup-operation.js` wrapper for complete request validation.

Both optimized ECS `.sync` results must identify the exact cluster and task
definition, `LastStatus=STOPPED`, exactly one `OneShot` container, `ExitCode=0`
and the selected image digest. Missing, nonzero, mismatched or ambiguous task
results fail; verification failure prevents cleanup. Successful machine output
is `anywear_beta_cleanup_tasks` schema version 1. It carries operation/hash/scope,
selected Service identity, cluster/log group, both actual task and definition
ARNs, stopped statuses, exit codes and fixed log-stream prefixes. It does not
assert a database commit from task completion alone.

Before Cognito deletion, E2E independently authenticates the exact immutable
machine version/input, stopped ECS tasks/definitions and fixed CloudWatch stream.
It requires one complete `ANYWEAR_BETA_CLEANUP_RESULT=` record from the selected
Service wrapper after cleanup returns, with matching operation/hash/scope and
Service identity plus `transaction_committed=true`. Duplicate, missing or
truncated proof rejects the cleanup result. E2E receives only the additional
fixed task-definition/cluster task reads and the two fixed log prefixes; it
cannot register or run cleanup tasks, pass their roles or change data directly.
Publishing this capability is source delivery only. A new selected Service
release containing the wrapper, separately authorized active-Beta deployment,
authenticated deployed version and the E2E gate remain separate gates.

The named machine, immutable versions and fixed task revisions have CloudFormation
`Retain` deletion and update-replacement policies. Retention preserves evidence;
it does not authorize invocation of a previous capability. Invocation and the
machine role's task-launch policy grant only the current exact version/revisions.
Before updating the cleanup capability, its roles/tasks or selected Service,
inventory matching executions, execution history and cluster tasks, then
reconcile every running, unknown or unresolved result before updating the cleanup
capability, its roles/tasks or selected Service. No such
operation may span a capability update: updating the shared machine role can
revoke the preceding version's exact task grants. If recovery must invoke an
older retained version after an update, first review an explicit bounded list of
its exact version/task ARNs and their compatibility; no wildcard, latest-family
fallback or retention-only claim supplies that authority. Retained resources
remain inventoried for separately authorized cleanup.

Immediately before every Platform or Workload CDK call, including recovery,
the runtime checks the exact synthesized cleanup output name and performs two
matching complete bounded execution/task inventory scans. Active, pending,
unknown, malformed, incomplete or changing inventories block deployment. The
cleanup task-family filters use the existing cluster-scoped ECS read permission;
IAM does not restrict that read to individual task families. The family executor
admits the exact cleanup machine/execution read ARNs only
for Platform/Workload deployment and recovery operation sessions.
Read-only state and final qualification sessions receive no Step Functions
permissions; neither can replace the cleanup capability or invoke cleanup.
Historical terminal failures require separate result reconciliation
instead of permanently blocking every future deployment. A terminal failure is
not proof of transaction rollback or successful cleanup recovery. First install
requires stable Workload output and Original template absence plus cleanup-family
task cessation and inspection of retained orphan machines outside the stack.

## Coherent release recovery

`restore-release` requires `retention_protection=true` source context, so a
recovery synthesizes the same Base shape the live stack already carries. It
reconciles only
`AnyWearPlatformStack-beta`, requires an existing terminal Runtime ("start first"),
and reads no admission state: the tester allowlist constrains registration only, so
neither `migrate` nor `restore-release` nor `runtime.yml state` has an admission
precondition. Status evidence comes from the authenticated stopped task's actual
definition and exact CloudWatch log stream, with bounded pagination and matching
complete scans; missing, malformed or duplicate status fails. No CFN, service
scaling, migration or drain is part of a tester operation.

For a source-only tester operation, the committed
historical runtime-only stack-source map (deleted with the selection contract) retained all four
recorded producers, including Platform/Workload `ada13617da0280ca9a7da0798577db286e714edc`
from [S1 release restore](https://github.com/git-malu/AnyWear-Infra/actions/runs/37970047230)
(attempt `1`, deployment artifact `11635817118`). The earlier successful restart
and its recorded deployment evidence remain historical, not the current
map's Platform/Workload source.
Foundation remains Infra `88679b61630bc2344258cafb0d35b4d0b02e3a0d` and Billing
remains Service `58444ebe15a0ea08ca8f0c8aa91d0ba8a7bfb759`.
Its current executor can be newer without relabeling unchanged stack producers.
If actual producers change, review a new exact map before use. New recovery
operations (`restore-release`) reject
`@executor` on any untouched stack.

> **Historical evidence.** The historical restore sequence below and the
> [admission-mode migration and rollout](#admission-mode-migration-and-rollout-historical-pre-158-step-c)
> section record the specific Beta rounds as they were executed before #158 step C.
> They mention the `selection`/`stack_sources` contract and `deploy-workload`
> because those existed at the time; both are now deleted, and since #195 the
> Runtime slice is deployed by this repository's `deploy-runtime` operation. Do
> not attempt any `selections/...`, `stack-sources/...` or `deploy-workload`
> command from these records.

**Historical restore sequence (before #158 step C; the current single-stack
behavior is in the [operation table](#entry-points)).** `restore-release` had one
activation precondition: admission already closed. A
stable stack status is required for the CloudFormation mutation itself, not as an
activation requirement. It verifies the selected candidate image's raw
runtime-policy identity, migration journal and compatibility with the applied DB
before either CFN deployment. It then deploys selected Workload, verifies its four
parameters and stable interfaces, deploys selected Platform, and qualifies selected
health and verification in the same queue. The strict fulltuple observer runs only
after this coherent sequence. Workload/Platform source rows bind this executor;
Foundation/Billing retain their explicit historical producers. Review the exact
Platform component/resource diff and recovery selection before allocating runtime.
The operation never migrates, changes retention, writes testers or opens
admission. It preserves observed membership and closed admission at every deploy
boundary, and its postcondition is a terminal Platform stack plus an existing
terminal Runtime stack after each deploy.

An old signed release alone does not establish a usable rollback image: a raw
policy-byte mismatch fails the existing candidate check even if canonical policy
and schema match. A reviewed current coherent release is also a recovery input.
The (now-removed) single-stack `deploy-workload` operation remained strict; when an
older selection had different Lambda bytes, its final fulltuple observer failed
until Platform matched. Do not weaken these checks or call that mixed state a
successful recovery. Any restore failure records its stage, observed CFN
parameters/activity, admission and task evidence, with
`requires-explicit-recovery`; those CFN parameter
readbacks are not actual running ECS identity proof. It never automatically
deploys the other stack, reverts or reopens admission. A final observation
failure still fails the job and records the preserved operation artifact as
`partial`: the mutation completed but its end state is unverified. Only a
separately reviewed recovery may proceed from the observed partial state.

## Evidence and operation recovery

A protected Beta operation is audited from facts the platform already keeps. There
is no operation record, no deployment record, no `.sha256` companion and no
`record` job (#207); the four controls below still refuse before they act, and a
failed or partial run still ends visibly failed.

**What to read, in order**

1. The Actions run: its trigger, actor, source SHA, the job list and each job and
   step conclusion. `preflight` and `verify` are green with no environment and no
   AWS identity; `deploy` is the only job that held a credential.
2. The `beta` Environment deployment attached to the run, which names the commit
   the run deployed.
3. CloudFormation's own stack events and current status for the stack the
   operation scoped (`AnyWearFoundationStack`, `AnyWearPlatformStack-beta`,
   `AnyWearBillingStack-beta`, `AnyWearEgressStack-beta` or
   `AnyWearRuntimeStack-beta`), plus the `Original` template's parameters
   (`ServiceCommitSha`, `ServiceImageDigest`, the one retained sizing profile and
   the two stage constants on the Runtime stack).
4. The Releases API: `service-artifacts-<service commit>` is immutable, its tag
   resolves to that commit, and each published asset carries its `sha256` digest.
   The deploy step log prints the per-asset digest comparison it performed.
5. ECR: the image digest under the `beta-anywear-service` tag
   `service-artifacts-<service commit>`.
6. The deploy step log's `beta-anywear-ecs-identity` line, present whenever the
   ECS identity proof passed, including on a run a later gate failed: keyed by the
   two service names, `beta-anywear-api` and `beta-anywear-worker`, each entry
   names the service ARN, the task-definition ARN, the task definition's content
   hash (bare 64 hex), the image reference that task definition carried (ending
   `@sha256:<64 hex>`) and the release image digest it was compared with. Since
   issue #316 the line also carries the `settle` block — `window_seconds`,
   `poll_seconds`, `reads`, `first_read_at`, `settled_at` and `waited_seconds` — so
   an operator can tell "settled on the first read" from "settled after twenty".
   A refused proof writes the `beta-anywear-ecs-steady-state-unmet` line instead
   (see [steady state, the settle window and the worker's contract](#steady-state-the-settle-window-and-the-workers-contract))
   and fails the run.
7. The deployed endpoints: `/health` (`service_commit`, `image_digest`,
   `minimum_client_version`, `status`) and `/readyz`, which is the bake gate's
   probe path.

### Recovering a failed agent publication (#424)

**A publication that pushed the image and then failed is recovered by adopting
the pushed image, not by deleting its tags; only two named states need an
operator's own AWS session.** `agent-beta.yml` in `anywear-ai/AnyWear-Agent`
reads what ECR and the release actually hold, then pushes, adopts, or refuses
with one named action and the authority that action needs. This section states
that procedure; it is not a runtime proof. The adopt path is proven by a later
authorized publication run against a real orphaned tag pair.

**What the operator sees.** The failed run is red in its `publish` job before
`record`: `Publish the image under both tags and read the digest back` (or a
recovery run's `Adopt the pushed image identity`) completed, and `Write the three
sealed release assets`, `Create the draft release and upload exactly three
assets` or `Prove the published sealed identity` did not. A push that stopped
between the two tags leaves the one-tag state repaired below. The state to act
on is what `Resolve the publication state` prints on the recovery dispatch:

```text
Agent publication state
  source: <40-hex>
  build: success
  agent-artifacts-<sha>: sha256:<64 hex A>
  protected-agent-<sha>: sha256:<64 hex A>
  release: absent
  decision: adopt
  digest: sha256:<64 hex A>
  repairs: none
```

The block names `source`, `build`, each tag's digest or `absent`, `release:` and
`decision:`. `release:` is `absent`, `published (draft=false, immutable=true,
assets=<n>)`, `draft (draft=true, immutable=false, assets=<n>)` or `published
but not immutable (draft=false, immutable=false, assets=<n>)`. `push` prints
`digest: read back from ECR after the push`; `adopt` prints the `digest` and the
`repairs` list (`none`, `artifact` or `protected`); a refusal prints
`decision: refuse (<code>)` and fails the step with the refusal block below.

**The dispatch.** Recovery is a `workflow_dispatch` of `agent-beta.yml` on
`main` with the stage switch open:

```sh
gh workflow run agent-beta.yml --repo anywear-ai/AnyWear-Agent --ref main
```

Recovery is possible only while `main` is still the failed commit. The release
tag derives from `GITHUB_SHA`, and both publisher guards pin `refs/heads/main`
with `GITHUB_SHA == GITHUB_WORKFLOW_SHA`: after a later merge the dispatch names
a different tag and the pushed image is unreachable, and a re-run replays the
failed commit's own workflow file rather than this recovery.

**What the chain decides.** `Validate protected publisher configuration` reads
the release before any AWS credential, so a sealed or unsealed release is
refused there with both tag lines `not read (no AWS credential yet)`. `Resolve
the publication state` then reads each tag and re-reads the release at the
mutation point, and one decision follows:

| Found state | Decision | What happens |
| --- | --- | --- |
| neither tag, credential-free build green | `push` | push both tags, read the digest back from ECR, seal and record |
| one or both tags at one digest, no release | `adopt` | prove the pushed bytes, seal and record; repair only a missing tag |
| two tags at two digests | `digest_conflict` refusal | neither digest is chosen or overwritten; an operator deletes both tags |
| sealed immutable release | `sealed_release` refusal | deploy it with `deploy-agent`; never rebuild or overwrite it |
| a draft, or a published release that is not immutable | `unsealed_release` refusal | `gh release delete`, then dispatch again |
| the adopt proof fails | `provenance_failure` refusal | an operator deletes both tags |
| neither tag, build not green | `build_failed` refusal | dispatch again once the credential-free build succeeds |
| a tag appeared after the state read | `state_changed` refusal | write nothing; dispatch again so the chain adopts the tag |

The credential-free build still runs on a recovery dispatch, but adoption does
not depend on it: a failed or skipped `build` job does not block `adopt`.

**The refusal block.** Every refusal prints both tag states, the release state,
exactly one `next action:` line and its `authority:` line. A digest conflict
prints:

```text
Publication refused (digest_conflict): the two tags carry different digests (agent-artifacts-<sha>=sha256:<64 hex A>, protected-agent-<sha>=sha256:<64 hex B>); they are one publication identity and neither is chosen or overwritten
  agent-artifacts-<sha>: sha256:<64 hex A>
  protected-agent-<sha>: sha256:<64 hex B>
  release: absent
  next action: aws ecr batch-delete-image --region ap-east-1 --repository-name anywear-agent --image-ids imageTag=agent-artifacts-<sha> imageTag=protected-agent-<sha>, then dispatch agent-beta.yml on main again
  authority: AWS credentials holding ecr:BatchDeleteImage on anywear-agent, which beta-agent-artifact-role does not hold — an operator's own session, with aws sts get-caller-identity recorded on the issue
```

The other `next action:` and `authority:` lines are exactly:

| Refusal code | `next action:` | `authority:` |
| --- | --- | --- |
| `sealed_release` | `deploy this artifact with the AnyWear-Infra deploy-agent operation` | `an operator authorized for that operation` |
| `unsealed_release` | `gh release delete agent-artifacts-<sha> --yes --cleanup-tag, then dispatch agent-beta.yml on main again` | `repository write access (contents: write)` |
| `provenance_failure` | `aws ecr batch-delete-image --region ap-east-1 --repository-name anywear-agent --image-ids imageTag=agent-artifacts-<sha> imageTag=protected-agent-<sha>, then dispatch agent-beta.yml on main again` | `AWS credentials holding ecr:BatchDeleteImage on anywear-agent, which beta-agent-artifact-role does not hold — an operator's own session, with aws sts get-caller-identity recorded on the issue` |
| `build_failed` | `dispatch agent-beta.yml on main again once the credential-free build succeeds` | `workflow_dispatch on main with ENABLE_BETA_MUTATION=true` |
| `state_changed` | `dispatch agent-beta.yml on main again so the chain adopts the image at the tag` | `workflow_dispatch on main with ENABLE_BETA_MUTATION=true` |

A draft or a published-but-not-immutable release is cleared with
`gh release delete agent-artifacts-<sha> --yes --cleanup-tag` before the
re-dispatch; deleting a published release forfeits its tag name, and the refusal
says so when the release is published but not immutable.

**The adopt proof.** `Adopt the pushed image identity` pulls the recorded digest,
never a tag, asserts `RepoDigests` contains that digest, asserts the
`org.opencontainers.image.revision` and `org.opencontainers.image.source`
labels, compares the `/app/sealed/service-contract.json` baked into the image
with the preflight derivation, and requires `/app/drizzle` to be byte-identical
to the checkout. It then writes `agent-image-build.json` through `build-identity`
from the pulled image's measured `local_image_id` and `content_sha256`. The
sealed release and `record` that follow are what turn the adoption into a
publication `deploy-agent` can select.

**The missing-tag repair.** When exactly one tag exists, `aws ecr batch-get-image`
reads the surviving manifest and `aws ecr put-image` writes only the missing tag
with that exact manifest and media type. The tag that exists is never touched,
and both tags are read back as the one digest before the seal.

**The two states only an operator can clear.** `digest_conflict` and
`provenance_failure` need `ecr:BatchDeleteImage`, which
`beta-agent-artifact-role` does not hold, so the chain cannot leave them. The
operator deletes both tags from their own AWS session and records
`aws sts get-caller-identity` on the AnyWear issue:

```sh
aws ecr batch-delete-image --region ap-east-1 --repository-name anywear-agent \
  --image-ids imageTag=agent-artifacts-<sha> imageTag=protected-agent-<sha>
```

Then dispatch `agent-beta.yml` on `main` again as above; the chain then finds
neither tag and pushes both from a green credential-free build.

**The authority.** The ECR mutation runs either as the operator's own AWS
session, with that authorization recorded on the issue, or as the workflow's
`beta-agent-artifact-role` for its granted reads and writes — `DescribeImages`,
`BatchGetImage`, `PutImage`, the layer actions and `GetAuthorizationToken`. It
never runs as a workstation credential minted by this repository, and the chain
never calls `batch-delete-image`: that command exists only in the two operator
refusals and in the operator's own session.

### Steady state, the settle window and the worker's contract

The ECS identity proof waits inside a stated window instead of deciding from one
read, and the number is a calibrated tolerance, not an SLA.

`deploy-runtime` polls `ecs:DescribeServices` for `beta-anywear-api` and
`beta-anywear-worker` every 15 seconds
(`DEPLOYMENT_SETTLE_POLL_SECONDS`) and passes the steady-state check as soon as
both services are settled. The window is **600 seconds**
(`DEPLOYMENT_SETTLE_SECONDS`), measured from the unsettled deployment's own
`createdAt`, and one proof takes at most **41 reads** — the read at
`createdAt + 600 s` is inclusive. Both constants live in
`scripts/lib/ecs-rollout.mjs`, the one module the proof, the bake and the
read-only `state` entry all classify through.

**Why 600 and not 300.** Two consecutive healthy worker rollouts were refused 23
and 24 seconds before ECS wrote `COMPLETED` (Infra runs 43606836697 and
43616072349), and they had settled 250.1 s and 246.9 s after their deployment was
created; the one older reference point, the 2026-11-10 stack create, settled at
about 174 s. A 300-second window would have passed both by roughly 50 s — 17 % of
the budget — and the variable part of the settle is the first ~100 s (image pull,
cold placement, task start), where one slow pull spends that margin and reproduces
the defect. 600 s is about 2.4× the worst measured settle. The wider window costs
only this: a rollout that neither fails nor completes refuses about five minutes
later. A `FAILED` rollout is refused at any age, and the whole path stays inside
the `deploy` job's 120-minute timeout.

**The verdict has two halves, and the two readers judge different ones.** One
`rolloutVerdict` reports `deployment` (exactly one listed deployment, that
deployment `PRIMARY` and `COMPLETED`) and `count` (`runningCount` against
`desiredCount`), and a composite verdict of `settled`, `settling`, `stalled`,
`failed`, `foreign` or `unusable`.

- The proof polls until the composite is `settled`, so it waits for **both**
  halves. That is what absorbs the rolling replacement overlap, where ECS runs the
  old and the new task together and `runningCount` is above `desiredCount` while
  the deployment shape is unsettled. It refuses `failed` or `unusable` at any age,
  tolerates `settling` until `createdAt + 600 s`, and refuses `stalled` after it.
- The bake judges only the **deployment half**, per sample, against the deployment
  ids the proof settled on: a sample that does not list exactly one `COMPLETED`
  deployment, or whose `PRIMARY` id is not one of those ids, is `breaching` and
  names both ids. It does **not** judge the count half through the verdict: that
  half keeps the signal's existing `max_gap_seconds = 120` continuous rule, so a
  single count dip under 120 seconds still passes.

**The worker's steady state is one `COMPLETED` `PRIMARY` deployment at
`runningCount == desiredCount`.** No container health check was added to the
worker, and that is a recorded decision rather than an omission. The worker
container definition carries no health check and its service has no target group,
so `describe-tasks` reports the worker's `healthStatus` as `UNKNOWN`; the API's
health check and target group probe `/readyz` and are unchanged. A worker
health check would prove process presence only, which `runningCount` already
states, and an `AWS::ECS::TaskDefinition` health check is a CloudFormation
replacement — refused under an unchanged release and otherwise forcing a full
identity re-record. The cost of the decision is that a crash loop and a slow start
are indistinguishable *inside* the window; the window ends in a refusal that
names the stopped tasks' `stoppedReason` and exit codes, the settled predicate
checks `runningCount == desiredCount`, and the bake's
`"Durable task outbox metrics"` floor judges worker behaviour afterwards.

**A refusal is evidence.** One refused proof writes exactly one
`beta-anywear-ecs-steady-state-unmet` line before it throws, and the thrown
sentence repeats the decidable part — the condition, the service and every
deployment id with its `rolloutState`. The line carries `read_at`,
`window_seconds`, `poll_count`, the failing `service`, the `condition`, the
`rollout_age_seconds`, every deployment of that service (`id`, `status`,
`rollout_state`, `rollout_state_reason`, `created_at`, `updated_at`,
`running_count`, `desired_count`, `pending_count`, `failed_tasks`), the last
service `events`, the failing service's `tasks` (`last_status`, `health_status`,
`desired_status`, `stopped_reason`, `stopped_at` and each container's `exit_code`
and `reason`), and up to ten `read_sequence` rows naming what each read saw. Its
bounds are part of the design: at most 10 events, at most 10 `RUNNING` plus 10
`STOPPED` tasks, at most 41 reads, and 8 KiB serialized. The `condition` is one of
`deployment-in-progress`, `rollout-stalled`, `rollout-failed`,
`deployment-shape`, `running-not-desired`, `service-not-active`, `no-deployment`
or `deployment-age-unknown`.

**Reading the same facts without mutating.** `runtime.yml` `state` prints the
stacks, the Runtime existence, the admission count/hash and now an `ecs` block:
the cluster, and per service its `verdict`, `condition`, `PRIMARY` deployment id,
`running_count`, `desired_count`, `rollout_age_seconds` and deployments, plus the
same bounded task evidence when the service is not settled. It never waits and
never fails on a merely-settling service, and the `Beta state:` summary line states
each service's verdict and counts. A stopped Beta (no Runtime stack) prints no
`ecs` block and reads no ECS.

**A deploy that needed a retry still owes its `full` gate.** `e2e-gate` runs
only after a successful `deploy`, so a `deploy-runtime` run that changed
`AnyWearRuntimeStack-beta` and then failed dispatched no gate run: the
Service commit still owes a `full`. The failed run's summary states that in one
line, with both remedies:

- **Re-run all jobs of the failed run.** This keeps `delivery_trigger=deploy`, so
  the gate job dispatches `full · deploy-gate · service=<commit> agent=<agent commit>`.
  Re-run **all** jobs, not
  only the failed jobs: `e2e-gate` is `skipped` in the failed attempt, so a
  failed-jobs-only re-run never runs it and records no gate verdict. The retry needs no
  change-set rename: the CDK deploy step deletes a previous attempt's same-named
  change set before creating its own, and because the release is already live the
  converged change set executes nothing.
- **Dispatch `AnyWear-E2E` `beta-e2e.yml`** with `operation=full`,
  `trigger=release-gate`, `expected_service_commit=<commit>`,
  `worker_slot_offset=0` and `dispatched_by` left empty — the run name then states
  `@<actor>`, the identity GitHub recorded when it created the run. This is the
  fallback when a re-run is unavailable. When an `AnyWear-Infra` writer holds the
  tuple, `AnyWear-Infra`'s `schedule.yml` with `operation=full` and the expected
  Service commit dispatches the gate as its own child instead.

A new manual `deploy-runtime` dispatch is **not** a remedy: it carries
`delivery_trigger=manual`, and `scripts/e2e-dispatch.mjs` maps `manual`
to `smoke`, which produces no `full` gate verdict.

**The four controls and why they stay**

| Control | Where it lives | Reason |
| --- | --- | --- |
| Deployment authorization and credential boundaries | `scripts/lib/authorization-preflight.mjs`, `scripts/lib/operation-boundaries.mjs`, `scripts/lib/operation-stacks.mjs`, `scripts/lib/one-writer.mjs` | A dispatch must not touch a stack, role, one-shot family or AWS action its operation was not reviewed for, and the job that may read the private Service release must never be the job that may change the account. |
| Schema boundary gate | `scripts/lib/schema-gate.mjs`, `scripts/lib/schema-asset.mjs` | A deployment must not replace a runtime whose database the release image cannot read; the refusal names the release's expectation and the database's state before CloudFormation changes anything. |
| 300-second six-signal bake | `scripts/lib/bake-gate.mjs`, the failure record in `scripts/lib/bake-failure.mjs`; thresholds, alarm and signal names from `lib/contracts.mjs`, the shared ECS verdict from `scripts/lib/ecs-rollout.mjs` | A green CloudFormation update is not evidence of a working runtime; a bake breach must leave the deployment unqualified and the run failed. Since #316 its `ecs_running_not_desired` signal judges the deployment half on every sample — one `COMPLETED` deployment whose `PRIMARY` id is one the deploy proof settled — while the running-count half stays on its own 120-second continuous tolerance. Since #336 a failed bake prints one labelled line per failed signal — `signal`, `state`, the judged `value`, the `threshold` and the queue, metric or log `target`, plus `reason` for an `insufficient` signal — then one count summary line; `reads` and the deployed alarm states stay on the gate block and in CloudWatch, and the whole record is capped at 2048 bytes. |
| Pre-credential byte and identity check | `scripts/lib/release-inputs.mjs` + `scripts/prove-release-bytes.mjs` | The bytes about to be deployed must be the bytes the reviewed release published, and that must be true before an AWS credential exists. |

**The deployed age alarms' calibration (issue #220)**

The bake and the deployed CloudWatch alarms state age limits, and since issue #220
they state the same limit from the same place. Both thresholds and the outbox
sentinel are computed from `DEPLOYMENT_GATE_THRESHOLDS` in
`lib/contracts.mjs`, the table the 300-second bake reads, so a later gate
recalibration reaches the deployed alarms on the next Runtime deploy.
No threshold has a stage branch: Beta and Production synthesize the same values.

| Deployed alarm | Threshold | Period × evaluationPeriods | Effective detection | Paired gate threshold | Relation |
| --- | --- | --- | --- | --- | --- |
| `<stage>-anywear-vto-oldest-message` | 150 s (was 300 s) | 300 s × 2 | two consecutive five-minute SQS periods above 150 s: about 10 minutes plus SQS publication lag | `sqs_oldest_message_age.max_seconds = 150` | threshold equal; detection deliberately later |
| `<stage>-anywear-auto-tagging-oldest-message` | 150 s (was 300 s) | 300 s × 2 | same | same | threshold equal; detection deliberately later |
| `<stage>-anywear-image-derivatives-oldest-message` | 150 s | 300 s × 2 | same | `sqs_oldest_message_age.max_seconds = 150` | threshold shared; worker alarm only — no bake signal names this queue |
| `<stage>-anywear-outbox-oldest-age` | 150000 ms (was 300000 ms) | 60 s × 2 | about 1–2 minutes; immediately (subject to the two-period rule) when a non-empty backlog is reported without an age | `outbox_oldest_age.max_age_milliseconds = 150000` | threshold equal; detection inside the bake window |

**The 150001 ms sentinel.** The outbox alarm reads `AnyWear/Worker`
`OutboxOldestAgeMs`, and two metric filters on `/anywear/beta/worker` publish it. The
first extracts `$.outboxOldestAgeMs` and has no default: issue #220 removed its
`defaultValue: 0`, because AWS publishes a metric filter's default whenever the
pattern does not match, not only when a matched line's field is missing, so the 0
made a non-empty backlog with no age look healthy. The second filter matches
`msg = "Durable task outbox metrics" && outboxBacklog > 0 && (outboxOldestAgeMs IS
NULL || NOT EXISTS)` and publishes the static value `150001`. A metric reading
exactly `150001 ms` therefore means **the worker reported a non-empty backlog with
no age** — read that same metrics line's `outboxBacklog`; it is the first value above
`GreaterThanThreshold` 150000 and is computed as threshold + 1, so it cannot drift
from the alarm. Only a pattern match can emit it, so a healthy line, an idle worker
and an empty backlog with a null age publish nothing and stay OK under
`TreatMissingData: notBreaching`.

**Why SQS detection is deliberately later than the bake.** Amazon SQS publishes
`ApproximateAgeOfOldestMessage` every five minutes. A shorter alarm period would
evaluate mostly empty windows, and `TreatMissingData: notBreaching` would punch
holes in detection; `evaluationPeriods: 2` is the pre-existing anti-flap
calibration, and dropping it to 1 would page on a single five-minute statistic. The
bake is the **deployment-window** control: it refuses a stalled queue within one
300-second window. These four alarms are the **continuing surface** an operator
watches between deployments, and their roughly ten-minute SQS latency is that
surface's recorded property, not a defect. The image-derivatives pair (issue #7) is
a **worker alarm**: the bake's `sqs_oldest_message_age` and `sqs_dlq_depth` signals
name only the VTO and auto-tagging queues, so a derivative backlog or its
`<stage>-anywear-image-derivatives-dlq-not-empty` page never fails an unrelated deploy.
Its threshold comes from the same gate table, so a later recalibration reaches it on
the next Runtime deploy.

**The object-deletion ledger's standing state and its two alarms (issue #321)**

`DELETE /vto/generations/{id}` commits one `object_deletion_manifests` row with the
object keys the delete owes, then drains it once; a 60-second worker reaper retries
the row until its attempt budget is spent. When the budget is spent the row becomes
`abandoned`, which the reaper never claims again. The reaper reports that state on
every tick instead of only on the tick that abandoned the row, and the worker log
group carries the monitored signal an operator reads.

The worker reaper emits exactly one `info` line per tick with the message
`Object deletion manifest standing state`, before it sweeps, whether or not it
claims anything and whether or not the sweep throws:

| Field | Meaning |
| --- | --- |
| `objectDeletionAbandoned` | How many manifests are `abandoned` right now. Always an integer, `0` when none are — the line never omits it. |
| `objectDeletionAbandonedOldestAgeMs` | Age of the oldest abandoned row in milliseconds, `null` (never `0`) when nothing is abandoned. |
| `objectDeletionOpenBacklog` | Manifests still `open` with work owed. |
| `objectDeletionDueBacklog` | `open` manifests already due for a retry. |
| `objectDeletionOldestAbandonedManifestId` | The oldest abandoned row's manifest id, `null` when none. This is the `object_deletion_manifest_id` input for the re-arm below. |
| `objectDeletionOldestAbandonedLeaseGeneration` | That row's `lease_generation`, `null` when none. This is the `object_deletion_expected_generation` input. |

Two alarms on `/anywear/beta/worker` read that line, both wired to the same
operations topic as the worker's other alarms, and both use the stage-free
`WORKER_ALARM_THRESHOLDS` from `lib/contracts.mjs`:

| Deployed alarm | Metric | Threshold | Period × evaluationPeriods | Missing data | What a page means |
| --- | --- | --- | --- | --- | --- |
| `<stage>-anywear-object-deletion-abandoned` | `ObjectDeletionAbandonedCount` (`Maximum`) | greater than `0` | 60 s × 2 | `notBreaching` | A row has reached `abandoned`: its keys could not be proven absent and nothing will retry it. Re-arm it or accept the archive at 90 days. |
| `<stage>-anywear-object-deletion-reaper-tick` | `ObjectDeletionReaperTick` (`Sum`) | less than `1` | 300 s × 2 | `breaching` | The worker reaper stopped publishing its per-tick line. A stopped Beta (no Runtime stack) legitimately stops the worker, so a page while Beta is stopped is expected; start Beta and the reaper resumes, clearing the alarm. While Beta runs, it means the worker is down or the reaper is wedged. |

The count filter extracts `$.objectDeletionAbandoned` and sets **no**
`defaultValue`: as issue #220 recorded for the outbox, AWS publishes a filter
default whenever the pattern does not match, so a zero default would make a quiet
system look healthy. The tick filter publishes the static value `1` on every
matched line; a per-tick signal cannot report its own absence, so the second
alarm's `treatMissingData: breaching` is the fail-closed half. There are exactly
**two** filters and two alarms: the ADR deleted the null-count sentinel (the line
always carries an integer count, so a null-keyed filter could never distinguish
"nothing abandoned" from "no signal") and requires no age metric, so the oldest
age is a field of the line rather than a third metric.

The two alarms are **worker alarms, not deployment-bake signals**: they are absent
from `DEPLOYMENT_GATE_SIGNAL_NAMES` and the 300-second bake never reads them,
because a failure measured in hours must not fail every unrelated deploy.

**Re-arming one abandoned manifest**

`mutate.yml` operation `rearm-object-deletion` is the supported repair; there is no
route, SQL, or hand-run `aws s3api` procedure. It runs one fenced drain pass on the
existing `beta-anywear-lifecycle-task` role from the release image the Runtime stack
already reports, so Beta must be running (the Runtime stack present and terminal)
and the stage switch `ENABLE_BETA_MUTATION` must be true.

| Input | Value |
| --- | --- |
| `object_deletion_manifest_id` | `objectDeletionOldestAbandonedManifestId` from the latest standing-state line; a UUID. |
| `object_deletion_expected_generation` | `objectDeletionOldestAbandonedLeaseGeneration` from the same line; a positive integer. |

Both inputs are refused on every other operation. The operation takes **no**
`service_artifact_tag`/`service_commit` — only `deploy-platform`, `deploy-runtime`,
`restore-release` and `migrate` do — and a dispatch that supplies one is refused in
the credential-free preflight. The workflow composes the single argument
`{"manifest_id":"<uuid>","expected_generation":<int>}` and registers exactly
`node dist/ops/object-deletion-rearm.js <json>`; any other command, argument order
or second payload is refused before the task is defined.

The repair is fenced on the row's `lease_generation`, so the operator's read is the
intent: a row re-armed by someone else answers `stale_generation`/`already_rearmed`
and is never repaired twice. `last_rearmed_by` on the row is
`<GITHUB_ACTOR>/<GITHUB_RUN_ID>`, so the repair is attributable to the person and
the audited Actions run. The Service command's exit code is the verdict:

| Exit | Result | Meaning |
| --- | --- | --- |
| `0` | `rearmed` | The fence matched; the row is `open` on a fresh budget and this run's one pass retained keys. |
| `0` | `absent_discarded` | The fence matched and the pass proved every key absent; the row is retired `drained`. |
| `2` | — | Malformed argument: nothing was read or written. |
| `3` | `already_rearmed` | The row exists, is not abandoned, and has been re-armed before. No second repair. |
| `4` | `stale_generation` | The row is abandoned but its `lease_generation` is not the one the operator read. |
| `5` | `not_abandoned` | The row exists, is not abandoned, and has never been re-armed. |
| `6` | `not_found` | No row with that id. |
| `1` | — | Unexpected failure. |

A non-zero exit fails the run: a refused repair never reads as success. The JSON
result line is in the one-shot task's log stream
(`/anywear/beta/one-shot` → `beta-anywear-lifecycle/OneShot/<task id>`); the step
log prints the dispatch identity and the task ARN. A re-arm can legitimately report
`rearmed` with `drain_status: 'skipped'`: the 60-second reaper claimed the row
between the fence and this run's own pass, so the repair proceeds under the reaper.
That is not a failure, and the next standing-state line shows the row `open` with a
fresh budget. Running the operation again after a successful re-arm is refused with
one of the codes above and writes nothing.

**Retention of the abandoned row, and the archive**

An abandoned row is kept for **90 days** from `abandoned_at`; it is the only re-arm
target, so expiry is the point at which the record and its objects leave the
ledger. The worker writes the whole row to
`object-deletion-archive/<yyyy>/<mm>/<manifest_id>.json` in the bucket the row
recorded — or, when that bucket is unreachable, in the stage's
`AnyWearWardrobeBucket` under the same prefix — head-reads the object, logs
`Object deletion manifest archived and discarded` with the archive key, and only
then deletes the row under its id/status/generation fence. The wardrobe bucket's
`object-deletion-archive/` prefix therefore expires at **365 days** (Platform stack
lifecycle rule `ExpireObjectDeletionArchive`), so the keys stay readable for a year
after the row is gone. The archive log line names which bucket received the object,
and the keys are also in `/anywear/beta/worker` for the log group's own retention.

A re-arm's one drain pass reaches only the stage's `AnyWearWardrobeBucket`, and its
`HeadBucket` probe **succeeds** for that bucket: the lifecycle task role's
`s3:ListBucket` statement is unconditional on the bucket ARN, because `HeadBucket`
requires `s3:ListBucket` and carries no `s3:prefix` (a conditioned grant would deny
the probe). The object statement is scoped to `outfit-generations/*`, and IAM names
no other bucket, so the operation cannot act on a manifest recorded elsewhere: such
a manifest fails the probe with `AccessDenied`, is recorded
`recorded_bucket_unreachable` and is retained (and later archived to the wardrobe
bucket). That fail-closed behaviour is intended — an unreachable recorded bucket is
never evidence of absence — not a grant that needs widening. A denial therefore
means a foreign recorded bucket or a credential/authorization problem, never the
stage wardrobe bucket's own policy. Such a foreign-bucket row cannot be repaired by
this operation: its re-arm runs, the fresh pass fails the probe again, and it walks
its new budget back to `abandoned` before leaving the ledger at its 90-day archive.

**The one artifact a mutating run publishes**

`service-release-bytes-<run_id>-<run_attempt>`. Its only content is
`.service-artifacts/selected/` — the Service-published release bytes this operation
consumes (`pre-sign-up.zip`, `post-confirmation.zip`, `runtime-policy.json` for a
stage-base deploy; only `service-schema.json` for `deploy-runtime`). It is retained
**one day**, its upload fails with `if-no-files-found: error`, and it has exactly
one reader: the deploy job's `prove-release-bytes.mjs` step. It is a deploy input,
not evidence: no AnyWear-authored JSON, no schema, no producer identity, no
verdict, no operation name and no `.sha256`. The published digest set does not
travel as a file at all — it is the `verify` job's `release_assets` output (a
one-line `asset -> sha256:<hex>` map), and the deploy job fails closed when it is
absent, empty or a different asset set. The run's audit trail is the run, the
Environment deployment, CloudFormation, the Release and ECR identities and the
live endpoints.

**When an operation fails or is partial**

No step uses `continue-on-error`. A refusal before any mutation leaves a red run
and an untouched stack: the failing step's message names the boundary — the
operation is forbidden for this workflow; the release tag does not resolve to the
dispatched commit; the schema boundary expected version X and observed Y; the bake
printed one labelled line per failed signal and then the count summary (see the
`300-second six-signal bake` control row).

A failed bake's record is that shape in the step log: one line per signal whose
state is not `not-breaching`, in `DEPLOYMENT_GATE_SIGNAL_NAMES` order,

```text
<signal> state=<state> value=<k=v[,k=v]|null> threshold=<k=v[,k=v]> target=<queue, metric or log>[ reason=<text>]
```

followed by `The 300-second bake failed (<n> of 6 signals): <names>`. The judged
`value` sits beside the `threshold` it missed, and `target` names the deployed
queue or queues, the ALB dimension, the ECS cluster and the failing service, or the
log group and filter pattern — so a breach is readable without opening CloudWatch.
`value=null` means the gate judged no number; `reason` then carries the read error
or the count shortfall that made the signal `insufficient`, while a signal that
judged a number keeps it. `reads` and the deployed alarm states are not printed:
they stay on the gate block and in CloudWatch. The whole record is capped at 2048
bytes (the incident's single breach measured 244 bytes, six signals 1.2–1.4 KB),
and no signal, judged value or threshold is dropped to fit it.

A mutation that landed and then failed a later gate still ends with a non-success
run, and the failing step appends one line to `$GITHUB_STEP_SUMMARY`:

```text
Infra operation <operation> already changed <stack> and did not complete: the run is failed and the change is unqualified. Follow the Beta runbook's decision procedure.
```

`runtime-operation.mjs` prints the same sentence to stderr. That line plus the
stack's own events is the whole "changed but unqualified" signal; nothing reports
the operation complete, and no record says otherwise.

The decision the operator owes, in order:

1. Read the failing step's message and the step summary line.
2. Read the scoped stack's status and last update time. A stack still in a
   non-terminal state is an in-flight mutation: do not start a second writer.
3. If the change landed and the gate refused, decide between a reviewed forward
   fix (re-dispatch the same operation with a corrected release) and a rollback
   through the same operation surface. Rollback never runs down migrations; a
   database migrated by a newer image needs a reviewed forward fix.
4. Re-dispatch as a new run/attempt. A retry is a new run with its own conclusions;
   it never retroactively makes the earlier run complete.
5. A failed run leaves no accepted record to chase: there is no missing-record
   repair step and no `partial` verdict to reconcile.

**Interrupted or orphaned tasks.** A still-running verification/helper task remains
registered for explicit recovery. Inspect it and its owner before cleanup; expiry or
task-runner failure is not task cessation. Evidence for that inspection is the ECS
task/definition and CloudWatch logs, not a record.

**Historical exception.** AnyWear-E2E's
[`scripts/beta-cleanup-diagnostic.mjs`](https://github.com/anywear-ai/AnyWear-E2E/blob/main/scripts/beta-cleanup-diagnostic.mjs)
replays one pinned historical run's artifacts (Infra run `38899879395`, artifacts
`infra-deployment-38899879395-1` and `infra-operation-38899879395-1`). It reads no
new run, it is frozen, and it is the single labelled exception to this retirement.
Its pinned artifacts expire 2027-01-14, after which that diagnostic refuses at its
artifact-metadata check.

## Admission-mode migration and rollout (historical, pre-#158 step C)

**Issue #213 removed the admission mode entirely** — the parameter, the
`open-admission`/`close-admission` operations, the lifecycle `suspend`/`resume`
actions and the `migrate` fence below no longer exist. The steps below are the
recorded pre-C procedure. The `selection` inputs and the
`deploy-workload` operation they dispatch were deleted in #158 step C and cannot be
run from this revision; the Workload slice was then deployed only by
AnyWear-Service's release chain, and Runtime is now deployed by Infra's
`deploy-runtime`. The sequence is retained as evidence, not as operating
instructions.

The rename from the two boolean parameters to one mode record is expand → prove →
contract, and it spans three releases because the writable surface moves with the
Service image:

0. **With the previous Infra revision**, dispatch its admission-status operation
   (named `tester-status` there) and require the effective decision closed; record
   the observed mode and tester list. That recorded tuple is the pre-state
   the later equality proof compares against. Dispatch it with the deployed tuple's
   selection, `selections/beta-cleanup-150-148-5d16543.json` (Service `5d16543`,
   release `415612529`, schema 19).
1. **Platform deploy**: create `/anywear/beta/admission_mode` at
   `{"mode":"closed"}`, deploy the new Lambda readers and their exact
   `ssm:GetParameter`/`ssm:GetParameters` grant, and — when the additive and
   removal halves are dispatched from separate reviewed revisions — keep the two
   old parameters and their grants in place. The Platform stack owns the
   parameters, the grants and the two trigger readers; no admission operation can
   create them, and the old Workload image can only write the old parameters.
   Dispatch it with the same deployed-image selection;
   `deploy-platform` must retain the observed running image.
2. **`migrate`**: the forward-migration fence is satisfied by the
   CloudFormation-created `closed` value and by step 0's recorded tuple. The fence
   refuses open admission and every value that cannot *prove* closure, including a
   single throttled read. The Service migration `0021` adds the mode column with
   default `closed` and *then* added a check constraint requiring `testers` to carry
   a bound and `closed` to carry none — the constraint this batch's Service
   migration drops again — so migrating a database that still held a live window
   failed the constraint **before** the rename committed, leaving the old
   schema intact. That is why the documented `close-admission` predecessor is not
   a formality: it is what makes the migration apply, and a failed attempt is a
   fail-closed refusal rather than a half-migrated schema.

   **This dispatch is mandatory, not a formality.** Beta is deployed at Service
   `5d16543` with applied schema **19**, and the new image requires **20**.
   `deploy-workload` refuses an image the applied schema cannot support, so
   skipping this step does not partially roll Beta: it produces an `incompatible
   applied schema` refusal at step 3. The migration is a separate dispatch an
   operator must run, and step 3 is possible only after it applies.

   **Dispatch this step with a canonical selection for the schema-20 Service
   release**, not the deployed tuple's selection. The operation overwrites the
   observed revision's digest and commit with the selector's before it registers
   the one-shot, so this step legitimately runs the *new* image's migration while
   the old image is still deployed, and the step log attributes the migrate
   one-shot (task ARN, `service_sha`, `image_digest`) to the new image.
   Report that identity, not the still-deployed old one.

   **A failed conclusion is not the evidence.** Issue
   [#157](https://github.com/git-malu/AnyWear/issues/157) records that `migrate`
   applies its mutation and then fails its own post-condition *because the workload
   has not been deployed yet*, so a migration that applied cleanly is recorded as a
   failed run. Read the migrate one-shot's own log stream, not the run conclusion:
   `AnyWear-Service/src/migrate.ts` ends with
   `logger.info({ schemaVersion: CURRENT_SCHEMA_VERSION }, 'Database migrations completed')`,
   so a completed migration emits one JSON line with
   `"msg":"Database migrations completed"` and `schemaVersion` — **20** for this
   change, which also proves which revision ran it.
   - **Applied but reported failed:** that log line is present with
     `schemaVersion: 20`, and the applied journal contains `0021`–`0023`. Treat the
     migration as applied and continue to step 3; do not re-run it to "fix" the
     failed conclusion.
   - **Did not apply:** no such log line; the run failed before migration
     completion. Do not proceed to the workload deploy.
   This reading is a **dependency on #157** and must be removed when that issue
   lands, so the workaround does not become folklore.
3. **`deploy-workload`**: roll out the new API/worker image, which reads and writes
   the mode record and queries the renamed admission table. Dispatch it with the
   same schema-20 selection; `deploy-workload` refuses an image the applied schema
   cannot support.
4. **`admission-status`**: read the new surface back and compare it with step 0's
   tuple. Both must be closed, and the record's `effective_matches` must be true;
   that comparison — not a diff of history — is the old/new equality proof.
   Dispatch it with the same schema-20 selection, which now matches the deployed
   image.
5. **Platform deploy**: delete the two old parameters **and** their IAM grants in
   the **same** deploy, never split. `PutParameter` with overwrite can recreate a
   deleted parameter, so resources without their grants are not a cut-off; the
   grant removal is what makes a still-deployed old revision incapable of
   resurrecting either name. The proof that deletion stuck is both old names
   returning `ParameterNotFound` **and** the deployed lifecycle role policy no
   longer listing them. From that point every image below the new revision is
   incapable of admission: it reads deleted parameters and queries a renamed
   table. Dispatch it with the same schema-20 selection; the removal deploy
   retains the deployed new image.

**Step 3 needs a selection this revision does not contain.** Beta is deployed at
Service `5d16543` (release `415612529`, schema 19), and every committed
`selections/*.json` in this revision tops out at that revision: none of them
selects the schema-20 Service release the new image belongs to. Steps 0 and 1 use
`selections/beta-cleanup-150-148-5d16543.json`; steps 2–5 need the canonical
selection for the schema-20 release, which must be added to `selections/` (with its
raw hash) before step 2 is dispatched. An operator who dispatches step 3 with a
schema-19 selection gets the `incompatible applied schema` refusal from the
pre-deploy compatibility check, not a partial rollout.

This revision's Platform source declares only the mode record, so a Platform deploy
from it performs steps 1 and 5 in one CloudFormation update. Accept that collapse,
and know exactly what it forbids and what it costs.

**The collision to forbid** is deleting the parameters while the *old Lambda
readers* are still deployed — that would leave registrations reading a missing
record — and splitting step 5's resource deletion from its grant deletion.
Deleting the old parameters before the new *workload* image runs is what this
revision does, and it is safe only because steps 0 and 2 already guarantee closure:
step 0 recorded the environment closed, the new record was created
`{"mode":"closed"}`, and the then-current migration constraint refused a live
window. Nothing is left open by the collapse.

**The cost is a maintenance window.** Between that Platform deploy and
`deploy-workload`, no admission operation can run: they require the selected
revision to equal the deployed image, which is still the old one. Admission is
nevertheless closed throughout, for the reasons above, so nothing is left open —
but the environment cannot be re-closed or observed through a reviewed operation
until the rollout lands. Dispatch the Platform deploy, `migrate` and `deploy-workload`
back to back, and treat the gap as a maintenance window rather than a normal
operating state.

**The alternative, and its cost.** If that window is unacceptable, cut the additive
half as an intermediate reviewed Infra revision that declares
`/anywear/beta/admission_mode` **and keeps** the two old parameters and both grant
sets, with the removal arriving in a later Platform deploy. That gives the old
readers a working record across the gap at the price of an extra revision to
maintain and an extra Platform deploy to authorise, which is why this issue
documents the collapse instead of building it.

**The `migrate` → `deploy-workload` gap is an error state, not a closed one.** The
old image queries the renamed table and fails with a missing-relation error, so no
task is admitted but nothing reports "closed", and a sign-up can pass the
SSM-backed Cognito edge and then dead-end at provisioning. Step 0 is what keeps
that gap fail-closed: it guarantees the old mirror read closed before the change,
and the new mode record was born closed. An open requested inside the gap fails
closed — `open-admission` refuses because the database status does not prove an
effective closed decision — and recovery is roll-forward, because `deploy-workload`
already refuses an image the
applied schema cannot support, so the pair cannot be reversed by accident.

**The standalone `migrate` fence (historical; removed by #213).** The fence then
read `/anywear/beta/admission_mode` and answered `closed`, `open` or `unproven`;
only `closed` was accepted. #213 deleted the parameter and the fence together, so
the current `migrate` operation reads no admission state and cannot refuse on one.
