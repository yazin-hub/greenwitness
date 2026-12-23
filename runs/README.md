# Run artifacts

The night runner exports a timeline (`timeline.jsonl`), a progress summary (`summary.json`), and per-attempt results (`jobs/`) under `runs/nights/<night-id>/`. It can also export a final `findings.json` with coverage and candidate observations, not confirmed bugs. The SQLite queue is the source of truth; the exported files are for inspection.

The [morning report](report/morning-report.md) summarizes the daytime hackathon run, which covered only part of its 12 version pairs. Its [timeline](sanitized/night-7386434be83e40b7b929ee445ba5a922-timeline.jsonl) records the restart: none of the 2,390 finished jobs ran again. The report also links to the separate Night Crew evidence for PR #3, which passed both gates and was merged by a human.

Keep raw output, databases, and agent checkpoint files local. Shared evidence is indexed in [`sanitized/`](sanitized/README.md). Review generated artifacts before sharing them; the directory name is not a guarantee of redaction. See the [usage guide](../docs/usage.md) for prerequisites and recovery commands.
