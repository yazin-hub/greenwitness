export const css = `
:root {
  color-scheme: light dark;
  --page:#f6f3ec; --card:#fffdf8; --ink:#142239; --muted:#49576a; --line:#d6d9da;
  --navy:#101e33; --cream:#fff7e7; --hero-muted:#c6cddd; --hero-pass:#9be2be; --hero-fail:#ffb1a9;
  --pass:#237356; --fail:#ad3932; --warn:#83570e; --quiet:#647184;
  --code:#101e33; --code-ink:#f4eee2; --code-line:#445066;
  font:1rem/1.55 system-ui,sans-serif;
}
@media (prefers-color-scheme:dark) {
  :root {
    --page:#0c1524; --card:#142238; --ink:#fff7e7; --muted:#c1cad8; --line:#344359;
    --navy:#142238; --pass:#8ad5b1; --fail:#f99f94; --warn:#ebbd70; --quiet:#a7b4c7;
    --code:#0d1727;
  }
}
* { box-sizing:border-box }
body { margin:0; background:var(--page); color:var(--ink) }
main { width:min(100% - 2rem, 68.75rem); margin:auto; padding:clamp(1rem,3vw,2.5rem) 0 4rem }
section { margin-top:clamp(2.5rem,6vw,4.75rem) }
h1,h2,h3,h4,p,pre,dl,dd { margin:0 }
h1,h2,h3,h4 { line-height:1.14 }
h2 { font-size:clamp(1.65rem,4vw,2.45rem); letter-spacing:-.035em; margin-bottom:.9rem }
h3 { font-size:1.17rem }
p { margin:.75rem 0; overflow-wrap:anywhere }
small { color:var(--muted) }
.hero { background:var(--navy); color:var(--cream); padding:clamp(1.25rem,5vw,3.6rem); border:1px solid var(--line); border-radius:1.25rem }
.hero p:last-child { margin:1.15rem 0 0; color:var(--hero-muted); font-size:clamp(1rem,2vw,1.2rem) }
.eyebrow { margin:0 0 1.1rem; letter-spacing:.13em; font-size:.76rem; font-weight:750; text-transform:uppercase }
.eyebrow span { color:var(--hero-muted); margin:0 .25rem }
h1 { font-size:clamp(2.1rem,6.8vw,5.05rem); letter-spacing:-.055em; line-height:1.02; max-width:19ch }
h1 span { display:block }
.hero .good { color:var(--hero-pass) }
.hero .bad { color:var(--hero-fail) }
.good { color:var(--pass) }
.warn { color:var(--warn) }
.card { background:var(--card); border:1px solid var(--line); border-radius:1rem; padding:clamp(.85rem,2.4vw,1.4rem); min-width:0 }
.comparison,.stats,.setbacks,.evidence { display:grid; gap:.85rem }
.comparison,.evidence { grid-template-columns:repeat(2,minmax(0,1fr)) }
.grid-key { display:flex; align-items:center; justify-content:space-between; gap:.3rem 1rem; flex-wrap:wrap; margin-bottom:.8rem; color:var(--muted); font-size:.9rem }
.grid-key p { margin:0 }
.legend { display:flex; flex-wrap:wrap; gap:.35rem .8rem }
.legend span { display:inline-flex; align-items:center; gap:.3rem }
.grid-total { margin:.35rem 0 1rem; color:var(--muted); font-variant-numeric:tabular-nums }
.region { position:relative; border-top:1px solid var(--line); padding:.45rem 0 }
.region h4 { display:flex; justify-content:space-between; gap:.45rem; font-size:.83rem; margin-bottom:.25rem }
.region small { font:inherit; font-weight:500 }
.cells { display:grid; grid-template-columns:repeat(auto-fill,minmax(.66rem,1fr)); gap:.17rem }
.square { appearance:none; display:block; position:static; inline-size:100%; aspect-ratio:1; border:1px solid transparent; padding:0; border-radius:.08rem; color:var(--ink); background:transparent }
button.square { cursor:help }
.legend .square { width:.75rem }
.square.passed { background:var(--pass) }
.square.failed { border-color:var(--fail); display:grid; place-items:center; color:var(--fail) }
.square.failed::before { content:'×'; font:bold .68rem/0 system-ui,sans-serif }
.square.inconclusive { border:2px dotted var(--warn) }
.square.unrun { border-color:var(--quiet) }
.tip { display:none; position:absolute; z-index:2; bottom:100%; left:0; background:var(--navy); color:var(--cream); border:1px solid var(--code-line); border-radius:.4rem; padding:.25rem .55rem; text-align:left; max-width:100%; overflow-wrap:anywhere }
.square:is(:hover,:focus) .tip { display:block }
:focus-visible { outline:2px solid currentColor; outline-offset:2px }
.square:focus-visible { outline-color:var(--ink); z-index:1 }
.stats { grid-template-columns:repeat(auto-fit,minmax(min(100%,12rem),1fr)) }
.stats .card { display:flex; flex-direction:column-reverse; justify-content:flex-end; gap:.35rem }
.stats dt { color:var(--muted); font-weight:650 }
.stats dd { font-weight:800; font-size:clamp(1.6rem,3.2vw,2.4rem); font-variant-numeric:tabular-nums; line-height:1.13; letter-spacing:-.04em }
.callout { font-size:1.15rem; font-weight:700; border-inline-start:4px solid currentColor }
.steps { display:grid; grid-template-columns:repeat(5,minmax(0,1fr)); gap:.5rem; padding:0; list-style:none; counter-reset:step; margin:0 0 1rem }
.steps li { counter-increment:step; background:var(--card); border:1px solid var(--line); border-radius:.65rem; padding:.7rem; font-weight:650 }
.steps li::before { content:counter(step,decimal-leading-zero); display:block; margin-bottom:.3rem; opacity:.9; font:700 .8rem ui-monospace,monospace }
.setbacks { grid-template-columns:repeat(3,minmax(0,1fr)) }
.setback { border-top:3px solid var(--warn) }
.setback p { margin-bottom:0 }
pre,.code-bar { background:var(--code); color:var(--code-ink); border:1px solid var(--code-line) }
pre { overflow:auto; padding:1rem; border-radius:.75rem; tab-size:2; font: .9rem/1.55 ui-monospace,monospace }
code { font:inherit }
.diff .added { color:#9be2be }
.diff .removed { color:#ffb1a9 }
.code-bar { padding:.55rem .9rem; border-radius:.75rem .75rem 0 0; display:flex; justify-content:space-between; align-items:center; gap:.5rem; font: .85rem ui-monospace,monospace }
.workflow { border-radius:0 0 .75rem .75rem; border-top:0 }
#copy { padding:.35rem .7rem; border:1px solid var(--hero-muted); border-radius:.35rem; color:inherit; background:transparent; font:inherit; cursor:pointer }
a { color:inherit; overflow-wrap:anywhere; text-underline-offset:.2em }
.evidence a { font-weight:650; text-decoration:none }
.evidence a:hover { text-decoration:underline }
.evidence small { display:block; margin-top:.25rem; font: .78rem/1.5 ui-monospace,monospace }
.omission { color:var(--muted); font-size:.9rem }
details { margin-top:1rem; padding:.75rem 0; border-block-start:1px solid var(--line) }
main > details { margin-top:2.5rem }
summary { cursor:pointer; font-weight:700 }
.zone-list { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,15rem),1fr)); gap:.25rem 1.5rem; overflow-wrap:anywhere }
@media (max-width:42rem) {
  .comparison,.setbacks,.evidence,.steps { grid-template-columns:minmax(0,1fr) }
  .steps li { display:flex; align-items:baseline; gap:.65rem }
  .steps li::before { margin:0 }
}
`;

