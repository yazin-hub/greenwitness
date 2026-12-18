import { runBaseline } from '../../src/runner/baseline.js';

const [root, state] = process.argv.slice(2);
if (!root || !state)
  throw new Error('Missing isolated baseline fixture paths.');
const result = await runBaseline(root, state);
console.log(JSON.stringify({ node: process.execPath, result }));
