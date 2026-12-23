# GreenWitness usage

## Local startup and checks

Use Node.js and npm as declared in [`package.json`](../package.json). The published Omega libraries are pinned at 1.5.0; startup does not invoke the Omega CLI. Docker (including via Colima) is needed for isolated replay, not local startup.

```sh
npm ci
# If .env does not already exist and you want a local config file:
cp -n .env.example .env
npm run dev
```

Startup creates the local SQLite schema if needed and exits. It does not create sample records or start agents. `GREENWITNESS_DB_PATH` defaults to `.local/experiments.sqlite` when unset or blank; relative paths resolve from the working directory. An exported variable takes precedence over `.env`. Keep custom paths under `.local/` or outside the repository, and keep experiment data private. `node:sqlite` ships with Node and may emit an experimental warning on Node 25.2.1.

| Command                 | Purpose                                             |
| ----------------------- | --------------------------------------------------- |
| `npm run dev`           | Run the TypeScript entry point locally.             |
| `npm run build`         | Compile `src/` to ESM JavaScript in `dist/`.        |
| `npm start`             | Run the compiled entry point.                       |
| `npm test`              | Run the Vitest suite once.                          |
| `npm run lint`          | Run ESLint with no warnings allowed.                |
| `npm run typecheck`     | Type-check source, tests, and Vitest configuration. |
| `npm run format`        | Format project files with Prettier.                 |
| `npm run format:check`  | Check formatting without writing files.             |
| `npm run test:coverage` | Run tests and generate `coverage/lcov.info`.        |

Vitest is pinned to 4.x. React, Vite, and Tailwind are listed as development dependencies. To reproduce the build job locally, use Node.js **26.15.0** (the CI pin) and an npm version allowed by `package.json`:

```sh
npm ci
npm run typecheck
npm run lint
npm run format:check
npm run build
npm run test:coverage
test -s coverage/lcov.info
```

Vitest prints measured coverage and writes `coverage/lcov.info`. No SonarQube credentials are needed to generate or verify this report.

## Repository investigation (Phase 5A)

```sh
npm run investigate
npm run investigate -- --status <run-id>
npm run investigate -- --resume <run-id>
```

Run this from the trusted GreenWitness checkout with dependencies already installed. Omega 1.5.0 runs a deterministic graph: inspect the repository, run the Vitest coverage baseline, analyze fresh LCOV, route by outcome, and store the evidence. This investigation path does not use an AI agent, service credentials, Docker, or model calls. `npm run dev` and `npm start` only initialize local storage.

The command prints a stable investigation ID and summary to stderr and emits a JSON report (for JSON-only stdout, use `npm --silent run investigate`). Status and resume also accept the original Omega run ID once it has been recorded. A failed baseline or inconclusive coverage exits nonzero; uncovered lines are investigation leads, not defects. The report includes the Git revision and whether relevant working-tree inputs differed from the commit.

By default the evidence is in `.local/experiments.sqlite`; native checkpoints are in `.local/investigation/checkpoints.sqlite`. Each baseline writes a fresh `baseline-*/coverage/lcov.info` under `.local/investigation/`, never consuming or replacing existing root `coverage/lcov.info`. Both databases and the per-attempt files are ignored by Git. Resume refuses a changed revision, fingerprint, or workflow version. See [architecture and recovery limits](architecture.md) before relying on a run for unattended work.

## Historical replay (Phase 6A)

```sh
# Start your Docker engine first (for Colima: colima start).
docker pull node:20.11.0-bookworm-slim
npm run replay -- --target date-fns-isoweek
```

The command fetches and verifies the two date-fns tags in `~/.greenwitness/cache/`. It checks the local image against the target's pinned registry digest and builds one dependency image per version with `npm ci --ignore-scripts` (network required), then runs the unchanged upstream `src/getISOWeek/test.ts` three times per version and time zone in offline, non-root containers. No checkout, host directory, or host environment is passed to the test containers. The baseline treats timeouts, Docker errors, and missing Vitest assertion results as inconclusive, not test failures. The observed matrix determines the verdict.

Each completed attempt is stored in `historical_replay_runs` in `.local/experiments.sqlite` by default. A completed matrix produces a local `runs/sanitized/replay-<id>.json`; new JSON artifacts are ignored by Git unless explicitly tracked. Output is bounded and redacts known credential forms and home paths, but review it before sharing. Replay runs only the original upstream test; it does not create new regression tests.

Replay and the Verifier pin Node 20.11.0 and its image digest. Keeping that runtime stable avoids changes in ICU time-zone display names affecting the upstream baseline independently of the bug. The [recorded historical replay](../runs/sanitized/replay-ce92c344-c3d4-4633-936b-37114dadf90a.json) lists the image and digest it actually used.

### Tirion Investigator (Phase 6C)

With subscription-authenticated `tirion` on your `PATH`, Docker ready, and the cache populated by the Phase 6A command above, run:

