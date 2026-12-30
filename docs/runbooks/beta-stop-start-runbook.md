# Beta Stop and Start

Stop deletes the disposable stacks; start recreates them in reverse order: Egress, then Runtime, then the AnyWear-Agent stack. Everything runs through
`AnyWear-Infra`'s `mutate.yml` — no console clicks, no local CDK. Starting Beta needs the
owner's explicit go-ahead; stopping does not.

This procedure is the **extended-idle** case, not Beta's normal state. Beta normally runs with `AnyWearEgressStack-beta` and `AnyWearRuntimeStack-beta` in place, plus `AnyWearAgentRuntimeStack-beta` for the AnyWear-Agent slice; stop is for a long idle period, and finishing start restores all three stacks, in order (egress, then runtime, then agent). Ending the start after step 2 leaves `AnyWearAgentRuntimeStack-beta` absent: `/chat/health` answers 503 and the `full` gate fails its agent-chat suites at `The deployed agent health precondition failed`.

## Stop (~8 min)

```sh
gh workflow run mutate.yml -R anywear-ai/AnyWear-Infra --ref main \
  -f operation=stop-runtime
# wait for green, then
gh workflow run mutate.yml -R anywear-ai/AnyWear-Infra --ref main -f operation=delete-egress
```

`stop-runtime` also reads and deletes `AnyWearAgentRuntimeStack-beta` when it exists, before the
Runtime stack — its `AgentTargetGroupArn` points at a Runtime-owned target group, so the Runtime
stack has to outlive it. A non-terminal agent or Runtime stack is a refusal that deletes nothing.
`delete-egress` refuses while the agent stack exists, so the stop order is the agent stack, then
Runtime, then Egress — the two dispatches above already do that.

`delete-egress` deletes the Egress stack, and the stack's EIP is released with it: the
stopped state keeps no idle allocation, and nothing has to be carried to the next start.

## Start (order matters)

Three dispatches. The runtime dispatch recreates the stack, repoints the API `CloudFront`
distribution's origin at the load balancer it just created, and then reads `/health`. The agent
dispatch recreates `AnyWearAgentRuntimeStack-beta`; without it `/chat/health` answers 503 and the
`full` gate fails its agent-chat suites at `The deployed agent health precondition failed`.

```sh
# the artifacts to bring Beta up on. A stopped Beta keeps no stack that records them, so name
# them explicitly; the last green deploy-runtime / deploy-agent runs' logs print their identities.
SERVICE_ARTIFACT_TAG="service-artifacts-<commit>"
SERVICE_COMMIT="<commit>"
AGENT_ARTIFACT_TAG="agent-artifacts-<agent commit>"
AGENT_COMMIT="<agent commit>"
AGENT_SERVICE_COMMIT="<the Service commit the sealed agent artifact was built against>"

# 1. egress — allocates a fresh EIP, so Beta's outbound source address changes here
gh workflow run mutate.yml -R anywear-ai/AnyWear-Infra --ref main \
  -f operation=deploy-egress

# 2. runtime — creates the stack, repoints the edge, bakes for 5 minutes, ends green
gh workflow run mutate.yml -R anywear-ai/AnyWear-Infra --ref main \
  -f operation=deploy-runtime \
  -f service_artifact_tag="$SERVICE_ARTIFACT_TAG" -f service_commit="$SERVICE_COMMIT"

# 3. agent — recreates AnyWearAgentRuntimeStack-beta after the stop; needs steps 1 and 2 green
gh workflow run mutate.yml -R anywear-ai/AnyWear-Infra --ref main \
  -f operation=deploy-agent \
  -f agent_artifact_tag="$AGENT_ARTIFACT_TAG" -f agent_commit="$AGENT_COMMIT" \
  -f service_commit="$AGENT_SERVICE_COMMIT"
```

**Why the runtime dispatch repoints the edge.** Issue #166 moved the distribution into the Platform
stack with a CloudFormation stack refactor, and a same-stack `Fn::GetAtt` origin is what made
the resource unmovable, so the origin cannot be a reference to the load balancer resource. The
design makes it a parameter of the Platform stack instead: the value stays recorded on the stack
that owns the distribution, and a `deploy-runtime` run sets that parameter to the load balancer
it just created — a new load balancer gets a new DNS name — before its `/health` read and its
bake. Its step log prints the old and the new origin, and the Platform stack's `LastUpdatedTime`
moves. There is no separate `deploy-platform` step in the start.

