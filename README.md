# GreenWitness

**Your tests passed. What did they miss?**

GreenWitness is a WeMakeDevs Night Shift project built with Tirion. The goal is an overnight engineering team that can challenge passing CI and produce independently verified evidence of testing gaps. This repository currently contains **Phase 1 only**: strict TypeScript, validated local configuration, and persistent SQLite experiment storage.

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

Vitest is pinned to a 4.x release because the checked 5.x release does not declare support for Node 25. React, Vite, and Tailwind are installed for future development; there is no dashboard. Omega has a credential-free package import smoke test, but no agent workflow is configured or started.

## Security and SonarQube Cloud

Use `.env.example` for empty placeholders, never for real keys. `.env`, local state, checkpoints, raw logs, and coverage are ignored. Review manually sanitized evidence in `runs/sanitized/` before publishing it; the directory does not sanitize content automatically.

`sonar-project.properties` provides local analysis paths and points at the LCOV file. When a repository and SonarQube Cloud project exist, configure the real organization and project key, generate coverage before the CI-based scanner runs, and supply its token through CI secret storage. There is no remote, scanner workflow, authentication, or quality-gate result in Phase 1.

See [the module boundaries](docs/architecture.md), the [Night Shift challenge](https://www.wemakedevs.org/hackathons/nightshift), [Omega](https://github.com/future-agi/omega), [Tirion](https://www.tirioncode.com/docs/), and the [SonarQube Cloud LCOV guide](https://docs.sonarsource.com/sonarqube-cloud/analyzing-source-code/test-coverage/javascript-typescript-test-coverage).
