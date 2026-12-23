# GreenWitness architecture

`src/index.ts` loads configuration, initializes the SQLite schema, closes the connection, and exits. Startup does not create experiment rows, call external services, or require Docker or credentials.

| Module              | Responsibility                                                                                  |
| ------------------- | ----------------------------------------------------------------------------------------------- |
| `src/config/`       | Read and validate the local application environment without logging values.                     |
| `src/experiments/`  | Experiment record model, independent of orchestration and transport.                            |
| `src/storage/`      | Local SQLite persistence via Node's built-in driver.                                            |
| `src/agents/`       | Tirion Investigator and Engineer, candidate patch validation, and deterministic Verifier.       |
| `src/runner/`       | Repository investigation, Docker replay, and the checkpointed Phase 7 and Night Crew workflows. |
| `src/night/`        | Night runner preflight, planner, worker supervision, job execution, and artifact export.        |
| `src/integrations/` | Placeholder for adapters.                                                                       |
| `src/reports/`      | Placeholder; evidence is exported by the runners.                                               |
| `tests/`            | Tests for configuration, storage, workflows, replay, and the night runner.                      |
| `runs/`             | Local run artifacts and reviewed historical evidence.                                           |

## Phase 5A: deterministic Omega investigation

**Omega owns execution.** `defineWorkflow`, `toolStep`, `decisionStep`, and `workflowEdge` define and route the graph. Failed tests win over coverage; missing or invalid coverage is inconclusive; successful baselines route to ranked uncovered lines or completion. `createWorkflowCheckpointer` writes synchronously to `SqliteWorkflowRunStore`. The installed SDK's `app.runWorkflow` with the same `threadId` and store invokes native stopped-run recovery and preserves the original stored run ID; calling the lower-level `app.resumeWorkflow` directly would require managing subsequent checkpoints and identity separately. No model provider or AI agent runs.

**GreenWitness owns evidence and local policy.** It locks execution with a local SQLite write transaction, verifies the trusted repository layout and fixed npm coverage script, and fingerprints the Git revision, relevant tracked/non-ignored source and config files, and Node runtime. This includes uncommitted work so that evidence is not silently attributed to the commit alone. The baseline supervisor uses a restricted environment and runs the verified checkout-local Vitest entry point with the current Node executable and fixed coverage arguments. It does not invoke npm or its lifecycle scripts, enforces a timeout and output cap, and saves only allowlisted test-count and supervisor diagnostics. Vitest does not load dotenv files. Per-attempt report paths isolate fresh coverage. LCOV priority is uncovered line count, then lower line coverage, then path. The evidence database atomically saves the experiment row and its final report under one stable ID; repeated persistence returns the existing report.

**Recovery limits.** Completed checkpoint rounds are not replayed. A step interrupted before its checkpoint may rerun; evidence writes are idempotent. Interruption before the first checkpoint can restart from the beginning using the printed investigation ID. Status labels an in-progress checkpoint `interrupted-or-running` because it does not inspect process liveness. If the CLI dies during a baseline, the separate supervisor can finish or time out; its SQLite lock prevents another baseline from overlapping. Simultaneously killing the supervisor and its parent is outside the recovery guarantee. There is no automatic restart service. The fingerprint does not pin external tools or verify the contents of installed dependencies, and the baseline is not a sandbox for untrusted repositories. Git is selected from trusted system locations. The baseline does not use the caller’s search path, npm’s tool cache, or a `node_modules/.bin` shim. The detached supervisor owns the baseline lock and subprocess group. It receives the attempt name over a private parent IPC channel and validates it under its state directory before opening SQLite. Timeouts, output limits, and cancellation are terminal even if a receipt arrives later. For a restart before the first checkpoint, the stable investigation ID still resolves, but Omega can allocate a new run ID; use the stable ID rather than a superseded Omega ID. Attempt directories and database history are retained locally; no retention or encryption policy is implemented.

## Phase 7: checkpointed historical replay and CI check verification

The [Omega workflow](../src/runner/phase7-workflow.ts) checks the Tirion Investigator's proposed zones with Docker replay. Without a reproduced blind spot, it skips the Engineer and Verifier. With a reproduction, the Tirion Engineer proposes a bounded CI check, and the deterministic Verifier evaluates A (buggy without the patch), B (buggy with the patch), and C (fixed with the patch). Only the first verifier rejection can route to a revision and reverification. Omega checkpoints the workflow to SQLite; GreenWitness separately stores agent and verifier evidence. Phase 7 verifies a CI check, not a library fix.

## Night Crew: checkpointed SonarQube fixes

In the [Night Crew workflow](../src/runner/nightcrew-workflow.ts), SonarQube supplies a code issue and Tirion makes the fix. Omega checkpoints the workflow. Local checks include tests in 4 time zones before the crew opens a PR. The PR must pass the SonarQube gate before a human merges it. A failed gate can trigger one revision across the workflow; a timeout needs human attention. The crew never merges.

## Night runner: queued replay and planner supervision

The night runner persists its job queue and results in SQLite. Its supervisor can restart a crashed worker up to the configured limit. Omega supervises the optional Tirion planner, which suggests a test order; the worker falls back to deterministic ordering when a planner answer is unavailable or invalid. Run logs and summaries are exported locally; see [run artifacts](../runs/README.md) and the [night runner usage](usage.md#night-runner-c6).
