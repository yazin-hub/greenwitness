# GreenWitness

**Your tests passed. What did they miss?**

GreenWitness is a WeMakeDevs Night Shift project built with Tirion. The goal is an overnight engineering team that can challenge passing CI and produce independently verified evidence of testing gaps. The current foundation includes strict TypeScript, validated local configuration, persistent SQLite experiment storage, and a GitHub Actions pipeline for testing and SonarQube Cloud analysis. Phase 7 adds a supervised Engineer and a deterministic Verifier for the historical date-fns target.

## Getting started

Use Node.js and npm as declared in `package.json`. The Phase 1 environment is macOS Apple Silicon with Node.js 25.2.1, npm 11.7.0, and Omega CLI 1.4.2. The published Omega libraries are pinned separately at 1.5.0; startup does not invoke the CLI. Docker via Colima is intended for later isolated execution, not required for these commands.

```sh
npm ci
# If .env does not already exist:
cp -n .env.example .env
npm run dev
```

Startup creates the local SQLite schema if needed and exits. It does not create sample records or start agents. `GREENWITNESS_DB_PATH` defaults to `.local/experiments.sqlite` when unset or blank; relative paths resolve from the working directory. An exported variable takes precedence over `.env`. Keep custom paths under `.local/` or outside the repository, and keep any experiment data private. `node:sqlite` is bundled with Node and may emit an experimental warning on Node 25.2.1.

## Local checks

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

Vitest is pinned to a 4.x release because the checked 5.x release does not declare support for Node 25. React, Vite, and Tailwind are installed for future development; there is no dashboard. The repository investigation uses Omega without agents or model providers.

