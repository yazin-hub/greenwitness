import { killOwnedGroup, runBaselineWorker } from './baseline-process.js';

// The parent starts this entry in a fresh POSIX process group and establishes
// its working directory (the state root) before sending any attempt metadata.
if (process.send === undefined || process.env.GREENWITNESS_BASELINE !== '1') {
  throw new Error('Expected an investigation baseline supervisor invocation.');
}
const controller = new AbortController();
process.on('SIGTERM', () => controller.abort());
const input = await new Promise<unknown>((resolve) => {
  process.once('message', resolve);
  process.once('disconnect', () => resolve(undefined));
});
if (process.connected) process.disconnect?.();
await runBaselineWorker(
  process.cwd(),
  input,
  controller.signal,
  () => killOwnedGroup(process.pid),
  async (receipt) => {
    // Flush the receipt before killing the private group. Keep the SQLite lock
    // held until then, including when npm's descendants outlive npm itself.
    try {
      await new Promise<void>((resolve, reject) => {
        process.stdout.once('error', reject);
        process.stdout.write(JSON.stringify(receipt), (error) =>
          error ? reject(error) : resolve(),
        );
      });
    } finally {
      // The CLI may have died and closed its receipt pipe while we held the lock.
      killOwnedGroup(process.pid);
    }
  },
);
