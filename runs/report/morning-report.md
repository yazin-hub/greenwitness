# GreenWitness morning report

**UTC said green. 159 of 428 time zones said red.**

The same test ran on the same buggy date-fns release; only the clock’s location changed.

## Where the same test passed or failed

**v3.3.0 buggy:** 269 passed · 159 failed

**v3.3.1 fixed:** 428 passed · 0 failed

[Open the full grid](index.html).

## The unattended run

**Longest unattended period:** 6h 15m 56s

**Tests completed:** 2413

**Infrastructure failures:** 0

**Planner decisions accepted:** 20

**Finished jobs repeated after restart:** 0

2026-12-23 10:55:35 IST / 2026-12-23 05:25:35 UTC → 2026-12-23 17:11:31 IST / 2026-12-23 11:41:31 UTC

## Needs you

Nothing. PR \#3 passed both gates and a human merged it.

## The Night Crew fixed one issue

SonarQube found it → Tirion fixed it → 4 time zones passed → SonarQube passed → A human merged it

    diff --git a/src/runner/replay.ts b/src/runner/replay.ts
    index 6cf8b10..f8b96f4 100644
    --- a/src/runner/replay.ts
    +++ b/src/runner/replay.ts
    @@ -211,12 +211,13 @@ type Launch = (
       options: SpawnSyncOptionsWithStringEncoding,
     ) => SpawnSyncReturns<string>;
     
    +function resolveExecutorTools() {
    +  return { git: gitExecutable(), docker: dockerExecutable() };
    +}
    +
     export function processExecutor(
       home: string,
    -  tools: { git: string; docker: string; tar?: string } = {
    -    git: gitExecutable(),
    -    docker: dockerExecutable(),
    -  },
    +  tools: { git: string; docker: string; tar?: string } = resolveExecutorTools(),
       launch: Launch = spawnSync,
     ): Execute {
       return (tool, args, timeout) => {
    

Time taken: 0h 4m 36s · src/runner/replay.ts

<details><summary>Rehearsals and other runs (3)</summary><p>2a2e616f: stopped before completing · 3b43b7be: rehearsal only · fe3629a2: rehearsal only</p></details>

## What went wrong

**The first attempt stopped.** The disk was almost full, so the run stopped after about 10 minutes with 0 tests completed.

**A rehearsal stalled.** Night Crew rehearsal 2a2e616f stopped because Tirion did not complete.

**Some AI suggestions missed the bug.** 5 AI-suggested zones did not expose the bug, excluding UTC: America/Sao\_Paulo, Asia/Kolkata, Australia/Lord\_Howe, Australia/Sydney, Pacific/Chatham.

## Copy this into your CI

Paste into .github/workflows/time-zones.yml in the date-fns checkout with the matching lockfile. UTC is the baseline; the other zones are ones where we saw the test fail.

```yaml
name: Time-zone regression tests
on: [push, pull_request]
jobs:
  get-iso-week:
    runs-on: ubuntu-latest
    strategy:
      fail-fast: false
      matrix:
        tz: ["UTC","America/New_York","Europe/Warsaw","Europe/London"]
    env:
      TZ: ${{ matrix.tz }}
    steps:
      - uses: actions/checkout@v6
      - uses: actions/setup-node@v6
        with:
          node-version: '20'
      - run: npm ci --ignore-scripts
      - run: npx --no-install vitest run src/getISOWeek/test.ts
```

## Honest limits

This is one known, already-fixed date-fns bug. The agents suggest CI checks, not library fixes. Coverage is partial: 8589 jobs had not finished in the saved run.

## Check our work

[Every event of the main run, with times](<../sanitized/night-7386434be83e40b7b929ee445ba5a922-timeline.jsonl>) <small>night-7386434b…-timeline.jsonl</small>

[Start, stop and totals for the main run](<../sanitized/night-7386434be83e40b7b929ee445ba5a922-summary.json>) <small>night-7386434b…-summary.json</small>

[Saved test results from the main run](<../sanitized/night-7386434be83e40b7b929ee445ba5a922-jobs.jsonl>) <small>night-7386434b…-jobs.jsonl</small>

[Every event of earlier run a1e1bccf, with times](<../sanitized/night-a1e1bccf39954212916d8e9d97619b5c-timeline.jsonl>) <small>night-a1e1bccf…-timeline.jsonl</small>

[Start, stop and totals for earlier run a1e1bccf](<../sanitized/night-a1e1bccf39954212916d8e9d97619b5c-summary.json>) <small>night-a1e1bccf…-summary.json</small>

[Every step of the Night Crew run 2a2e616f, with times](<../sanitized/nightcrew-2a2e616f-48ce-4880-9d05-49e131366ac3.jsonl>) <small>nightcrew-2a2e616f….jsonl</small>

[Outcome and checks for the Night Crew run 2a2e616f](<../sanitized/nightcrew-2a2e616f-48ce-4880-9d05-49e131366ac3.json>) <small>nightcrew-2a2e616f….json</small>

[Every step of the Night Crew run 3b43b7be, with times](<../sanitized/nightcrew-3b43b7be-1e75-4e12-9e20-102e4534615f.jsonl>) <small>nightcrew-3b43b7be….jsonl</small>

[Outcome and checks for the Night Crew run 3b43b7be](<../sanitized/nightcrew-3b43b7be-1e75-4e12-9e20-102e4534615f.json>) <small>nightcrew-3b43b7be….json</small>

[Every step of the published fix for PR \#3, with times](<../sanitized/nightcrew-f698e5ff-9c55-4fe5-97e3-baaaf9c45406.jsonl>) <small>nightcrew-f698e5ff….jsonl</small>

[Outcome and checks for the published fix for PR \#3](<../sanitized/nightcrew-f698e5ff-9c55-4fe5-97e3-baaaf9c45406.json>) <small>nightcrew-f698e5ff….json</small>

[Every step of the Night Crew run fe3629a2, with times](<../sanitized/nightcrew-fe3629a2-64d0-41ef-8811-df18a22ef44a.jsonl>) <small>nightcrew-fe3629a2….jsonl</small>

[Outcome and checks for the Night Crew run fe3629a2](<../sanitized/nightcrew-fe3629a2-64d0-41ef-8811-df18a22ef44a.json>) <small>nightcrew-fe3629a2….json</small>

[AI zone suggestions and replay results \(13b4a240\)](<../sanitized/phase7-13b4a240-6aef-448d-a360-fcc57760b7a2.json>) <small>AI replay · 13b4a240….json</small>

[AI zone suggestions and replay results \(1c50750c\)](<../sanitized/phase7-1c50750c-a212-4004-bbe0-a4fbc4c7392f.json>) <small>AI replay · 1c50750c….json</small>

[AI zone suggestions and replay results \(41d8f484\)](<../sanitized/phase7-41d8f484-f38b-4137-b64a-a86cc7ccc99d.json>) <small>AI replay · 41d8f484….json</small>

[AI zone suggestions and replay results \(576d0b20\)](<../sanitized/phase7-576d0b20-ff97-460d-b357-69f49cad8b01.json>) <small>AI replay · 576d0b20….json</small>

Saved test results from earlier run a1e1bccf — file is empty, so there’s no link.

<details><summary>How we counted</summary><p>The headline counts non-UTC zones with a clear pass or fail for the original getISOWeek test on Node 20 and v3.3.0. The UTC baseline came from a separate replay with the same release, Node major and test.</p><p>The saved run began at 2026-12-23 10:55:33 IST / 2026-12-23 05:25:33 UTC. Last recorded event: 2026-12-23 17:21:33 IST / 2026-12-23 11:51:33 UTC.</p><p>A restart, a stop or a gap of more than six minutes breaks a continuous period.</p><p>2413 completed jobs; 1095 recorded test failures; 0 unclear job attempts counted as infrastructure failures; 0 jobs set aside; 1 restarts.</p><p>At least 6 hours unattended.</p><p>Restart at 2026-12-23 17:11:31 IST / 2026-12-23 11:41:31 UTC: 0 of the 2390 already finished jobs ran again. The tile adds the repeats per restart.</p><p>The planner had 0 rejected or unusable decisions and 0 calls without a recorded decision.</p><p>Release and Node combinations: 1 fully covered, 1 partly covered, 10 not run, 0 without enough evidence to tell.</p><p>17 saved job results outside the event log are in the evidence but not in the headline or coverage counts.</p><p>Night Crew run f698e5ff: local checks passed; published checks passed.</p><p>UTC: passed (306 passed, 0 failed).</p><p>America/New_York: passed (306 passed, 0 failed).</p><p>Asia/Kolkata: passed (306 passed, 0 failed).</p><p>Pacific/Chatham: passed (306 passed, 0 failed).</p></details>