To reproduce the build job locally, use Node.js **26.15.0** (the CI pin, within the package's supported Node 26 range) and an npm version allowed by `package.json`:

```sh
npm ci
npm run typecheck
npm run lint
npm run format:check
npm run build
npm run test:coverage
test -s coverage/lcov.info
```

Vitest prints the measured coverage and writes `coverage/lcov.info`. No SonarQube credentials are needed to generate or verify this report.

## Repository investigation (Phase 5A)

```sh
npm run investigate
npm run investigate -- --status <run-id>
npm run investigate -- --resume <run-id>
```

Run this from the trusted GreenWitness checkout with dependencies already installed. Omega 1.5.0 runs a deterministic graph: inspect the repository, run the Vitest coverage baseline, analyze fresh LCOV, route by outcome, and store the evidence. No AI agent, service credentials, Docker, or model calls are involved. Existing `npm run dev` and `npm start` behavior is unchanged.

The command prints a stable investigation ID and summary to stderr and emits a JSON report (for JSON-only stdout, use `npm --silent run investigate`). Status and resume also accept the original Omega run ID once it has been recorded. A failed baseline or inconclusive coverage exits nonzero; uncovered lines are investigation leads, not defects. The report includes the Git revision and whether relevant working-tree inputs differed from the commit.

Evidence is in `.local/experiments.sqlite`; native checkpoints are in `.local/investigation/checkpoints.sqlite`. Each baseline writes a fresh `baseline-*/coverage/lcov.info` under `.local/investigation/`, never consuming or replacing existing root `coverage/lcov.info`. Both databases and the per-attempt files are ignored by Git. Resume refuses a changed revision, fingerprint, or workflow version. See [architecture and recovery limits](docs/architecture.md) before relying on a run for unattended work.

## Historical replay (Phase 6A)

```sh
# Start your Docker engine first (for Colima: colima start).
docker pull node:20.11.0-bookworm-slim
npm run replay -- --target date-fns-isoweek
```

The command fetches and verifies the two date-fns tags in `~/.greenwitness/cache/`. It checks the local image against the target’s pinned registry digest and builds one dependency image per version with `npm ci --ignore-scripts` (network required), then runs the unchanged upstream `src/getISOWeek/test.ts` three times per version and timezone in offline, non-root containers. No checkout, host directory, or host environment is passed to the test containers. The baseline treats timeouts, Docker errors, and missing Vitest assertion results as inconclusive, not test failures. The observed matrix determines the verdict.

Each completed attempt is stored in `historical_replay_runs` in `.local/experiments.sqlite`. A completed matrix produces a local `runs/sanitized/replay-<id>.json`; this JSON is ignored by Git. Output is bounded and redacts known credential forms and home paths, but review it before sharing. This milestone runs only the original upstream test; it does not create new regression tests.

Replay and the Verifier use Node 20.11.0, the Node 20 release current when date-fns v3.3.0 and v3.3.1 shipped. Newer ICU data calls `Pacific/Apia` “Samoa Daylight Time” where the unchanged upstream test expects “Apia Daylight Time.” Pinning the historical runtime by digest keeps that unrelated naming change from invalidating the baseline.

### Tirion Investigator (Phase 6C)

With subscription-authenticated `tirion` on your `PATH`, Docker ready, and the cache populated by the Phase 6A command above, run:

```sh
npm run replay -- --target date-fns-isoweek --investigator tirion
```

Omega supervises Tirion against four read-only files from the cached `v3.3.0` tag. The replay uses the Investigator's validated zones plus UTC. If neither of the two allowed attempts yields a valid decision, the run is inconclusive and skips the matrix. Attempt metadata and redacted final text are stored in `replay_investigator_attempts` in `.local/experiments.sqlite`.

To resume an interrupted run, append `--resume <replay-id>` using the ID printed at startup. A checkpointed decision is reused; an interrupted matrix is rerun with the same zones.

### Overnight replay (C6)

Use a local Docker engine and the date-fns cache from Phase 6A. The `scratchRoot` setting defaults to `~/.greenwitness/night-scratch` and must stay under your home on a Docker-shared path (including with Colima). Preflight fetches missing tags, verifies their commit pins, and resolves and records Node digests. It builds one locked-dependency image per date-fns/Node pair and checks the Vitest JSON command with targeted and suite canaries. A pair that cannot build or produce usable reports is marked unsupported without stopping other pairs. Only preflight can fetch source, pull images, or install dependencies; test containers are offline. `minFreeGb` defaults to 3 GiB. During the run, low disk triggers a five-minute pause and stops the night as `disk_low` if space has not recovered. Tirion on `PATH` with a working headless provider is optional for test execution.

```sh
# One-time prerequisites, if the image or date-fns cache is missing:
docker pull node:20.11.0-bookworm-slim
npm run replay -- --target date-fns-isoweek

# Small rehearsal, then the full night:
npm run night -- --config config/night-dryrun.json
npm run night -- --config config/night.json

# Use the printed ID, in another terminal for status:
npm run night -- --status <night-id>
npm run night -- --resume <night-id>
```

Both configs cover six date-fns tags across eight version/Node pairs. Each entry in `versions` pins a `tag` and `sha`; optional `nodes` select references from `nodeImages`. Without `nodes`, the version uses the first image. Historical Node 20 pairs run first, then v4.4.0, then the remaining versions. For each supported pair, Stage A runs getISOWeek and Stage B runs the full suite, across the time-zone inventory from pinned Node. The dry run limits each stage to two zones per pair. Failures in either stage schedule two confirmation runs. Infrastructure failures and unreadable reports normally retry once, then quarantine. Inconclusive outcomes include the exit code and a sanitized output tail. Five consecutive identical infrastructure failures return those attempts to the queue without charging them. Pauses are 5, 10, then 20 minutes (capped); four pauses without a conclusive job stop the night as `systemic_failure`.

Leave the supervisor running to restart a crashed worker automatically; if the supervisor itself is stopped, resume by ID. The SQLite queue is authoritative. `runs/nights/<night-id>/` contains `timeline.jsonl`, `summary.json`, and bounded, sanitized per-attempt results under `jobs/`. A heartbeat updates progress every five minutes, including during long jobs. Review sanitized artifacts before sharing them. Preflight aborts leave a timeline and should be restarted as a fresh night after prerequisites are fixed.

The planner predicts before the tests, then can reorder at elapsed-time boundaries (20 minutes full, 3 minutes dry run). Reorders must be complete permutations of the current pair/stage queue. Invalid or unavailable answers fall back to deterministic order. Headless mode denies all model tools and uses fail-on-ask, ephemeral sessions, and no automatic memory saving. The default planner cap is 40 calls and 4,000,000 input tokens; missing usage is logged and charged as 100,000 estimated input tokens, not treated as an immediate stop. All jobs run serially with per-kind timeout and memory limits.

`findings.json` reports coverage per pair and failing file/zone comparisons, including confirmation stability and a prominent count of **unverified** v4.4.0 candidates. Findings are not confirmed defects. The 14-hour wall-clock budget includes preflight; if it expires, remaining jobs are recorded as `not_run` and the night completes normally with `budget_exhausted`.

## Engineer and deterministic Verifier (Phase 7)

```sh
npm run greenwitness -- --target date-fns-isoweek
```

Use the same Tirion, Docker image, and populated date-fns cache as Phase 6C. To reuse a Phase 6C checkpointed Investigator decision, append `--from-replay <replay-id>`. To resume Phase 7, append `--resume <run-id>` using the ID printed at startup. Completed workflow steps are reused.

The Engineer sees an intentionally partial v3.3.0 workspace: the timezone script, two existing DST examples, and the getISOWeek source and test. It proposes an append-only change to the timezone script and/or new DST tests, with at most 150 changed lines. The Verifier checks patch applicability on both tags, then runs `bash scripts/test/tz.sh` offline as a non-root user, three times on each configuration: A (unpatched v3.3.0), B (patched v3.3.0), and C (patched v3.3.1). Only a repeatable regression on B with green A and C is accepted. A rejected result allows one revision; an inconclusive result does not.

To rerun only the Verifier on a completed Phase 7 run’s latest saved patch, use `npm run greenwitness -- --verify-patch <phase7-run-id>`. It uses the populated date-fns cache and pinned image, makes no Tirion calls, and writes a new `phase7-verification-<id>.json` plus SQLite evidence linked to the original run.

Defaults are 4 Tirion calls, 400,000 reported input tokens, and 45 minutes of elapsed wall time (including between interruption and resume). Set `GREENWITNESS_MAX_TIRION_CALLS`, `GREENWITNESS_MAX_INPUT_TOKENS`, or `GREENWITNESS_MAX_WALL_MINUTES` before starting a new run. Calls are gated before launch; token usage is only known after the child reports it, so one call can take the run over the limit. Budget stops print `budget_exceeded` and a reason. Agent and verifier evidence is stored in `.local/experiments.sqlite`; sanitized JSON and candidate `.patch` files are written to `runs/sanitized/`. Review both before sharing.

## GitHub Actions and SonarQube Cloud

[Build](.github/workflows/build.yml) runs on pushes to `main`, PRs targeting `main`, and manual dispatches. The build job uses npm caching and runs the checks above on `ubuntu-latest` with only repository read permission. It uploads a single LCOV file for one day. The scan job downloads that exact artifact from the same workflow run and does not install npm dependencies or run project scripts.

Only the scan job can request a GitHub OIDC identity token. It runs in `yazin-hub/greenwitness` for eligible pushes and manual dispatches on `main`, and same-repository PRs to `main`. Fork and Dependabot PRs get the build checks but not an authenticated scan. The SonarQube auth action exchanges the OIDC identity for a project-scoped, short-lived token and passes it only to the scanner. Do not create a permanent `SONAR_TOKEN` secret for this workflow.

`sonar-project.properties` scopes production code to `src/` and tests to `tests/`. The workflow supplies the project key and organization from OIDC, configures the LCOV path, and waits up to 300 seconds for the project's default Quality Gate. A failed gate or a wait timeout fails the scan job. No findings or production code are excluded to change the result.

### One-time setup

1. Confirm the [GitHub project binding and secretless analysis](https://docs.sonarsource.com/sonarqube-cloud/analyzing-source-code/ci-based-analysis/github-actions-for-sonarcloud/secretless-github): bind `yazin-hub/greenwitness` to the intended SonarQube Cloud project, and have an organization admin enable secretless analysis. The workflow assumes one bound project in the default EU region; US or Australian projects need the matching `sonar-region` input on the auth step.
2. Select CI-based analysis in the SonarQube Cloud project's analysis settings and disable automatic analysis if enabled. Keep the default Quality Gate.
3. Once the workflow is on `main`, run it there from GitHub Actions and verify both the workflow result and the Quality Gate in SonarQube Cloud. If configuring required checks, keep the build check required for all PRs; the authenticated scan is skipped on forks and Dependabot PRs.

## Local security

Use `.env.example` for empty placeholders, never for real keys. `.env`, local state, checkpoints, raw logs, and coverage are ignored. Review manually sanitized evidence in `runs/sanitized/` before publishing it; the directory does not sanitize content automatically.

See [the module boundaries](docs/architecture.md), the [Night Shift challenge](https://www.wemakedevs.org/hackathons/nightshift), [Omega](https://github.com/future-agi/omega), [Tirion](https://www.tirioncode.com/docs/), and the [SonarQube Cloud LCOV guide](https://docs.sonarsource.com/sonarqube-cloud/analyzing-source-code/test-coverage/javascript-typescript-test-coverage).
