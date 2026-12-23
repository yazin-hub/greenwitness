import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { SubagentRunParent } from '@future-agi/omega-core';
import { z } from 'zod';
import { BudgetExceeded } from '../config/run-budget.js';
import { parseJson } from '../night/logic.js';
import {
  crewAgent,
  crewCommand,
  crewEnvironment,
  githubEnvironment,
  isolatedGitEnvironment,
  type CrewAgent,
  type CrewCommand,
} from './nightcrew-process.js';
import { redactReplayText, sanitizeOutput } from './replay-target.js';

const project = 'yazin-hub_greenwitness';
const repository = 'yazin-hub/greenwitness';
const remote = `https://github.com/${repository}.git`;
const checkName = 'SonarQube Cloud Quality Gate';
const sha = z.string().regex(/^[0-9a-f]{40}$/u);
const count = z.number().int().nonnegative();
const sourcePath = /^src\/(?:[\w.-]+\/)*[\w.-]+$/u;
const safePath = (file: string) =>
  !file.split('/').some((part) => part === '.' || part === '..');
const issue = z.object({
  key: z.string().regex(/^[\w-]+$/u),
  rule: z.string().regex(/^[\w.-]+:[\w.-]+$/u),
  component: z.string(),
  line: z.number().int().positive().optional(),
  message: z.string().max(10_000),
  severity: z.string(),
  status: z.string(),
  type: z.string(),
});
const issuePage = z.object({
  paging: z.object({ total: count }),
  issues: z.array(issue),
});
export type CrewIssue = Pick<
  z.infer<typeof issue>,
  'key' | 'rule' | 'message'
> & { file: string; line: number | null };

export function selectIssue(issues: z.infer<typeof issue>[]): CrewIssue | null {
  const candidates = issues.flatMap((entry) => {
    const prefix = `${project}:`;
    const file = entry.component.slice(prefix.length);
    if (
      !entry.component.startsWith(prefix) ||
      !sourcePath.test(file) ||
      !safePath(file) ||
      entry.type !== 'CODE_SMELL' ||
      entry.status !== 'OPEN' ||
      !['MINOR', 'MAJOR', 'INFO'].includes(entry.severity)
    )
      return [];
    return [
      {
        key: entry.key,
        rule: entry.rule,
        file,
        line: entry.line ?? null,
        message: entry.message,
      },
    ];
  });
  return (
    candidates.sort((a, b) =>
      a.key < b.key ? -1 : Number(a.key > b.key),
    )[0] ?? null
  );
}

export function allowedDiff(file: string, numstat: string, diff: string) {
  let lines = 0;
  let touchesIssue = false;
  for (const row of numstat.split('\0').filter(Boolean)) {
    const match = /^(\d+)\t(\d+)\t([\w./-]+)$/u.exec(row);
    if (!match) return false;
    const path = match[3]!;
    if (!safePath(path) || (path !== file && !path.startsWith('tests/')))
      return false;
    touchesIssue ||= path === file;
    lines += Number(match[1]) + Number(match[2]);
  }
  return (
    touchesIssue &&
    lines > 0 &&
    lines <= 80 &&
    !diff.split(/^diff --git /mu).some((part) => {
      const hunk = part.indexOf('\n@@ ');
      return (
        hunk !== -1 &&
        /^\+.*(?:eslint-disable|nosonar)/imu.test(part.slice(hunk))
      );
    }) &&
    !/^(?:old mode |new mode |new file mode (?!100644$)|deleted file mode (?!100644$)|GIT binary patch|Binary files )/mu.test(
      diff,
    )
  );
}

export const zones = [
  'UTC',
  'America/New_York',
  'Asia/Kolkata',
  'Pacific/Chatham',
];
const vitestReport = z.object({ numPassedTests: count, numFailedTests: count });
const receiptSchema = z.object({
  completed: z.boolean(),
  sessionId: z.string().nullable(),
  inputTokens: count.nullable(),
  outputTokens: count.nullable(),
  exitClassification: z.string().max(300).optional(),
  error: z.string().max(300).optional(),
});
const candidate = z.object({ commit: sha, diff: z.string() });
const editJournal = z.object({
  base: sha,
  receipt: receiptSchema.optional(),
  finalText: z.string().max(300).optional(),
  candidate: candidate.optional(),
});
const prSchema = z.array(
  z.object({ number: z.number().int().positive(), state: z.string() }),
);
const githubChecks = z.object({
  check_runs: z.array(
    z.object({
      id: z.number().int(),
      name: z.string(),
      head_sha: sha,
      status: z.string(),
      conclusion: z.string().nullable(),
    }),
  ),
});
const sonarGate = z.object({
  projectStatus: z.object({
    status: z.enum(['OK', 'ERROR', 'WARN', 'NONE']),
    conditions: z
      .array(
        z.object({
          metricKey: z.string(),
          status: z.string(),
          actualValue: z.string().optional(),
          errorThreshold: z.string().optional(),
        }),
      )
      .optional(),
  }),
});

