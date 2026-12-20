import { z } from 'zod';
import { investigatorResult } from '../agents/investigator.js';
import {
  digestSchema,
  replayCellSchema,
  replayRunSchema,
  recordedReplayTargetSchema,
} from './replay-target.js';

const [accepted] = investigatorResult.options;
const trial = z.object({
  status: z.enum(['pass', 'fail', 'inconclusive']),
  output: z.string(),
  // Older checkpoints did not record exit codes or trial times.
  exitCode: z.number().int().nullable().default(null),
  startedAt: z.iso.datetime().nullable().default(null),
  finishedAt: z.iso.datetime().nullable().default(null),
});
const verification = z.object({
  imageDigest: digestSchema.nullable().default(null),
  runs: z.object({
    A: z.array(trial),
    B: z.array(trial),
    C: z.array(trial),
    patchApplicable: z.boolean(),
  }),
  verdict: z.object({
    status: z.enum(['accepted', 'rejected', 'inconclusive']),
    reason: z.string(),
  }),
});
const round = z.object({
  candidate: z.object({
    patch: z.string(),
    files: z.array(
      z.object({ path: z.string(), added: z.number(), removed: z.number() }),
    ),
  }),
  verification: verification.nullable(),
});

export const phase7State = z.object({
  status: z.enum([
    'running',
    'accepted',
    'rejected',
    'inconclusive',
    'budget_exceeded',
  ]),
  reason: z.string(),
  route: z.enum(['revise', 'report']),
  decision: accepted.shape.decision.nullable(),
  replay: z
    .object({
      id: z.string(),
      target: recordedReplayTargetSchema,
      imageDigest: digestSchema,
      runs: z.array(replayRunSchema),
      matrix: z.array(replayCellSchema),
      exposedZones: z.array(z.string()),
      reproduced: z.boolean(),
      verdict: z.string(),
    })
    .nullable(),
  rounds: z.array(round),
});
export type Phase7State = z.infer<typeof phase7State>;
export const initialState: Phase7State = {
  status: 'running',
  reason: 'pending',
  route: 'report',
  decision: null,
  replay: null,
  rounds: [],
};
