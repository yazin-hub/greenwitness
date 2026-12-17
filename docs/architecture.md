# Phase 1 architecture

`src/index.ts` loads configuration, initializes the SQLite schema, closes the connection, and exits. Startup does not create experiment rows, call external services, or require Docker or credentials.

| Module              | Responsibility                                                                     |
| ------------------- | ---------------------------------------------------------------------------------- |
| `src/config/`       | Read and validate the local application environment without logging values.        |
| `src/experiments/`  | Experiment record model, independent of orchestration and transport.               |
| `src/storage/`      | Local SQLite persistence via Node's built-in driver.                               |
| `src/agents/`       | Reserved for future Omega agent definitions.                                       |
| `src/runner/`       | Reserved for a future execution and isolation boundary.                            |
| `src/integrations/` | Reserved for future adapters; no external calls in Phase 1.                        |
| `src/reports/`      | Reserved for future evidence and morning reports.                                  |
| `tests/`            | Local configuration, on-disk SQLite persistence, and Omega package-loading checks. |
| `runs/`             | Local run artifacts, with an allowlist for reviewed evidence.                      |

The experiment database is not an Omega checkpoint store. No job scheduler, resumable workflow, Docker runner, CI analysis, or dashboard is implemented here. When the first workflow is added, use a small owned fixture and define what counts as independently verified evidence before expanding the scope.
