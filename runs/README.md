# Run artifacts

The night runner exports a timeline (`timeline.jsonl`), a progress summary (`summary.json`), and per-attempt results (`jobs/`) under `runs/nights/<night-id>/`. It can also export a final `findings.json` with coverage and candidate observations, not confirmed bugs. The SQLite queue is the source of truth; the exported files are for inspection.

Keep raw output, databases, and agent checkpoint files local. Historical replay and Phase 7 write evidence to [`sanitized/`](sanitized/README.md). Review generated artifacts before sharing them; the directory name is not a guarantee of redaction. See the [usage guide](../docs/usage.md) for prerequisites and recovery commands.
