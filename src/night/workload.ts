import {
  byCodeUnit,
  type FileResult,
  type JobSpec,
  type Observation,
  type Stage,
} from './logic.js';

export const latestVersion = 'v4.4.0';

export type Pair = {
  version: string;
  sha: string;
  node: string;
  nodeImage: string;
};
export type PairEvidence = Pair & {
  status: 'pending' | 'supported' | 'unsupported';
  reason?: string;
  command?: string[];
};
export type Finding = {
  file: string;
  zone: string;
  classifications: string[];
  failures: {
    version: string;
    nodeImage: string;
    stage: Stage;
    confirmation: string;
  }[];
};

export function pairJobs(
  pair: Pair,
  stage: Stage,
  zones: string[],
  limit?: number,
): JobSpec[] {
  return [...new Set(zones)]
    .sort(byCodeUnit)
    .slice(0, limit)
    .map((tz) => ({
      stage,
      version: pair.version,
      environment: { tz, nodeImage: pair.nodeImage },
      repeat: 0,
    }));
}

type Sample = {
  version: string;
  nodeImage: string;
  stage: Stage;
  runs: Map<number, FileResult['status']>;
};
type FileEvidence = {
  file: string;
  zone: string;
  samples: Map<string, Sample>;
};

export const findingKey = (file: string, zone: string) =>
  JSON.stringify([file, zone]);

function indexEvidence(
  observations: Iterable<Observation>,
  failures?: ReadonlySet<string>,
) {
  const evidence = new Map<string, FileEvidence>();
  for (const { stage, version, environment, repeat, outcome } of observations) {
    const { tz, nodeImage } = environment;
    const key = JSON.stringify([stage, version, nodeImage]);
    for (const { file, status } of outcome.files) {
      const location = findingKey(file, tz);
      if (failures && !failures.has(location)) continue;
      const record = evidence.get(location) ?? {
        file,
        zone: tz,
        samples: new Map<string, Sample>(),
      };
      const sample = record.samples.get(key) ?? {
        version,
        nodeImage,
        stage,
        runs: new Map<number, FileResult['status']>(),
      };
      sample.runs.set(repeat, status);
      record.samples.set(key, sample);
      evidence.set(location, record);
    }
  }
  return evidence.values();
}

function confirmation({ runs }: Sample) {
  if (runs.get(1) === 'pass' || runs.get(2) === 'pass') return 'flaky';
  return runs.get(1) === 'fail' && runs.get(2) === 'fail'
    ? 'stable'
    : 'unconfirmed';
}

function newer(candidate: string, older: string) {
  return candidate.localeCompare(older, 'en', { numeric: true }) > 0;
}

function classify(samples: Sample[], failed: Sample[]) {
  const passes = samples.filter(({ runs }) => runs.get(0) === 'pass');
  const labels = [];
  if (failed.some(({ version }) => version === latestVersion))
    labels.push('still_failing_latest');
  if (
    failed.some((f) =>
      passes.some(
        (p) =>
          p.stage === f.stage &&
          p.nodeImage === f.nodeImage &&
          newer(p.version, f.version),
      ),
    )
  )
    labels.push('candidate_regression');
  if (
    failed.some((f) =>
      passes.some(
        (p) =>
          p.stage === f.stage &&
          p.version === f.version &&
          p.nodeImage !== f.nodeImage,
      ),
    )
  )
    labels.push('brittle_or_drift');
  if (failed.some((f) => confirmation(f) === 'flaky')) labels.push('flaky');
  return labels;
}

export function classifyFindings(
  observations: Iterable<Observation>,
  failures?: ReadonlySet<string>,
): Finding[] {
  const findings = [];
  for (const { file, zone, samples } of indexEvidence(observations, failures)) {
    const compared = [...samples.values()];
    const failed = compared.filter(({ runs }) => runs.get(0) === 'fail');
    if (!failed.length) continue;
    findings.push({
      file,
      zone,
      classifications: classify(compared, failed),
      failures: failed.map((sample) => ({
        version: sample.version,
        nodeImage: sample.nodeImage,
        stage: sample.stage,
        confirmation: confirmation(sample),
      })),
    });
  }
  return findings.sort(
    (a, b) =>
      Number(b.classifications.includes('still_failing_latest')) -
        Number(a.classifications.includes('still_failing_latest')) ||
      a.file.localeCompare(b.file) ||
      a.zone.localeCompare(b.zone),
  );
}

export function plannerDue(
  now: number,
  last: number,
  minutes: number,
): boolean {
  return now - last >= minutes * 60_000;
}

export function reporterCommands(files: string[], major: number): string[][] {
  const command = [
    'node_modules/.bin/vitest',
    'run',
    '--reporter=json',
    '--outputFile=/out/report.json',
    ...(major >= 1 ? ['--maxWorkers=2'] : []),
  ];
  return [
    command,
    ...files
      .filter(
        (file) =>
          /^vitest[.\w-]*\.config\.(?:[cm]?[jt]s)$/u.test(file) &&
          !/^vitest\.config\./u.test(file),
      )
      .map((file) => [...command, '--config', file]),
  ];
}
