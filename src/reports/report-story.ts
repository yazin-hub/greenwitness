import {
  sixHours,
  stamp,
  versions,
  type Report,
  type ZoneStatus,
} from './calculations.js';

export const na = 'not available';
export const show = (value: string | number | undefined) => String(value ?? na);
const short = (id: string) => id.slice(0, 8);
export const duration = (ms: number | undefined) => {
  if (ms === undefined) return na;
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 3600)}h ${Math.floor(seconds / 60) % 60}m ${seconds % 60}s`;
};
function clocks(time: number | undefined) {
  if (time === undefined) return na;
  const format = (ms: number) =>
    new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
  return `${format(time + 330 * 60_000)} IST / ${format(time)} UTC`;
}

export const heroNote =
  'The same test ran on the same buggy date-fns release; only the clock’s location changed.';
export const workflowIntro =
  'Paste into .github/workflows/time-zones.yml in the date-fns checkout with the matching lockfile. UTC is the baseline; the other zones are ones where we saw the test fail.';
export const statuses: ZoneStatus[] = [
  'passed',
  'failed',
  'inconclusive',
  'not run',
];
export const versionLabel = (index: number) =>
  `${versions[index]} ${index === 0 ? 'buggy' : 'fixed'}`;
export function gridSummary(grid: Report['main']['grid'][number]) {
  if (!grid?.length) return 'No zone results saved.';
  const totals = statuses.map(
    (status) => grid.filter((row) => row.status === status).length,
  );
  return totals
    .flatMap((count, index) =>
      index < 2 || count ? `${count} ${statuses[index]}` : [],
    )
    .join(' · ');
}

export function story(report: Report) {
  const { main, earlier, crew, phase } = report;
  const { best, counts, planner, pairs } = main;
  const published = crew.findLast((run) => run.pr !== undefined);
  const needs = published?.merged
    ? published.gate1 === 'passed' && published.gate2 === 'passed'
      ? `Nothing. PR #${published.pr} passed both gates and a human merged it.`
      : `PR #${published.pr} was merged; both checks are not confirmed in the saved run.`
    : published
      ? `PR #${published.pr} is waiting for a human.`
      : 'No published PR was recorded.';
  const passed = published?.zones.filter(({ ok }) => ok === true).length ?? 0;
  const allPassed = !!published && passed === published.zones.length;
  const sonarPassed = published?.sonar === 'OK';
  const stages = published
    ? [
        {
          text: published.rule
            ? 'SonarQube found it'
            : 'SonarQube finding not recorded',
          ok: !!published.rule,
        },
        {
          text: published.diff
            ? 'Tirion fixed it'
            : 'Tirion’s edit not recorded',
          ok: !!published.diff,
        },
        {
          text: allPassed
            ? `${passed} time zones passed`
            : `${passed} of ${published.zones.length} time zones passed`,
          ok: allPassed,
        },
        {
          text: sonarPassed
            ? 'SonarQube passed'
            : 'SonarQube pass not recorded',
          ok: sonarPassed,
        },
        {
          text: published.merged ? 'A human merged it' : 'Waiting for a human',
          ok: published.merged,
        },
      ]
    : [];
  const otherRuns = crew.filter((run) => run !== published);
  const rehearsals = otherRuns
    .map(
      (run) =>
        `${short(run.id)}: ${run.failed ? 'stopped before completing' : run.rehearsal ? 'rehearsal only' : 'not shown in the published run above'}`,
    )
    .join(' · ');
  const first =
    earlier
      .filter((run) => run.start !== undefined)
      .sort((a, b) => a.start! - b.start!)[0] ?? earlier[0];
  const firstEnd = first?.finished ?? first?.last;
  const runMinutes =
    first?.start !== undefined &&
    firstEnd !== undefined &&
    firstEnd >= first.start
      ? Math.round((firstEnd - first.start) / 60_000)
      : undefined;
  const stoppedEdit = crew.find(
    (run) =>
      run.rehearsal &&
      run.failed &&
      /Tirion did not complete/iu.test(run.reason ?? ''),
  );
  const misses = phase.misses;
  const wrong = [
    {
      title: 'The first attempt stopped',
      text:
        first?.status === 'disk_low'
          ? `The disk was almost full, so the run stopped${runMinutes === undefined ? '' : ` after about ${runMinutes} minutes`}${first.counts.done === undefined ? '' : ` with ${first.counts.done} tests completed`}.`
          : 'No low-disk stop was recorded for the first attempt.',
    },
    {
      title: 'A rehearsal stalled',
      text: stoppedEdit
        ? `Night Crew rehearsal ${short(stoppedEdit.id)} stopped because Tirion did not complete.`
        : 'No rehearsal was recorded as stopping because Tirion did not complete.',
    },
    {
      title: 'Some AI suggestions missed the bug',
      text:
        misses === undefined
          ? 'There are no saved results for the suggested zones outside UTC.'
          : `${misses.length} AI-suggested ${misses.length === 1 ? 'zone did' : 'zones did'} not expose the bug, excluding UTC${misses.length ? `: ${misses.join(', ')}` : ''}.`,
    },
  ];
  const stats = [
    { label: 'Longest unattended period', value: duration(best?.ms) },
    { label: 'Tests completed', value: show(counts.done) },
    { label: 'Infrastructure failures', value: show(counts.infra) },
    { label: 'Planner decisions accepted', value: show(planner?.accepted) },
    ...(main.restartDetails.length || counts.restarts
      ? [
          {
            label: 'Finished jobs repeated after restart',
            value: main.restartDetails.length
              ? show(
                  main.restartDetails.reduce(
                    (sum, restart) => sum + restart.reran,
                    0,
                  ),
                )
              : na,
          },
        ]
      : []),
  ];
  const window = best
    ? `${clocks(best.start)} → ${clocks(best.end)}`
    : 'No continuous run time could be measured.';
  const limits = [
    'This is one known, already-fixed date-fns bug. The agents suggest CI checks, not library fixes.',
    counts.pending
      ? `Coverage is partial: ${counts.pending} jobs had not finished in the saved run.`
      : 'The results do not say what would happen in configurations we did not test.',
  ];
  const notes = [
    `The headline counts non-UTC zones with a clear pass or fail for the original getISOWeek test on Node 20 and ${versions[0]}.${report.headline.replayControl ? ' The UTC baseline came from a separate replay with the same release, Node major and test.' : ''}`,
    `The saved run began at ${clocks(main.start)}. Last recorded event: ${clocks(main.last)}.`,
    'A restart, a stop or a gap of more than six minutes breaks a continuous period.',
    `${show(counts.done)} completed jobs; ${show(counts.failed)} recorded test failures; ${show(counts.infra)} unclear job attempts counted as infrastructure failures; ${show(counts.quarantined)} jobs set aside; ${show(counts.restarts)} restarts.`,
    ...(best && best.ms >= sixHours ? ['At least 6 hours unattended.'] : []),
    ...main.restartDetails.map(
      (restart) =>
        `Restart at ${clocks(stamp(restart.at))}: ${restart.reran} of the ${restart.before} already finished jobs ran again. The tile adds the repeats per restart.`,
    ),
    `The planner had ${show(planner?.rejected)} rejected or unusable decisions and ${show(planner?.unclassified)} calls without a recorded decision.`,
    `Release and Node combinations: ${show(pairs?.full)} fully covered, ${show(pairs?.partial)} partly covered, ${show(pairs?.notRun)} not run, ${show(pairs?.unknown)} without enough evidence to tell.`,
    ...(main.outsideTimeline
      ? [
          `${main.outsideTimeline} saved job results outside the event log are in the evidence but not in the headline or coverage counts.`,
        ]
      : []),
    ...(published
      ? [
          `Night Crew run ${short(published.id)}: local checks ${show(published.gate1)}; published checks ${show(published.gate2)}.`,
          ...published.zones.map(
            ({ zone, ok, passed, failed }) =>
              `${zone}: ${ok === true ? 'passed' : ok === false ? 'failed' : na}${ok === undefined ? '' : ` (${show(passed)} passed, ${show(failed)} failed)`}.`,
          ),
        ]
      : []),
  ];
  return {
    needs,
    published,
    stages,
    otherRuns,
    rehearsals,
    wrong,
    stats,
    window,
    limits,
    notes,
  };
}

