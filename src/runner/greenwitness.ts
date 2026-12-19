import { randomUUID } from 'node:crypto';
import {
  lstatSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { conditions } from '../agents/verifier-verdict.js';
import { loadLocalEnv } from '../config/environment.js';
import {
  defaultRunLimits,
  exceeded,
  parseRunLimits,
  type BudgetUsage,
  type RunLimits,
} from '../config/run-budget.js';
import { ExperimentStore } from '../storage/experiment-store.js';
import { openStateLock, stateRoot } from './baseline-state.js';
import { rerunVerification } from './phase7-verification.js';
import type { Phase7State } from './phase7-state.js';
import { runPhase7 } from './phase7-workflow.js';
import { localReplayInputs, processExecutor } from './replay.js';
import type { Execute } from './replay-engine.js';
import { replayTarget, sanitizeOutput } from './replay-target.js';
import { checkpointedInvestigatorDecision } from './tirion-replay.js';

export interface Phase7Command {
  resume?: string;
  fromReplay?: string;
}
type VerifyPatchCommand = { verifyPatch: string };
type GreenwitnessCommand = Phase7Command | VerifyPatchCommand;
interface LocalRunOptions {
  root: string;
  home: string;
  execute: Execute;
  onStart: (id: string) => void;
  command: Phase7Command;
  limits?: RunLimits;
  now?: () => number;
}

function parse(args: string[]): GreenwitnessCommand | undefined {
  if (args[0] === '--verify-patch' && args.length === 2) {
    const id = z.uuid().safeParse(args[1]);
    if (id.success) return { verifyPatch: id.data };
  }
  if (args[0] !== '--target' || args[1] !== replayTarget.id) return;
  if (args.length === 2) return {};
  if (args.length !== 4) return;
  const id = z.uuid().safeParse(args[3]);
  if (!id.success) return;
  if (args[2] === '--resume') return { resume: id.data };
  if (args[2] === '--from-replay') return { fromReplay: id.data };
}

function writeArtifacts(
  root: string,
  id: string,
  state: Phase7State,
  budget: BudgetUsage,
) {
  const artifacts = stateRoot(join(root, 'runs', 'sanitized'), true);
  const temporary = mkdtempSync(join(artifacts, '.phase7-'));
  const write = (file: string, data: string) => {
    const tmp = join(temporary, file);
    writeFileSync(tmp, data, { flag: 'wx', mode: 0o600 });
    renameSync(tmp, join(artifacts, file));
    return `runs/sanitized/${file}`;
  };
  try {
    const rounds = state.rounds.map(({ candidate, verification }, index) => ({
      files: candidate.files,
      verification,
      patchPath: write(`phase7-${id}-${index + 1}.patch`, candidate.patch),
    }));
    return write(
      `phase7-${id}.json`,
      `${JSON.stringify({ ...state, id, rounds, budget }, null, 2)}\n`,
    );
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

async function runLocked(
  options: LocalRunOptions,
  id: string,
  local: string,
  directory: string,
) {
  const {
    root,
    home,
    execute,
    onStart,
    command,
    limits = defaultRunLimits,
    now = Date.now,
  } = options;
  const inputs = localReplayInputs(root, home, execute, id);
  let experiments: ExperimentStore | undefined;
  try {
    experiments = new ExperimentStore(join(local, 'experiments.sqlite'));
    const evidence = experiments.phase7();
    if (!command.resume) evidence.start(id, now(), limits, command.fromReplay);
    const { sourceReplay } = evidence.run(id);
    const reuseDecision = sourceReplay
      ? async () => {
          const source = stateRoot(join(local, 'tirion-replay', sourceReplay));
          const checkpoint = join(source, 'checkpoints.sqlite');
          if (!lstatSync(checkpoint, { throwIfNoEntry: false })?.isFile())
            throw new Error('Missing Phase 6C checkpoint.');
          return checkpointedInvestigatorDecision(checkpoint, sourceReplay);
        }
      : undefined;
    onStart(id);
    const replayEvidence = experiments.replays();
    let summary = await runPhase7({
      ...inputs,
      checkpointPath: join(directory, 'checkpoints.sqlite'),
      resume: Boolean(command.resume),
      save: (run) => replayEvidence.save(id, replayTarget.id, run),
      evidence,
      now,
      ...(reuseDecision ? { reuseDecision } : {}),
    });
    evidence.finish(id, now());
    const budget = evidence.usage(id, now());
    const reason = exceeded(budget);
    if (reason && summary.status !== 'budget_exceeded')
      summary = {
        ...summary,
        status: 'budget_exceeded',
        reason,
        route: 'report',
      };
    return { summary, budget, path: writeArtifacts(root, id, summary, budget) };
  } finally {
    try {
      experiments?.close();
    } finally {
      rmSync(inputs.workspace, { recursive: true, force: true });
    }
  }
}

export async function localPhase7(options: LocalRunOptions) {
  const { root, command } = options;
  const id = command.resume ? z.uuid().parse(command.resume) : randomUUID();
  const local = stateRoot(join(root, '.local'), true);
  const directory = stateRoot(join(local, 'phase7', id), !command.resume);
  const lock = openStateLock(directory, 'execution-lock.sqlite');
  try {
    lock.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE');
    return await runLocked(options, id, local, directory);
  } finally {
    lock.close();
  }
}

function print(
  state: Phase7State,
  budget: BudgetUsage,
  path: string,
  out: (message: string) => void,
) {
  out(`AI zones: ${state.decision?.timeZones.join(', ') ?? 'not available'}`);
  out('Replay matrix: Tag | Time zone | Pass | Fail | Inconclusive');
  if (!state.replay) out('Not run');
  for (const cell of state.replay?.matrix ?? [])
    out(
      `${state.replay?.target.versions[cell.version].tag} | ${cell.tz} | ${cell.pass} | ${cell.fail} | ${cell.inconclusive}`,
    );
  out('Patch summary: File | Added | Removed');
  if (!state.rounds.length) out('No candidate');
  for (const [index, round] of state.rounds.entries()) {
    out(`Attempt ${index + 1}`);
    for (const file of round.candidate.files)
      out(`${file.path} | ${file.added} | ${file.removed}`);
  }
  out('Verifier: Condition | Repeat 1 | Repeat 2 | Repeat 3');
  for (const [index, round] of state.rounds.entries()) {
    out(`Attempt ${index + 1}`);
    for (const label of conditions)
      out(
        `${label} | ${[0, 1, 2].map((repeat) => round.verification?.runs[label][repeat]?.status ?? 'not run').join(' | ')}`,
      );
  }
  if (!state.rounds.length) out('Not run');
  out(`Verdict: ${state.status} (${state.reason})`);
  out(
    `Budget usage: ${budget.calls}/${budget.limits.calls} Tirion calls | ${budget.inputTokens}/${budget.limits.inputTokens} input tokens | ${(budget.wallMs / 60_000).toFixed(2)}/${budget.limits.wallMs / 60_000} min`,
  );
  out(`Sanitized evidence: ${path}`);
}

export async function localGreenwitness(
  options: Omit<LocalRunOptions, 'command'> & { command: GreenwitnessCommand },
) {
  const { command } = options;
  if ('verifyPatch' in command)
    return rerunVerification(options, command.verifyPatch);
  return localPhase7({ ...options, command });
}

export async function greenwitnessCli(
  args: string[],
  run: (command: GreenwitnessCommand) => ReturnType<typeof localGreenwitness>,
  out: (message: string) => void,
  error: (message: string) => void,
  redactions: string[],
) {
  const command = parse(args);
  if (!command) {
    error(
      'Usage: npm run greenwitness -- --target date-fns-isoweek [--resume <run-id> | --from-replay <replay-id>] OR npm run greenwitness -- --verify-patch <phase7-run-id>',
    );
    return 2;
  }
  try {
    const result = await run(command);
    if ('verification' in result) {
      out(
        `Verifier-only run: ${result.id} (Phase 7 run ${result.sourceRunId}, attempt ${result.iteration})`,
      );
      out('Verifier: Condition | Repeat 1 | Repeat 2 | Repeat 3');
      for (const label of conditions)
        out(
          `${label} | ${[0, 1, 2].map((repeat) => result.verification.runs[label][repeat]?.status ?? 'not run').join(' | ')}`,
        );
      const { status, reason } = result.verification.verdict;
      out(`Verdict: ${status} (${reason})`);
      out(`Sanitized evidence: ${result.path}`);
      return status === 'accepted' ? 0 : 1;
    }
    print(result.summary, result.budget, result.path, out);
    return result.summary.status === 'accepted' ? 0 : 1;
  } catch (cause) {
    error(
      `GreenWitness: ${sanitizeOutput(cause instanceof Error ? cause.message : 'Unexpected failure.', redactions).join(' ')}`,
    );
    return 1;
  }
}

if (import.meta.main) {
  const root = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
  const home = realpathSync(homedir());
  process.exitCode = await greenwitnessCli(
    process.argv.slice(2),
    async (command) => {
      loadLocalEnv();
      return localGreenwitness({
        root,
        home,
        command,
        execute: processExecutor(home),
        ...('verifyPatch' in command
          ? {}
          : { limits: parseRunLimits(process.env) }),
        onStart: (id) => console.error(`GreenWitness run: ${id}`),
      });
    },
    console.log,
    console.error,
    [root, home],
  );
}