**Cold database.** The first `deploy-runtime` after a multi-day stop waits at the schema gate for
Aurora to resume from 0 ACU. The `schema-journal` one-shot's connect budget is 300 seconds (the
Service's `SCHEMA_JOURNAL_CONNECT_TIMEOUT_SECONDS`) — well above the "30 seconds or longer" that
AWS documents for a cluster paused more than 24 hours — so an ordinary resume records
`result=compatible` and the run continues. A resume that outlasts the budget refuses as
`reader-connect-timeout` and says the database did not answer in time: dispatch the run again,
because that attempt already started the resume. Every other non-connect read failure now refuses
with its own named reason — `reader-configuration-invalid` (5), `reader-secret-unavailable` (6),
`reader-image-journal-invalid` (7), `reader-connection-failed` (8), `reader-credential-refused` (9),
`reader-privilege-insufficient` (10) and `reader-applied-journal-invalid` (11) — and the reader-rule
table in the [Beta infrastructure runbook](beta-infrastructure.md#schema-boundary-gate-and-applied-evidence)
names the one operator action each carries. A refusal that names a schema reason
(`live-version-unproven`, `below-minimum-version`, `journal-entry-differs`,
`applied-beyond-release`, `below-minimum-migration-count`) is a code or migration decision that a
retry cannot change. A Service image released before issue #252 still exits 3 on a connect timeout
and reads as `reader-failed` with the `CONNECT_TIMEOUT` line in its task log; any image released
before #257 (including that one) exits 3 for every read failure and reads as `reader-failed` with
the code printed.

### The AnyWear-Agent stack

`AnyWearAgentRuntimeStack-beta` is the AnyWear-Agent chat service slice (#415). It is a separate
sealed-artifact identity, and `deploy-agent` is the only operation that creates it: a
`deploy-runtime` never deploys or recreates it, and `stop-runtime` deletes it before the Runtime
stack when it exists (its `AgentTargetGroupArn` points at a Runtime-owned target group). That is
why the start has a third dispatch; steps 1–2 alone leave the agent stack absent.

`deploy-agent` is manual-only: leave `service_artifact_tag` empty and use the default
`delivery_trigger=manual` with no `dispatched_by`. `service_commit` is the Service provenance the
sealed agent artifact was built against (`agent-image.json`'s `service_source.service_commit`) —
not necessarily the live Service commit. The live pair is checked before any mutation: the
artifact's `service_contract.api_commit` must equal the `api` gitlink the live Service commit
pins, and its `service_contract.client_version` must not be below the live `/health` floor. The
artifact identity to pass is the one the last green `deploy-agent` run deployed — its step log
prints `AGENT_ARTIFACT_TAG`, `AGENT_COMMIT` and `SERVICE_COMMIT`. The operation requires
`AnyWearEgressStack-beta` and `AnyWearRuntimeStack-beta` terminal — the refusal names the order:
`deploy-egress`, then `deploy-runtime`, then `deploy-agent`. Its inputs and refusal reasons are in
the [Beta infrastructure runbook](beta-infrastructure.md#entry-points).

## Optional: the daily E2E reconcile

While Beta is stopped the 03:17 UTC reconcile fails (it reads `/health` first). Nothing
accumulates and nothing is charged — it is dashboard noise only. Silence it if the stop
lasts more than a day:

```sh
gh workflow disable reconcile-schedule.yml -R anywear-ai/AnyWear-E2E   # after stopping
gh workflow enable  reconcile-schedule.yml -R anywear-ai/AnyWear-E2E   # after a green reconcile
```

## Check

| | Running | Starting, or edge unrepointed | Stopped |
| --- | --- | --- | --- |
| `curl -s -o /dev/null -w '%{http_code}' https://d1pfqujqt29n11.cloudfront.net/health` | 200 | 502 while a start's `deploy-runtime` runs, or after its edge repair failed | 502 |
| `curl -s -o /dev/null -w '%{http_code}' https://d1pfqujqt29n11.cloudfront.net/chat/health` | 200 | 503 after step 2 until `deploy-agent` is green; 502 before the edge is repointed | 502 |
| `AnyWearRuntimeStack-beta` status | `CREATE_COMPLETE` or `UPDATE_COMPLETE` | `CREATE_COMPLETE` or `UPDATE_COMPLETE`, and its `ApiLoadBalancerDnsName` differs from the distribution's origin | does not exist |
| `AnyWearAgentRuntimeStack-beta` status | `CREATE_COMPLETE` or `UPDATE_COMPLETE` when the AnyWear-Agent slice is deployed; absent otherwise | absent until step 3 (`deploy-agent`) is green | does not exist |
| `aws ec2 describe-addresses --region ap-east-1` count | three | one after `deploy-egress` and before the load balancer exists | zero |

A 502 alone is not `Stopped`: read the Runtime stack's existence with it. That repair needs the
Platform stack's origin parameter installed, which one `deploy-platform` does; before that install,
a `deploy-runtime` dispatch refuses by name instead of repointing anything. Once it is
installed, a 502 with the Runtime stack existing and the parameter differing is repaired by
dispatching `deploy-runtime` again — it sets the parameter and re-reads `/health`.

**Three addresses while running, none while stopped.** Only one of the three is the Egress
stack's own. The other two are the internet-facing API load balancer's: `ElasticLoadBalancing`
allocates them when the load balancer is created, attaches one to each public subnet's load
balancer network interface, and releases them when `stop-runtime` deletes
`AnyWearRuntimeStack-beta`. They count against the account's five-address EC2-VPC quota, but
they are not orphans and never need a manual release — a green stop leaves zero addresses, and
`delete-egress` releases the one the Egress stack owns. If `describe-addresses` shows an address
after a green stop, that one is a leftover worth investigating; anything seen while Beta runs is
expected.

## Three things that bite

- The runtime dispatch repoints the distribution's origin itself; do not insert a
  `deploy-platform` between the start dispatches, and do not read a 502 during the run as a
  failure of the start.
- A start has three rungs: after `deploy-egress` and `deploy-runtime` Beta has Egress and Runtime
  only. `deploy-agent` (step 3) is what brings `AnyWearAgentRuntimeStack-beta` back — until it is
  green `/chat/health` answers 503 and the `full` gate fails at `The deployed agent health
  precondition failed`.
- Stop releases every address. `delete-egress` releases the Egress stack's own allocation and
  `stop-runtime` releases the load balancer's two, so a stopped Beta leaves nothing behind to
  bill, to clean up or to carry between runs, and the next start allocates a new outbound
  address. Beta's outbound source address therefore changes on every start: anything outside
  this repository that pins it must be updated after the start, because the address does not
  exist until then.

Stacks, gates and evidence: [Beta infrastructure runbook](https://github.com/anywear-ai/AnyWear-Infra/blob/main/docs/runbooks/beta-infrastructure.md).
Costs: [Cost model (AWS Beta & GitHub Actions)](https://github.com/anywear-ai/AnyWear-Meta/blob/main/architecture/backend/nfr-design/6-cost-optimization/cost-model.md).