```sh
npm run replay -- --target date-fns-isoweek --investigator tirion
```

Omega supervises Tirion against four read-only files from the cached `v3.3.0` tag. The replay uses the Investigator's validated zones plus UTC. If neither of the two allowed attempts yields a valid decision, the run is inconclusive and skips the matrix. Attempt metadata and redacted final text are stored in `replay_investigator_attempts` in `.local/experiments.sqlite` by default.

To resume an interrupted run, append `--resume <replay-id>` using the ID printed at startup. A checkpointed decision is reused; an interrupted matrix is rerun with the same zones.

### Night runner (C6)

Use a local Docker engine. The `scratchRoot` setting defaults to `~/.greenwitness/night-scratch` and must stay under your home on a Docker-shared path (including with Colima). Preflight fetches missing tags, verifies their commit pins, and resolves and records Node digests. It builds one locked-dependency image per date-fns/Node pair and checks the Vitest JSON command with targeted and suite canaries. A pair that cannot build or produce usable reports is marked unsupported without stopping other pairs. Only preflight can fetch source, pull images, or install dependencies; test containers are offline. `minFreeGb` is 3 in both configs. During the run, low disk triggers a five-minute pause and stops the night as `disk_low` if space has not recovered. Tirion on `PATH` with a working headless provider is optional for test execution.

```sh
# Small rehearsal or full configuration:
npm run night -- --config config/night-dryrun.json
npm run night -- --config config/night.json

# Use the printed ID, in another terminal for status:
npm run night -- --status <night-id>
npm run night -- --resume <night-id>
```

Both configs request **4 date-fns tags × 3 Node.js versions = 12 pairs**: date-fns v3.3.0, v3.3.1, v3.6.0, and v3.0.0, each with Node 20.11.0, 18.19.0, and 22. Neither config includes v4.4.0. Each entry in `versions` pins a `tag` and `sha`; optional `nodes` select references from `nodeImages`. Without `nodes`, a version uses the first image. Historical Node 20 pairs run first. For each supported pair, Stage A runs getISOWeek and Stage B runs the full suite across the time-zone inventory from pinned Node. The dry run limits each stage to two zones per pair. Failures in either stage schedule two confirmation runs. Infrastructure failures and unreadable reports normally retry once, then quarantine. Inconclusive outcomes include the exit code and a sanitized output tail. Five consecutive identical infrastructure failures return those attempts to the queue without charging them. Pauses are 5, 10, then 20 minutes (capped); four pauses without a conclusive job stop the night as `systemic_failure`.

Leave the supervisor running to restart a crashed worker automatically, subject to the restart limit. If the supervisor itself is stopped, resume by ID. The SQLite queue is authoritative. `runs/nights/<night-id>/` contains `timeline.jsonl`, `summary.json`, and bounded, sanitized per-attempt results under `jobs/`. A heartbeat updates progress every five minutes, including during long jobs. Review artifacts before sharing them. Preflight aborts leave a timeline and should be restarted as a fresh night after prerequisites are fixed.

The planner predicts before the tests, then can reorder at elapsed-time boundaries (20 minutes full, 3 minutes dry run). Reorders must be complete permutations of the current pair/stage queue. Invalid or unavailable answers fall back to deterministic order. Headless mode denies all model tools and uses fail-on-ask, ephemeral sessions, and no automatic memory saving. Both configs cap the planner at 40 calls and 4,000,000 input tokens; missing usage is logged and charged as 100,000 estimated input tokens, not treated as an immediate stop. All jobs run serially with per-kind timeout and memory limits.

`findings.json` reports coverage per pair and failing file/zone comparisons, including confirmation stability. Its `latest` summary is tied to the runner's v4.4.0 label, not to the newest tag in these configs; a zero candidate count is not evidence that v4.4.0 passed. Findings are not confirmed defects. The configured 14-hour wall-clock budget includes preflight; if it expires, remaining jobs are recorded as `not_run` and the night completes with `budget_exhausted`.

## Engineer and deterministic Verifier (Phase 7)

```sh
npm run greenwitness -- --target date-fns-isoweek
```

Use the same Tirion, Docker image, and populated date-fns cache as Phase 6C. To reuse a Phase 6C checkpointed Investigator decision, append `--from-replay <replay-id>`. To resume Phase 7, append `--resume <run-id>` using the ID printed at startup. Completed workflow steps are reused.

The Engineer sees an intentionally partial v3.3.0 workspace: the time-zone script, two existing DST examples, and the getISOWeek source and test. It proposes an append-only change to the time-zone script and/or new DST tests, with at most 150 changed lines. The Verifier checks patch applicability on both tags, then runs `bash scripts/test/tz.sh` offline as a non-root user, three times on each configuration: A (unpatched v3.3.0), B (patched v3.3.0), and C (patched v3.3.1). Only a repeatable failure on B that matches the expected regression, with green A and C, is accepted. A first rejected result allows one revision; an inconclusive result does not.

