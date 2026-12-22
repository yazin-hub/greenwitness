import { createHash } from 'node:crypto';
import { z } from 'zod';
import { replayTarget, shaSchema } from '../runner/replay-target.js';
import { latestVersion } from './workload.js';

const integer = (max: number) => z.number().int().min(1).max(max);
const runtime = z.strictObject({
  timeoutMs: integer(3_600_000),
  memoryMb: integer(65_536).min(256),
});
export const baseImage = `node@${replayTarget.expectedImageDigest}`;
const nodeReference = z
  .string()
  .regex(
    /^node(?::[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}(?:@sha256:[a-f0-9]{64})?|@sha256:[a-f0-9]{64})$/u,
  );
const unique = (items: string[]) => new Set(items).size === items.length;
const nodeList = z.array(nodeReference).min(1).max(8).refine(unique);
const versionList = z
  .array(
    z.strictObject({
      tag: z
        .string()
        .regex(/^v\d+\.\d+\.\d+$/u)
        .max(30),
      sha: shaSchema,
      nodes: nodeList.optional(),
    }),
  )
  .min(1)
  .max(24)
  .refine((items) => unique(items.map(({ tag }) => tag)));

export const configSchema = z
  .strictObject({
    targeted: runtime.default({ timeoutMs: 90_000, memoryMb: 1536 }),
    suite: runtime.default({ timeoutMs: 600_000, memoryMb: 1536 }),
    stageAZoneLimit: integer(1000).optional(),
    stageBZoneLimit: integer(1000).optional(),
    nodeImages: nodeList.default([baseImage]),
    versions: versionList.default(Object.values(replayTarget.versions)),
    plannerEveryMinutes: integer(540).default(20),
    plannerTimeoutMs: integer(180_000).min(5000).default(90_000),
    maxRestarts: z.number().int().min(0).max(100).default(20),
    scratchRoot: z.string().min(1).optional(),
    minFreeGb: z.number().min(0.25).max(1000).default(3),
    budget: z
      .strictObject({
        calls: z.number().int().nonnegative().max(1000).default(40),
        tokens: z
          .number()
          .int()
          .nonnegative()
          .max(1_000_000_000)
          .default(4_000_000),
        wallMs: integer(7 * 24 * 60 * 60_000).default(14 * 60 * 60_000),
      })
      .prefault({}),
  })
  .refine(
    ({ versions, nodeImages }) =>
      versions.every(
        ({ nodes }) =>
          nodes?.every((node) => nodeImages.includes(node)) ?? true,
      ),
    'Version nodes must be listed in nodeImages.',
  );
export type NightConfig = z.infer<typeof configSchema>;
export function requestedPairs(config: NightConfig) {
  return config.versions
    .flatMap(({ tag: version, sha, nodes }) =>
      (nodes ?? config.nodeImages.slice(0, 1)).map((node) => ({
        version,
        sha,
        node,
      })),
    )
    .sort((a, b) => rank(a) - rank(b));
}
function rank({ version, node }: { version: string; node: string }) {
  if (node.endsWith(replayTarget.expectedImageDigest)) {
    if (version === replayTarget.versions.buggy.tag) return 0;
    if (version === replayTarget.versions.fixed.tag) return 1;
  }
  return version === latestVersion ? 2 : 3;
}
export function configHash(config: NightConfig) {
  return createHash('sha256').update(JSON.stringify(config)).digest('hex');
}
