import { createHash } from 'node:crypto';
import { z } from 'zod';
import { replayTarget } from '../runner/replay-target.js';

const integer = (max: number) => z.number().int().min(1).max(max);
const runtime = z.strictObject({
  timeoutMs: integer(3_600_000),
  memoryMb: integer(65_536).min(256),
});
export const baseImage = `node@${replayTarget.expectedImageDigest}`;
export const configSchema = z.strictObject({
  targeted: runtime.default({ timeoutMs: 90_000, memoryMb: 1536 }),
  suite: runtime.default({ timeoutMs: 600_000, memoryMb: 4096 }),
  stageAZoneLimit: integer(1000).optional(),
  stageBZoneLimit: integer(1000).optional(),
  extraNodeImages: z
    .array(z.string().regex(/^node@sha256:[a-f0-9]{64}$/u))
    .max(8)
    .default([])
    .refine(
      (images) =>
        !images.includes(baseImage) && new Set(images).size === images.length,
      'Extra images must be unique and not the historical image.',
    ),
  plannerEveryJobs: integer(10_000).default(30),
  plannerEveryMinutes: integer(540).default(15),
  plannerTimeoutMs: integer(180_000).min(5000).default(90_000),
  maxRestarts: z.number().int().min(0).max(100).default(20),
  scratchRoot: z.string().min(1).optional(),
  minFreeGb: z.number().min(0.25).max(1000).default(3),
  budget: z
    .strictObject({
      calls: z.number().int().nonnegative().max(1000).default(30),
      tokens: z
        .number()
        .int()
        .nonnegative()
        .max(1_000_000_000)
        .default(3_000_000),
      wallMs: integer(7 * 24 * 60 * 60_000).default(9 * 60 * 60_000),
    })
    .prefault({}),
});
export type NightConfig = z.infer<typeof configSchema>;
export function configHash(config: NightConfig) {
  return createHash('sha256').update(JSON.stringify(config)).digest('hex');
}