To rerun only the Verifier on a completed Phase 7 run's latest saved patch, use `npm run greenwitness -- --verify-patch <phase7-run-id>`. It uses the populated date-fns cache and pinned image, makes no Tirion calls, and writes a new `phase7-verification-<id>.json` plus SQLite evidence linked to the original run.

Defaults are 4 Tirion calls, 400,000 reported input tokens, and 45 minutes of elapsed wall time (including between interruption and resume). Set `GREENWITNESS_MAX_TIRION_CALLS`, `GREENWITNESS_MAX_INPUT_TOKENS`, or `GREENWITNESS_MAX_WALL_MINUTES` before starting a new run. Calls are gated before launch; token usage is only known after the child reports it, so one call can take the run over the limit. Budget stops print `budget_exceeded` and a reason. Agent and verifier evidence is stored in `.local/experiments.sqlite` by default; sanitized JSON and candidate `.patch` files are written to `runs/sanitized/`. Review both before sharing.

## Two-Gate Night Crew

```sh
npm run nightcrew
npm run nightcrew -- --dry-run
npm run nightcrew -- --resume <run-id>
```

Night Crew selects one public SonarQube Cloud code smell on `main` and edits a fresh clone under `~/.greenwitness/nightcrew/`. It needs an installed and authenticated headless Tirion on a host that supports Omega's local shell confinement. Publishing also needs a GitHub CLI login with permission to push a branch and open a PR. GitHub credentials are not passed to Tirion. Tirion may write its own state and lock files in `~/.tirion` and `~/Library/Application Support/Tirion/runtime`.

Gate 1 runs typecheck, lint, formatting and the full Vitest suite in UTC, America/New_York, Asia/Kolkata and Pacific/Chatham. A dry run stops there without pushing. A publishing run waits up to 20 minutes for both the exact commit's GitHub SonarQube check and the PR's SonarQube Cloud quality gate. A gate failure can trigger one revision; a timeout needs human attention. The crew never merges.

The run ID is printed at startup. Resume uses the original dry-run setting and the same 90-minute deadline. If a Tirion call was reserved but has no durable completion receipt, the crew stops rather than running it twice. Sanitized `.json` and `.jsonl` evidence goes to `runs/sanitized/`.

## GitHub Actions and SonarQube Cloud

[Build](../.github/workflows/build.yml) runs on pushes to `main`, PRs targeting `main`, and manual dispatches. The build job uses npm caching and runs the checks above on `ubuntu-latest` with only repository read permission. It uploads a single LCOV file for one day. The scan job downloads that exact artifact from the same workflow run and does not install npm dependencies or run project scripts.

Only the scan job can request a GitHub OIDC identity token. It runs in `yazin-hub/greenwitness` for eligible pushes and manual dispatches on `main`, and same-repository PRs to `main`. Fork and Dependabot PRs get the build checks but not an authenticated scan. The SonarQube auth action exchanges the OIDC identity for a project-scoped, short-lived token and passes it only to the scanner. Do not create a permanent `SONAR_TOKEN` secret for this workflow.

[`sonar-project.properties`](../sonar-project.properties) scopes production code to `src/` and tests to `tests/`. The workflow supplies the project key and organization from OIDC, configures the LCOV path, and waits up to 300 seconds for the Quality Gate. A failed gate or a wait timeout fails the scan job. The gate checks GreenWitness in CI; it does not feed agent decisions.

### One-time setup

1. Confirm the [GitHub project binding and secretless analysis](https://docs.sonarsource.com/sonarqube-cloud/analyzing-source-code/ci-based-analysis/github-actions-for-sonarcloud/secretless-github): bind `yazin-hub/greenwitness` to the intended SonarQube Cloud project, and have an organization admin enable secretless analysis. The workflow assumes one bound project in the default EU region; US or Australian projects need the matching `sonar-region` input on the auth step.
2. Select CI-based analysis in the SonarQube Cloud project's analysis settings and disable automatic analysis if enabled. Keep the default Quality Gate.
3. Once the workflow is on `main`, run it there from GitHub Actions and verify both the workflow result and the Quality Gate in SonarQube Cloud. If configuring required checks, keep the build check required for all PRs; the authenticated scan is skipped on forks and Dependabot PRs.

## Local security

Use `.env.example` for empty placeholders, never for real keys. `.env`, local state, checkpoints, raw logs, and coverage are ignored. Review manually sanitized evidence in `runs/sanitized/` before publishing it; the directory does not sanitize content automatically.

See [the module boundaries](architecture.md), the [Night Shift challenge](https://www.wemakedevs.org/hackathons/nightshift), [Omega](https://github.com/future-agi/omega), [Tirion](https://www.tirioncode.com/docs/), and the [SonarQube Cloud LCOV guide](https://docs.sonarsource.com/sonarqube-cloud/analyzing-source-code/test-coverage/javascript-typescript-test-coverage).