export class CrewError extends Error {}
export interface CrewRuntime {
  id: string;
  home: string;
  root: string;
  directory: string;
  deadline: number;
  now: () => number;
  command?: CrewCommand;
  agent?: CrewAgent;
  fetch?: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  event: (step: string, detail: object) => void;
}

export function saveCrewJson(path: string, value: unknown) {
  const temp = `${path}.tmp`;
  writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', {
    mode: 0o600,
    flush: true,
  });
  renameSync(temp, path);
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8'));
}

export function crewSteps(options: CrewRuntime) {
  const { directory, home, now, deadline, event } = options;
  const editor = join(directory, 'editor');
  const repo = join(editor, 'repo');
  const gitDir = join(directory, 'edit.git');
  const cleanHome = join(directory, 'process-home');
  mkdirSync(cleanHome, { recursive: true, mode: 0o700 });
  const branch = `nightcrew/${options.id}`;
  const ref = `refs/heads/${branch}`;
  const sanitize = (text: string) => {
    for (const [key, value] of Object.entries(process.env))
      if (
        value &&
        value.length >= 4 &&
        /token|secret|password|passwd|credential|api_?key/iu.test(key)
      )
        text = text.replaceAll(value, '[redacted]');
    return redactReplayText(text, [directory, home, options.root]).replaceAll(
      /\bsqu_[\w-]+\b/gu,
      '[redacted]',
    );
  };
  const remaining = (cap = Infinity) => {
    const ms = deadline - now();
    if (ms <= 0) throw new BudgetExceeded('wall_clock');
    return Math.max(1, Math.min(ms, cap));
  };
  const gitEnv = { ...crewEnvironment(cleanHome), ...isolatedGitEnvironment };
  const run = (
    program: Parameters<CrewCommand>[0],
    args: string[],
    cwd: string,
    env: NodeJS.ProcessEnv,
    cap?: number,
  ) =>
    (options.command ?? crewCommand)(program, args, {
      cwd,
      env,
      timeoutMs: remaining(cap),
    });
  const success = (result: Awaited<ReturnType<CrewCommand>>) =>
    result.exitCode === 0 && !result.failure;
  const checked = async (
    program: Parameters<CrewCommand>[0],
    args: string[],
    cwd: string,
    env: NodeJS.ProcessEnv,
    cap?: number,
  ) => {
    const result = await run(program, args, cwd, env, cap);
    if (!success(result)) throw new CrewError(`${program} ${args[0]} failed`);
    return result.stdout;
  };
  const gitArgs = ['-c', 'core.hooksPath=/dev/null'];
  const git = (...args: string[]) =>
    checked(
      'git',
      [
        ...gitArgs,
        '-C',
        repo,
        '--git-dir',
        gitDir,
        '--work-tree',
        repo,
        ...args,
      ],
      directory,
      gitEnv,
    );
  const npm = (args: string[], cwd: string, tz = 'UTC') =>
    run('npm', args, cwd, { ...crewEnvironment(cleanHome), TZ: tz });
  const gh = (args: string[], cap?: number) =>
    run('gh', args, directory, githubEnvironment(home), cap);
  const diagnostics = (result: Awaited<ReturnType<CrewCommand>>) =>
    sanitizeOutput(
      sanitize(
        `${result.failure ?? ''}\n${result.outputTail ?? result.stdout}`,
      ),
      [],
      30,
    );
  async function sonar(
    path: string,
    query: Record<string, string>,
    cap = 30_000,
  ) {
    const url = new URL(path, 'https://sonarcloud.io');
    url.search = new URLSearchParams(query).toString();
    const response = await (options.fetch ?? fetch)(url, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(remaining(cap)),
    });
    if (!response.ok)
      throw new CrewError(
        `SonarCloud ${path} returned HTTP ${response.status}`,
      );
    return (await response.json()) as unknown;
  }
  async function scout() {
    const issues: z.infer<typeof issue>[] = [];
    for (let p = 1; p <= 20; p++) {
      const page = issuePage.parse(
        await sonar('/api/issues/search', {
          componentKeys: project,
          resolved: 'false',
          branch: 'main',
          types: 'CODE_SMELL',
          severities: 'MINOR,MAJOR,INFO',
          p: String(p),
          ps: '500',
        }),
      );
      issues.push(...page.issues);
      if (p * 500 >= page.paging.total) {
        const selected = selectIssue(issues);
        return selected && { ...selected, message: sanitize(selected.message) };
      }
    }
    throw new CrewError('SonarCloud issue search exceeded its page limit');
  }
  async function install(cwd: string) {
    const result = await npm(
      ['ci', '--ignore-scripts', '--no-audit', '--no-fund'],
      cwd,
    );
    if (!success(result)) {
      event('npm_ci', { output: diagnostics(result) });
      throw new CrewError('npm ci failed');
    }
  }
  async function prepare() {
    const marker = join(directory, 'baseline.json');
    if (existsSync(marker)) return sha.parse(readJson(marker));
    rmSync(editor, { recursive: true, force: true });
    rmSync(gitDir, { recursive: true, force: true });
    mkdirSync(editor, { mode: 0o700 });
    await checked(
      'git',
      [
        ...gitArgs,
        'clone',
        '--template=',
        '--single-branch',
        '--branch',
        'main',
        '--separate-git-dir',
        gitDir,
        '--',
        remote,
        repo,
      ],
      directory,
      gitEnv,
    );
    await git('remote', 'remove', 'origin');
    await install(repo);
    const baseline = sha.parse((await git('rev-parse', 'HEAD')).trim());
    saveCrewJson(marker, baseline);
    return baseline;
  }
  async function edit(
    selected: CrewIssue,
    attempt: 1 | 2,
    parent: SubagentRunParent,
    previous?: { commit: string; feedback: string[] },
  ) {
    const baseline = await prepare();
    const base = previous?.commit ?? baseline;
    const path = join(directory, `edit-${attempt}.json`);
    const resumed = existsSync(path);
    const record: z.infer<typeof editJournal> = resumed
      ? editJournal.parse(readJson(path))
      : { base };
    const head = () => git('rev-parse', 'HEAD').then((value) => value.trim());
    const current = await head();
    if (
      record.base !== base ||
      (current !== base && current !== record.candidate?.commit)
    )
      throw new CrewError('Unexpected editor HEAD');
    if (!record.receipt) {
      if (resumed)
        throw new CrewError(
          'Tirion was reserved before interruption; refusing to replay it',
        );
      const timeoutMs = remaining(30 * 60_000);
      saveCrewJson(path, record);
      const result = await (options.agent ?? crewAgent)({
        root: editor,
        home,
        gitDir,
        timeoutMs,
        attempt,
        parent,
        data: { issue: selected, feedback: previous?.feedback },
      });
      const { exitClassification, error, finalText, ...receipt } = result;
      const excerpt = (text: string | undefined) =>
        text === undefined ? undefined : sanitize(text).slice(0, 300);
      record.receipt = {
        ...receipt,
        sessionId: receipt.sessionId && sanitize(receipt.sessionId),
        ...(!receipt.completed
          ? {
              exitClassification: excerpt(exitClassification),
              error: excerpt(error),
            }
          : {}),
      };
      // Keep the excerpt across interruption so a no-op can still be diagnosed on resume.
      if (receipt.completed && finalText !== undefined)
        record.finalText = excerpt(finalText);
      saveCrewJson(path, record);
    }
    event('tirion', { attempt, ...record.receipt, reused: resumed });
    if (!record.receipt.completed)
      throw new CrewError('Tirion did not complete');
    if (!record.candidate) {
      if ((await head()) !== base) throw new CrewError('Tirion changed HEAD');
      await git('add', '--all', '--', '.');
      const diffFlags = [
        '--cached',
        '--no-renames',
        '--no-ext-diff',
        '--no-textconv',
        '--no-color',
      ];
      const changes = await git('diff', ...diffFlags, base, '--');
      if (changes === '') {
        event('tirion_no_change', {
          attempt,
          finalText: record.finalText ?? null,
        });
        throw new CrewError('Tirion made no change');
      }
      const diff =
        base === baseline
          ? changes
          : await git('diff', ...diffFlags, baseline, '--');
      const stats = await git(
        'diff',
        ...diffFlags,
        '--numstat',
        '-z',
        baseline,
        '--',
      );
      if (!allowedDiff(selected.file, stats, diff))
        throw new CrewError('Candidate diff rejected');
      const tree = sha.parse((await git('write-tree')).trim());
      const commit = sha.parse(
        (
          await git(
            '-c',
            'user.name=GreenWitness Night Crew',
            '-c',
            'user.email=nightcrew@localhost',
            'commit-tree',
            tree,
            '-p',
            base,
            '-m',
            `Fix Sonar issue ${selected.key}`,
          )
        ).trim(),
      );
      record.candidate = { commit, diff: sanitize(diff) };
      delete record.finalText;
      saveCrewJson(path, record);
    }
    if ((await head()) === base)
      await git('update-ref', 'HEAD', record.candidate.commit, base);
    const { completed, sessionId, inputTokens, outputTokens } = record.receipt;
    return {
      ...record.candidate,
      tirion: { completed, sessionId, inputTokens, outputTokens },
    };
  }

  async function witness(commit: string) {
    const work = join(directory, 'witness');
    rmSync(work, { recursive: true, force: true });
    await checked(
      'git',
      [
        ...gitArgs,
        'clone',
        '--template=',
        '--no-hardlinks',
        '--no-checkout',
        '--',
        gitDir,
        work,
      ],
      directory,
      gitEnv,
    );
    await checked(
      'git',
      [...gitArgs, 'checkout', '--detach', sha.parse(commit)],
      work,
      gitEnv,
    );
    await install(work);
    const checks = [];
    for (const script of ['typecheck', 'lint', 'format:check']) {
      const result = await npm(['run', script], work);
      checks.push({
        script,
        passed: success(result),
        output: success(result) ? [] : diagnostics(result),
      });
    }
    const matrix = [];
    for (const [index, zone] of zones.entries()) {
      const report = join(work, `nightcrew-vitest-${index}.json`);
      rmSync(report, { force: true });
      const result = await npm(
        [
          'test',
          '--',
          '--reporter=default',
          '--reporter=json',
          '--outputFile.json',
          report,
        ],
        work,
        zone,
      );
      const parsed = existsSync(report)
        ? vitestReport.safeParse(parseJson(readFileSync(report, 'utf8'))).data
        : undefined;
      const passed = parsed?.numPassedTests ?? 0;
      const failed = parsed?.numFailedTests ?? 0;
      const ok = success(result) && passed > 0 && failed === 0;
      matrix.push({
        zone,
        passed,
        failed,
        ok,
        output: ok ? [] : diagnostics(result),
      });
    }
    return {
      passed:
        checks.every((check) => check.passed) &&
        matrix.every((zone) => zone.ok),
      checks,
      matrix,
    };
  }

  async function publish(
    commit: string,
    previous?: { commit: string; pr: number },
  ) {
    const remoteHead = (
      await checked(
        'git',
        [...gitArgs, 'ls-remote', '--heads', '--', remote, ref],
        directory,
        gitEnv,
      )
    ).trim();
    if (remoteHead !== `${commit}\t${ref}`) {
      if (remoteHead !== (previous ? `${previous.commit}\t${ref}` : ''))
        throw new CrewError('Unexpected remote branch tip');
      const auth = await gh(['auth', 'token', '--hostname', 'github.com']);
      const token = auth.stdout.trim();
      if (!success(auth) || !/^[\w-]+$/u.test(token))
        throw new CrewError('GitHub authentication unavailable');
      const header = `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;
      await checked(
        'git',
        [
          ...gitArgs,
          '--git-dir',
          gitDir,
          'push',
          '--',
          remote,
          `${sha.parse(commit)}:${ref}`,
        ],
        directory,
        {
          ...gitEnv,
          GIT_CONFIG_COUNT: '1',
          GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
          GIT_CONFIG_VALUE_0: header,
        },
      );
    }
    const lookup = await gh([
      'api',
      '--method',
      'GET',
      `repos/${repository}/pulls`,
      '-f',
      'state=all',
      '-f',
      `head=yazin-hub:${branch}`,
      '-f',
      'base=main',
    ]);
    if (!success(lookup))
      throw new CrewError('GitHub pull request lookup failed');
    const existing = prSchema.parse(JSON.parse(lookup.stdout));
    if (existing.length) {
      if (
        existing.length !== 1 ||
        existing[0]?.state !== 'open' ||
        (previous && existing[0].number !== previous.pr)
      )
        throw new CrewError('Expected pull request is not uniquely open');
      return { pr: existing[0].number, commit };
    }
    const creation = join(directory, 'pr-create.json');
    if (previous || existsSync(creation))
      throw new CrewError(
        'Expected pull request is not visible; refusing to create another',
      );
    saveCrewJson(creation, { commit });
    const created = await gh([
      'pr',
      'create',
      '--repo',
      repository,
      '--head',
      `yazin-hub:${branch}`,
      '--base',
      'main',
      '--title',
      'Night Crew: fix one Sonar code smell',
      '--body',
      'Automated candidate. Do not merge until both gates pass and a human reviews it.',
    ]);
    if (!success(created))
      throw new CrewError('GitHub pull request creation failed');
    const url = new URL(created.stdout.trim());
    const match = new RegExp(`^/${repository}/pull/(\\d+)$`, 'u').exec(
      url.pathname,
    );
    if (url.origin !== 'https://github.com' || !match)
      throw new CrewError('Unexpected pull request URL');
    return { pr: z.number().int().positive().parse(Number(match[1])), commit };
  }

  async function gatekeeper(pr: number, commit: string) {
    const marker = join(directory, `gate-${sha.parse(commit)}.json`);
    const end = existsSync(marker)
      ? count.parse(readJson(marker))
      : now() + 20 * 60_000;
    saveCrewJson(marker, end);
    let lastGithub: string | null = null;
    let lastSonar: string | null = null;
    while (now() < end) {
      const github = await gh(
        [
          'api',
          '--method',
          'GET',
          `repos/${repository}/commits/${sha.parse(commit)}/check-runs`,
          '-f',
          `check_name=${checkName}`,
          '-f',
          'filter=latest',
          '-F',
          'per_page=100',
        ],
        Math.min(30_000, end - now()),
      );
      const named = success(github)
        ? githubChecks
            .parse(JSON.parse(github.stdout))
            .check_runs.filter((item) => item.name === checkName)
        : [];
      const matching = named
        .filter((item) => item.head_sha === commit)
        .sort((a, b) => b.id - a.id)[0];
      lastGithub = matching
        ? 'pending'
        : named.length
          ? 'wrong_commit'
          : success(github)
            ? 'missing'
            : 'unavailable';
      if (now() >= end) break;
      if (matching?.status === 'completed') {
        const githubStatus =
          matching.conclusion === 'success' ? 'success' : 'failure';
        // Don't use a Sonar status left over from an earlier PR analysis while this SHA is pending.
        let sonarStatus: z.infer<typeof sonarGate>['projectStatus'] | undefined;
        try {
          sonarStatus = sonarGate.parse(
            await sonar(
              '/api/qualitygates/project_status',
              { projectKey: project, pullRequest: String(pr) },
              Math.min(30_000, end - now()),
            ),
          ).projectStatus;
        } catch (error) {
          if (error instanceof BudgetExceeded) throw error;
        }
        if (now() >= end) break;
        lastGithub = githubStatus;
        lastSonar = sonarStatus?.status ?? null;
        const detail = {
          pr,
          commit,
          github: githubStatus,
          sonar: sonarStatus?.status ?? null,
          output:
            sonarStatus?.conditions
              ?.map((item) =>
                sanitize(
                  `${item.metricKey}: ${item.status} (${item.actualValue ?? '?'} / ${item.errorThreshold ?? '?'})`,
                ),
              )
              .slice(0, 20) ?? [],
        };
        if (
          githubStatus === 'failure' ||
          sonarStatus?.status === 'ERROR' ||
          sonarStatus?.status === 'WARN'
        )
          return { outcome: 'failed' as const, ...detail };
        if (sonarStatus?.status === 'OK')
          return { outcome: 'passed' as const, ...detail };
      }
      await options.sleep(remaining(Math.min(15_000, end - now())));
    }
    return {
      outcome: 'timeout' as const,
      pr,
      commit,
      github: lastGithub,
      sonar: lastSonar,
      output: [],
    };
  }
  return { scout, edit, witness, publish, gatekeeper, remaining };
}