export type EvidenceFile = { name: string; caption: string; label: string };
export type Evidence = EvidenceFile & {
  availability: 'available' | 'empty' | 'missing';
};
export function evidenceFiles(report: Report): EvidenceFile[] {
  return [
    ...[report.main, ...report.earlier].flatMap((run, index) => {
      const label =
        index === 0 ? 'the main run' : `earlier run ${short(run.id)}`;
      return [
        ['timeline.jsonl', `Every event of ${label}, with times`],
        ['summary.json', `Start, stop and totals for ${label}`],
        ['jobs.jsonl', `Saved test results from ${label}`],
      ].map(([suffix, label = '']) => ({
        name: `night-${run.id}-${suffix}`,
        caption: `night-${short(run.id)}…-${suffix}`,
        label,
      }));
    }),
    ...report.crew.flatMap(({ id, pr }) => {
      const label = pr
        ? `published fix for PR #${pr}`
        : `Night Crew run ${short(id)}`;
      return [
        {
          name: `nightcrew-${id}.jsonl`,
          caption: `nightcrew-${short(id)}….jsonl`,
          label: `Every step of the ${label}, with times`,
        },
        {
          name: `nightcrew-${id}.json`,
          caption: `nightcrew-${short(id)}….json`,
          label: `Outcome and checks for the ${label}`,
        },
      ];
    }),
    ...report.phase.evidence.map((id) => ({
      name: `phase7-${id}.json`,
      caption: `AI replay · ${short(id)}….json`,
      label: `AI zone suggestions and replay results (${short(id)})`,
    })),
  ];
}
export const whySkipped = (entry: Evidence) =>
  `${entry.label} — ${entry.availability === 'empty' ? 'file is empty' : 'file was not saved'}, so there’s no link.`;
export const evidenceHref = (entry: Evidence) =>
  `../sanitized/${encodeURIComponent(entry.name)}`;

export function gridRows(grid: Report['main']['grid'][number]) {
  return [...new Set(grid?.map(({ region }) => region))].map((region) => {
    const zones = grid?.filter((row) => row.region === region) ?? [];
    const failed = zones.filter(({ status }) => status === 'failed').length;
    const total = zones.length;
    return { region, zones, tally: `${failed} of ${total} failed` };
  });
}
export const zoneLabel = ({
  zone,
  status,
}: {
  zone: string;
  status: ZoneStatus;
}) => `${zone}: ${status}`;
export const statusClass = (status: ZoneStatus) =>
  status === 'not run' ? 'unrun' : status;
export const patchNote = (
  run: NonNullable<ReturnType<typeof story>['published']>,
) => `Time taken: ${duration(run.duration)}${run.file ? ` · ${run.file}` : ''}`;
export const otherRunsLabel = (count: number) =>
  `Rehearsals and other runs (${count})`;
export const crewTitle = (view: ReturnType<typeof story>) =>
  view.published?.diff ? 'The Night Crew fixed one issue' : 'The Night Crew';
export const zoneHeading = 'Where the same test passed or failed';
export const zoneListLabel = 'All time zones as text';
export const unverifiedEvidence = 'No evidence files were verified.';
export const unavailablePatch = 'No published Night Crew run was saved.';
