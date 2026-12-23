import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { byCodeUnit } from '../night/logic.js';
import { gitExecutable } from '../runner/toolchain.js';
import {
  buildReport,
  redact,
  type NamedInput,
  type NightInput,
} from './calculations.js';
import { headline, renderHtml, renderMarkdown } from './render.js';
import { evidenceFiles, type Evidence } from './report-story.js';

function mergedPrs(root: string) {
  let executable: string;
  try {
    executable = gitExecutable();
  } catch {
    return [];
  }
  const history = spawnSync(
    executable,
    ['log', '--format=%s', '--branches', 'HEAD'],
    {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  if (history.status !== 0) return [];
  return history.stdout.split('\n').flatMap((subject) => {
    const pr = Number(subject.match(/\(#(\d+)\)$/u)?.[1]);
    return Number.isSafeInteger(pr) && pr > 0 ? [pr] : [];
  });
}

const usage =
  'Usage: npm run report -- --night <id> [--earlier <id>...] [--nightcrew <run-id>...]';
function argsFor(args: string[]) {
  let night: string | undefined;
  const earlier = new Set<string>();
  const crew = new Set<string>();
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i];
    const id = args[i + 1];
    if (!id || !/^[a-z0-9][a-z0-9-]{0,127}$/iu.test(id)) return undefined;
    if (flag === '--night' && night === undefined) night = id;
    else if (flag === '--earlier') earlier.add(id);
    else if (flag === '--nightcrew') crew.add(id);
    else return undefined;
  }
  return night
    ? {
        night,
        earlier: [...earlier].filter((id) => id !== night),
        crew: [...crew],
      }
    : undefined;
}

function optional<T>(read: () => T) {
  try {
    return read();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}
const json = (path: string): unknown =>
  optional(() => JSON.parse(readFileSync(path, 'utf8')) as unknown);
const jsonl = (path: string): unknown[] | undefined =>
  optional(() =>
    readFileSync(path, 'utf8')
      .split('\n')
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as unknown),
  );
const list = (path: string) =>
  optional(() =>
    readdirSync(path, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map(({ name }) => name)
      .sort(byCodeUnit),
  );

function loadNight(runs: string, id: string): NightInput {
  const dir = join(runs, 'nights', id);
  const summary = json(join(dir, 'summary.json'));
  const events = jsonl(join(dir, 'timeline.jsonl'));
  const jobs = list(join(dir, 'jobs'))
    ?.filter((file) => file.endsWith('.json'))
    .map((file) => ({
      path: `jobs/${file}`,
      value: json(join(dir, 'jobs', file)),
    }));
  return { id, summary, ...(events && { events }), ...(jobs && { jobs }) };
}

export function reportCli(
  args: string[],
  root = process.cwd(),
  out = console.log,
  err = console.error,
) {
  const options = argsFor(args);
  if (!options) {
    err(usage);
    return 2;
  }
  try {
    const runs = join(root, 'runs');
    const sanitized = join(runs, 'sanitized');
    const main = loadNight(runs, options.night);
    if (
      main.summary === undefined &&
      main.events === undefined &&
      main.jobs === undefined
    ) {
      err('No local artifacts found for the requested night.');
      return 1;
    }
    const earlier = options.earlier.map((id) => loadNight(runs, id));
    const crew: NamedInput[] = options.crew.map((id) => {
      const log = jsonl(join(sanitized, `nightcrew-${id}.jsonl`));
      return {
        id,
        value: json(join(sanitized, `nightcrew-${id}.json`)),
        ...(log && { log }),
      };
    });
    const phase7 = (list(sanitized) ?? [])
      .filter((file) => /^phase7-[a-z0-9-]+\.json$/iu.test(file))
      .map((file) => ({
        id: file.slice(7, -5),
        value: json(join(sanitized, file)),
      }));
    const homes = [homedir()];
    const report = buildReport(main, earlier, crew, phase7, mergedPrs(root));
    const safe = redact(report, homes) as typeof report;
    const dir = join(runs, 'report');
    mkdirSync(dir, { recursive: true });
    mkdirSync(sanitized, { recursive: true });
    for (const {
      evidence,
      id,
      status,
      reason,
      start,
      finished,
      last,
      best,
      counts,
      planner,
      pairs,
      restartDetails,
      outsideTimeline,
    } of [safe.main, ...safe.earlier]) {
      const summary = {
        id,
        status,
        reason,
        start,
        finished,
        last,
        best,
        counts,
        planner,
        pairs,
        restartDetails,
        outsideTimeline,
        timelineAvailable: evidence.timeline !== undefined,
        jobsAvailable: evidence.jobs !== undefined,
      };
      const prefix = join(sanitized, `night-${id}`);
      const encodeLines = (rows: unknown[] | undefined) =>
        rows?.map((entry) => `${JSON.stringify(entry)}\n`).join('') ?? '';
      writeFileSync(`${prefix}-timeline.jsonl`, encodeLines(evidence.timeline));
      writeFileSync(`${prefix}-jobs.jsonl`, encodeLines(evidence.jobs));
      writeFileSync(`${prefix}-summary.json`, `${JSON.stringify(summary)}\n`);
    }
    const evidence: Evidence[] = evidenceFiles(safe).map((entry) => {
      const file = optional(() => statSync(join(sanitized, entry.name)));
      const availability = !file?.isFile()
        ? 'missing'
        : file.size
          ? 'available'
          : 'empty';
      return { ...entry, availability };
    });
    writeFileSync(join(dir, 'index.html'), renderHtml(safe, evidence));
    writeFileSync(
      join(dir, 'morning-report.md'),
      renderMarkdown(safe, evidence),
    );
    out(headline(safe));
    return 0;
  } catch {
    err(
      'Could not build the morning report. Check the local JSON, JSONL and output permissions.',
    );
    return 1;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  process.exitCode = reportCli(process.argv.slice(2));
}