export const script = `
for (const panel of document.querySelectorAll('.panel')) {
  const squares = Array.from(panel.querySelectorAll('button.square'));
  panel.addEventListener('focusin', (event) => {
    if (!squares.includes(event.target)) return;
    const previous = panel.querySelector('button.square[tabindex="0"]');
    if (previous) previous.tabIndex = -1;
    event.target.tabIndex = 0;
  });
  panel.addEventListener('keydown', (event) => {
    const index = squares.indexOf(event.target);
    if (index < 0) return;
    const move = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -1, ArrowDown: 1 }[event.key];
    if (!move) return;
    event.preventDefault();
    squares[(index + move + squares.length) % squares.length].focus();
  });
}
const copy = document.getElementById('copy');
const yaml = document.getElementById('yaml');
const status = document.getElementById('copy-status');
copy.hidden = false;
copy.addEventListener('click', async () => {
  status.hidden = false;
  try {
    await navigator.clipboard.writeText(yaml.textContent);
    status.textContent = 'Copied.';
  } catch {
    const range = document.createRange();
    range.selectNodeContents(yaml);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    let copied = false;
    try { copied = document.execCommand('copy'); } catch { /* Keep the text selected. */ }
    status.textContent = copied ? 'Copied.' : 'YAML selected. Press Ctrl+C or Command+C to copy.';
  }
});
`;
