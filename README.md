# GreenWitness

GreenWitness finds what passing CI misses: it replays a known bug under different conditions and verifies a CI check that would have caught it.

```mermaid
flowchart LR
    subgraph Omega["Omega workflow with checkpoints"]
        I["Investigator (Tirion)<br/>Propose time zones"] --> R["Docker replay<br/>Check proposed zones"]
        R -->|Reproduced| E["Engineer (Tirion)<br/>Write a CI check"]
        R -->|Not reproduced| O["Result<br/>Accepted, rejected, or inconclusive"]
        E --> V["Verifier runs A/B/C<br/>A: buggy, no patch — pass<br/>B: buggy, patched — fail<br/>C: fixed, patched — pass"]
        V -->|First rejection only| E
        V -->|Final verdict| O
    end
    G["GreenWitness code"] --> A["GitHub Actions"] -->|Eligible runs| S["SonarQube Quality Gate"]
```

| Upstream test                   | Time zone          | Recorded result                                                                   |
| ------------------------------- | ------------------ | --------------------------------------------------------------------------------- |
| `getISOWeek` on date-fns v3.3.0 | `UTC`              | [Passes](runs/sanitized/replay-ce92c344-c3d4-4633-936b-37114dadf90a.json#L31-L95) |
| `getISOWeek` on date-fns v3.3.0 | `America/New_York` | [Fails](runs/sanitized/replay-ce92c344-c3d4-4633-936b-37114dadf90a.json#L96-L153) |

## What it does

The Investigator proposes time zones. Docker replay checks whether the unchanged upstream test exposes the bug in those zones. If the bug is reproduced, the Engineer proposes a CI check, and a deterministic Verifier tests it against the buggy and fixed releases. A first rejection allows one revision and another verification; an inconclusive verdict does not.

## Honest limits

- The demonstration targets one known, already-fixed date-fns bug: `getISOWeek` in **v3.3.0**, fixed in **v3.3.1**. Upstream's own test catches it in daylight-saving time zones such as `America/New_York`. The gap is where the test runs, not whether it exists.
- The agents propose **CI checks, not library fixes**. An accepted patch means the check caught this regression under the verifier's conditions, not that it generalizes to other bugs.
- The separate night runner's [full](config/night.json) and [dry-run](config/night-dryrun.json) configs each specify **4 date-fns tags × 3 Node.js versions = 12 pairs**. Neither config includes v4.4.0. That is configured scope, not measured coverage.

## How Tirion, Omega, and SonarQube are used

- **Tirion** powers the Investigator and Engineer. It also serves as the night runner's planner; test execution does not depend on a planner answer.
- **Omega** runs Phase 7 as a [checkpointed workflow](src/runner/phase7-workflow.ts). Separately, the night runner uses a SQLite job queue and Omega supervises its Tirion planner.
- **SonarQube Cloud** is a [CI quality gate](.github/workflows/build.yml) for GreenWitness's own code on eligible GitHub Actions runs. The agents do not read its results. [View the SonarQube Cloud project](https://sonarcloud.io/project/overview?id=yazin-hub_greenwitness).

## Evidence

- [Historical replay](runs/sanitized/replay-ce92c344-c3d4-4633-936b-37114dadf90a.json): the unchanged upstream test passes in UTC and fails in New York on v3.3.0.
- [Candidate CI patch](runs/sanitized/phase7-13b4a240-6aef-448d-a360-fcc57760b7a2-1.patch) and [Verifier rerun](runs/sanitized/phase7-verification-48c6da2e-032a-4ad1-ac3f-1076fed97d73.json): the rerun records A passing, B failing, and C passing, with an accepted verdict.

## Quick start

Use Node.js and npm versions supported by [`package.json`](package.json); CI uses Node.js 26.15.0.

```sh
npm ci
npm run dev
```

This initializes the local SQLite database and exits; it does not launch agents or require Docker. For replay and verification prerequisites, commands, and recovery options, see the [usage guide](docs/usage.md) and [architecture](docs/architecture.md).

## Tools used

Tirion was the main coding agent. ChatGPT and Claude were used for strategy, review, and prompt writing. GreenWitness uses Omega for orchestration, Docker for isolated replay, SQLite for local state, Vitest for tests, and GitHub Actions with SonarQube Cloud for CI.

## License

[MIT](LICENSE)
