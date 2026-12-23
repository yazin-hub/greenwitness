# GreenWitness

**Your tests passed. What did they miss?**

GreenWitness replays known bugs under different conditions to find what passing CI misses and verify a check that would catch it.

![Morning report showing the date-fns time-zone results, unattended run, and Night Crew fix](docs/images/morning-report.png)

- [Morning report](https://yazin-hub.github.io/greenwitness/runs/report/)
- [6-hour run log](runs/sanitized/night-7386434be83e40b7b929ee445ba5a922-timeline.jsonl)
- [Night Crew PR #3](https://github.com/yazin-hub/greenwitness/pull/3)
- [SonarQube project](https://sonarcloud.io/project/overview?id=yazin-hub_greenwitness)

## Results

| What we checked                 | What happened                                                                   |
| ------------------------------- | ------------------------------------------------------------------------------- |
| date-fns `getISOWeek` on v3.3.0 | 159 of 428 time zones failed; UTC passed in a separate replay.                  |
| Longest unattended period       | 6h 15m 56s (10:55:35–17:11:31 IST).                                             |
| Kill and restart                | 2,390 jobs had finished before the kill; none ran again after restart.          |
| SonarQube issue                 | PR #3 moved the default `tools` object in `src/runner/replay.ts` into a helper. |

Despite the name, the run took place in the daytime on December 23, 2026. It began at 10:55:33 IST (05:25:33 UTC); the last recorded event was at 17:21:33 IST (11:51:33 UTC).

## How the tools work together

- **Tirion** writes the Night Crew fix and proposes the date-fns CI check.
- **Omega** runs the checkpointed Night Crew and Phase 7 workflows and supervises the night runner's planner. The night runner keeps its job queue in SQLite.
- **SonarQube** supplies the Night Crew issue. The PR must pass its quality gate before a human merges it.

```mermaid
flowchart LR
    subgraph Phase7["date-fns (Omega Phase 7)"]
        I["Tirion proposes time zones"] --> R["Docker replay"]
        R -->|Bug reproduced| E["Tirion proposes a CI check"]
        R -->|Bug not reproduced| O["Final verdict"]
        E --> V["Verify: buggy without check passes;<br/>buggy with check fails; fixed with check passes"]
        V -->|First rejection only| E
        V -->|Final result| O
    end
    subgraph Crew["Night Crew (Omega)"]
        S["SonarQube issue"] --> F["Tirion fix"] --> T["Tests in 4 time zones"]
        T -->|Pass| P["PR"] --> G["SonarQube gate"] -->|Pass| H["Human merge"]
        T -->|Fail: one revision allowed across both gates| F
        G -->|Fail: same revision limit| F
    end
```

## Try pull-the-plug yourself

You need Docker and about 8 GB of free disk space. Tirion is optional.

```sh
npm ci
npm run night -- --config config/night-dryrun.json
```

Note the printed run ID. In a second terminal, repeat this command (replace `<id>` with your run ID) until `done` is above 0. Setup can take 5–15 minutes.

```sh
npm run night -- --status <id>
```

Then kill the runner and resume the same run:

```sh
pkill -9 -f "src/night/cli.ts"
npm run night -- --resume <id>
```

In the other terminal, check again with `npm run night -- --status <id>`. Expect `restarts` to be `1`, `done` never to go down, and the run to end as `completed`.

## Honest limits

- The date-fns bug was already fixed upstream in v3.3.1. The date-fns agents propose CI checks, not library fixes.
- The night run covered only part of its 12 date-fns/Node.js version pairs.
- The first attempt stopped because the disk was nearly full.

## Tools used

Tirion was the main coding agent. ChatGPT and Claude helped with strategy, review, and prompts. ElevenLabs provided the demo video voice.

## License

[MIT](LICENSE)
