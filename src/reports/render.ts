import { targetFile, type Report } from './calculations.js';
import {
  crewTitle,
  evidenceHref,
  gridRows,
  gridSummary,
  heroNote,
  otherRunsLabel,
  patchNote,
  show,
  statusClass,
  statuses,
  story,
  unavailablePatch,
  unverifiedEvidence,
  versionLabel,
  whySkipped,
  workflowIntro,
  zoneHeading,
  zoneLabel,
  zoneListLabel,
  type Evidence,
} from './report-story.js';
import { css, script } from './report-style.js';

export const escapeHtml = (value: string) =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
const e = escapeHtml;
const md = (value: string) =>
  e(value.replaceAll(/\s+/gu, ' ')).replaceAll(/[\\`*_{}[\]()#!|~]/gu, '\\$&');
const h = (value: string) => `<p>${e(value)}</p>`;
const section = (title: string, content: string) =>
  `<section><h2>${title}</h2>${content}</section>`;
const details = (title: string, content: string) =>
  `<details><summary>${e(title)}</summary>${content}</details>`;

function headlineParts({ headline: { utc, failed, tested } }: Report) {
  const control =
    utc === 'passed'
      ? 'UTC said green.'
      : utc === 'failed'
        ? 'UTC said red.'
        : `UTC result: ${utc === 'inconclusive' ? utc : show(undefined)}.`;
  return [
    control,
    tested === undefined
      ? 'Time-zone tally: not available.'
      : `${show(failed)} of ${tested} time zones said red.`,
  ] as const;
}
export const headline = (report: Report) => headlineParts(report).join(' ');

export function workflow(report: Report) {
  return `name: Time-zone regression tests
on: [push, pull_request]
jobs:
  get-iso-week:
    runs-on: ubuntu-latest
    strategy:
      fail-fast: false
      matrix:
        tz: ${JSON.stringify(['UTC', ...report.representatives])}
    env:
      TZ: \${{ matrix.tz }}
    steps:
      - uses: actions/checkout@v6
      - uses: actions/setup-node@v6
        with:
          node-version: '20'
      - run: npm ci --ignore-scripts
      - run: npx --no-install vitest run ${targetFile}`;
}

function gridHtml(report: Report) {
  const comparisons = report.main.grid.map((grid, index) => {
    let first = true;
    const regions = gridRows(grid).map(
      ({ region, zones, tally }) =>
        `<div class="region"><h4>${e(region)} <small>${e(tally)}</small></h4><div class="cells">${zones
          .map((zone) => {
            const tab = first ? 0 : -1;
            first = false;
            const label = e(zoneLabel(zone));
            return `<button type="button" class="square ${statusClass(zone.status)}" tabindex="${tab}" title="${label}" aria-label="${label}"><span class="tip" aria-hidden="true">${label}</span></button>`;
          })
          .join('')}</div></div>`,
    );
    return `<article class="panel card" aria-label="${e(versionLabel(index))}"><h3>${e(versionLabel(index))}</h3><p class="grid-total">${e(gridSummary(grid))}</p>${regions.join('')}</article>`;
  });
  const legend = statuses
    .map(
      (status) =>
        `<span><i aria-hidden="true" class="square ${statusClass(status)}"></i> ${e(status)}</span>`,
    )
    .join('');
  const textList = report.main.grid
    .map(
      (grid, index) =>
        `<h3>${e(versionLabel(index))}</h3>${grid?.length ? `<ul class="zone-list">${grid.map((zone) => `<li>${e(zoneLabel(zone))}</li>`).join('')}</ul>` : h('No individual results were saved.')}`,
    )
    .join('');
  return section(
    zoneHeading,
    `<div class="grid-key"><p>Each square is one time zone. Hover or use the arrow keys to read a zone.</p><div class="legend">${legend}</div></div><div class="comparison">${comparisons.join('')}</div>${details(zoneListLabel, textList)}`,
  );
}

function crewHtml(view: ReturnType<typeof story>) {
  const { published, stages, otherRuns, rehearsals } = view;
  const strip = `<ol class="steps">${stages.map(({ text, ok }) => `<li class="${ok ? 'good' : 'warn'}">${e(text)}</li>`).join('')}</ol>`;
  const diff = e(published?.diff ?? 'No diff was saved.')
    .split('\n')
    .map((line) => {
      const tone = /^\+(?!\+\+)/u.test(line)
        ? 'added'
        : /^-(?!--)/u.test(line)
          ? 'removed'
          : '';
      return tone ? `<span class="${tone}">${line}</span>` : line;
    })
    .join('\n');
  return section(
    e(crewTitle(view)),
    `${published ? `${strip}<pre class="diff" tabindex="0" aria-label="The change"><code>${diff}</code></pre>${h(patchNote(published))}` : h(unavailablePatch)}${otherRuns.length ? details(otherRunsLabel(otherRuns.length), h(rehearsals)) : ''}`,
  );
}

export function renderHtml(report: Report, evidence: Evidence[] = []) {
  const view = story(report);
  const [utc, zones] = headlineParts(report);
  const links = evidence.filter(
    ({ availability }) => availability === 'available',
  );
  const skipped = evidence.filter(
    ({ availability }) => availability !== 'available',
  );
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>GreenWitness morning report</title><style>${css}</style></head>
<body><main>
<header class="hero"><p class="eyebrow">GreenWitness <span> / </span> Morning report</p><h1><span class="${report.headline.utc === 'passed' ? 'good' : report.headline.utc === 'failed' ? 'bad' : ''}">${e(utc)}</span> <span>${e(zones)}</span></h1>${h(heroNote)}</header>
${gridHtml(report)}
${section('The unattended run', `<dl class="stats">${view.stats.map(({ label, value }) => `<div class="card"><dt>${e(label)}</dt><dd>${e(value)}</dd></div>`).join('')}</dl>${h(view.window)}`)}
${section('Needs you', `<p class="card callout ${view.published?.merged ? 'good' : view.published ? 'warn' : ''}">${e(view.needs)}</p>`)}
${crewHtml(view)}
${section('What went wrong', `<div class="setbacks">${view.wrong.map(({ title, text }) => `<article class="card setback"><h3>${e(title)}</h3>${h(text)}</article>`).join('')}</div>`)}
${section('Copy this into your CI', `${h(workflowIntro)}<div class="code-bar"><span>time-zones.yml</span><button type="button" id="copy" hidden>Copy YAML</button></div><pre class="workflow" tabindex="0" aria-label="GitHub Actions workflow"><code id="yaml">${e(workflow(report))}</code></pre><p id="copy-status" role="status" hidden></p>`)}
${section('Honest limits', h(view.limits.join(' ')))}
${section('Check our work', `${links.length ? `<div class="evidence">${links.map((entry) => `<a class="card" href="${e(evidenceHref(entry))}">${e(entry.label)}<small>${e(entry.caption)}</small></a>`).join('')}</div>` : h(unverifiedEvidence)}${skipped.map((entry) => `<p class="omission">${e(whySkipped(entry))}</p>`).join('')}`)}
${details('How we counted', view.notes.map(h).join(''))}
</main><script>${script}</script></body></html>\n`;
}

export function renderMarkdown(report: Report, evidence: Evidence[] = []) {
  const view = story(report);
  const { published, stages, otherRuns, rehearsals } = view;
  const links = evidence.filter(
    ({ availability }) => availability === 'available',
  );
  const skipped = evidence.filter(
    ({ availability }) => availability !== 'available',
  );
  const heading = (title: string, body: string) => `## ${title}\n\n${body}`;
  const checklist = published
    ? [
        stages.map(({ text }) => md(text)).join(' → '),
        ...(published.diff
          ? [
              published.diff
                .split('\n')
                .map((line) => `    ${line}`)
                .join('\n'),
            ]
          : []),
        md(patchNote(published)),
      ].join('\n\n')
    : unavailablePatch;
  return [
    `# GreenWitness morning report\n\n**${md(headline(report))}**\n\n${md(heroNote)}`,
    heading(
      zoneHeading,
      `${report.main.grid.map((grid, index) => `**${md(versionLabel(index))}:** ${md(gridSummary(grid))}`).join('\n\n')}\n\n[Open the full grid](index.html).`,
    ),
    heading(
      'The unattended run',
      `${view.stats.map(({ label, value }) => `**${md(label)}:** ${md(value)}`).join('\n\n')}\n\n${md(view.window)}`,
    ),
    heading('Needs you', md(view.needs)),
    heading(
      crewTitle(view),
      `${checklist}${otherRuns.length ? `\n\n${details(otherRunsLabel(otherRuns.length), h(rehearsals))}` : ''}`,
    ),
    heading(
      'What went wrong',
      view.wrong
        .map(({ title, text }) => `**${md(title)}.** ${md(text)}`)
        .join('\n\n'),
    ),
    heading(
      'Copy this into your CI',
      `${md(workflowIntro)}\n\n\`\`\`yaml\n${workflow(report)}\n\`\`\``,
    ),
    heading('Honest limits', md(view.limits.join(' '))),
    heading(
      'Check our work',
      [
        ...links.map(
          (entry) =>
            `[${md(entry.label)}](<${evidenceHref(entry)}>) <small>${e(entry.caption)}</small>`,
        ),
        ...(links.length ? [] : [unverifiedEvidence]),
        ...skipped.map((entry) => md(whySkipped(entry))),
      ].join('\n\n'),
    ),
    details('How we counted', view.notes.map(h).join('')),
    '',
  ].join('\n\n');
}
