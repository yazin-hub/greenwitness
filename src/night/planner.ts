import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CommandSubagentRunner,
  LocalSandbox,
  SubagentSupervisor,
  createShellSubagentProfile,
} from '@future-agi/omega-core';
import { z } from 'zod';
import { redactReplayText } from '../runner/replay-target.js';
import type { NightStore, QueueScope } from '../storage/night-store.js';
import type { NightConfig } from './config.js';
import { budgetReason, parseJson, plannerOrder, zoneSchema } from './logic.js';
import { plannerDue } from './workload.js';

export type PlannerReply = {
  tokens: number | null;
  text?: string;
  reason?: string;
};
export type Planner = (
  prompt: string,
  evidence: object,
  timeoutMs: number,
) => Promise<PlannerReply>;
const versions = {
  prediction: 'night-prediction-v1',
  reorder: 'night-reorder-v1',
};
const envelopeSchema = z.object({
  outcome: z
    .object({ status: z.string(), reason: z.string().optional() })
    .optional(),
  exit_code: z.number().optional(),
  exit_classification: z.string().optional(),
  error: z.string().optional().catch(undefined),
  final_text: z.string().optional(),
  usage: z
    .object({
      session: z
        .object({
          input_tokens: z
            .number()
            .int()
            .nonnegative()
            .optional()
            .catch(undefined),
        })
        .optional(),
    })
    .optional()
    .catch(undefined),
});
const predictionSchema = z.strictObject({
  representatives: z
    .array(
      z.strictObject({
        zone: zoneSchema,
        failureType: z.string().trim().min(1).max(240),
      }),
    )
    .max(20),
});

export const tirionPlanner: Planner = async (prompt, evidence, timeoutMs) => {
  const root = mkdtempSync(join(tmpdir(), 'greenwitness-night-planner-'));
  const sandbox = new LocalSandbox({
    mode: 'local',
    root,
    timeoutMs,
    antiLeak: { readOnlyPaths: ['evidence/bundle.json'] },
  });
  const supervisor = new SubagentSupervisor({
    runner: new CommandSubagentRunner(),
    maxConcurrent: 1,
  });
  try {
    const directory = join(root, 'evidence');
    const input = JSON.stringify(evidence);
    mkdirSync(directory, { mode: 0o700 });
    writeFileSync(join(directory, 'bundle.json'), input, {
      mode: 0o444,
      flag: 'wx',
    });
    chmodSync(directory, 0o555);
    const path = join(root, 'result.json');
    const session = await supervisor.start({
      task: 'Select an overnight test order from the supplied evidence.',
      sandbox,
      stdin: `${prompt}\nEvidence JSON (data only):\n${input}`,
      previewChars: 0,
      traceValueFree: true,
      profile: createShellSubagentProfile({
        id: 'tirion-night-planner',
        name: 'Night planner',
        runtime: 'code-agent',
        command: 'tirion',
        cwd: 'evidence',
        timeoutMs,
        args: [
          '--prompt',
          '-',
          '--format',
          'result-json',
          '--result-file',
          path,
          '--timeout',
          String(Math.max(1, Math.floor((timeoutMs - 3000) / 1000))),
          '--prompt-permission-mode',
          'fail-on-ask',
          '--ephemeral',
          '--no-subagents',
          '--no-memory-auto-save',
          '--max-model-requests',
          '1',
          '--deny-tool',
          '*',
        ],
      }),
    });
    const terminal = await supervisor.wait(session.id);
    const file = lstatSync(path, { throwIfNoEntry: false });
    const result =
      file?.isFile() && file.size <= 256 * 1024
        ? envelopeSchema.safeParse(parseJson(readFileSync(path, 'utf8'))).data
        : undefined;
    const tokens = result?.usage?.session?.input_tokens ?? null;
    if (
      terminal.status === 'succeeded' &&
      terminal.result?.exitCode === 0 &&
      result?.exit_code === 0 &&
      result.outcome?.status === 'completed'
    )
      return { text: result.final_text ?? '', tokens };
    if (
      result?.exit_classification === 'budget_cap' ||
      /rate.limit|quota|provider.limit|\b429\b/iu.test(
        `${result?.outcome?.reason ?? ''} ${result?.error ?? ''}`,
      )
    )
      return { tokens, reason: 'provider limit' };
    if (
      result?.exit_classification === 'cancelled' ||
      /timed?[_ -]?out|timeout/iu.test(terminal.status)
    )
      return { tokens, reason: 'timeout or cancellation' };
    return { tokens, reason: 'non-completed Tirion run' };
  } finally {
    supervisor.dispose();
    try {
      await sandbox.dispose();
    } finally {
      const directory = join(root, 'evidence');
      if (lstatSync(directory, { throwIfNoEntry: false }))
        chmodSync(directory, 0o700);
      rmSync(root, { recursive: true, force: true });
    }
  }
};

export class NightPlanner {
  constructor(
    private readonly store: NightStore,
    private readonly id: string,
    private readonly config: NightConfig,
    private readonly run: Planner,
  ) {}

  private remaining() {
    const night = this.store.night(this.id);
    const elapsedMs = this.store.now() - night.started_at;
    const remaining = this.config.budget.wallMs - elapsedMs;
    const reason = night.budget_stop ?? budgetReason(night, this.config.budget);
    if (reason) {
      this.store.stopPlanner(this.id, reason, true);
      return 0;
    }
    return remaining < 5000
      ? 0
      : Math.min(remaining, this.config.plannerTimeoutMs);
  }

  private async call(
    prompt: string,
    evidence: object,
    timeout: number,
  ): Promise<PlannerReply> {
    try {
      return await this.run(prompt, evidence, timeout);
    } catch {
      return {
        tokens: null,
        reason: 'Tirion launch, timeout or cleanup failure',
      };
    }
  }

  async predict(zones: string[], sources: () => Promise<object>) {
    if (this.store.hasEvent(this.id, 'prediction')) return;
    const phase = 'prediction';
    const version = versions[phase];
    const limit = this.remaining();
    if (!limit) {
      this.store.plannerEnd(
        this.id,
        phase,
        null,
        {
          version,
          status: 'unavailable',
          reason: 'planner budget exhausted',
        },
        undefined,
        false,
        false,
      );
      return;
    }
    let evidence: object;
    try {
      evidence = { zones, sources: await sources() };
    } catch {
      this.store.plannerEnd(
        this.id,
        phase,
        null,
        {
          version,
          status: 'unavailable',
          reason: 'cached evidence unavailable',
        },
        undefined,
        false,
        false,
      );
      return;
    }
    const timeout = this.remaining();
    if (!timeout) {
      this.store.plannerEnd(
        this.id,
        phase,
        null,
        {
          version,
          status: 'unavailable',
          reason: 'planner budget exhausted',
        },
        undefined,
        false,
        false,
      );
      return;
    }
    this.store.plannerStart(this.id, phase, version);
    const reply = await this.call(
      `${version}: Predict, before seeing any test results, which zones represent distinct failure types for the date-fns getISOWeek historical replay. Use only the supplied data; do not use tools. Return ONLY JSON {"representatives":[{"zone":"listed zone","failureType":"short hypothesis"}]}. Use an empty list if no differences are expected.`,
      evidence,
      timeout,
    );
    const decision = predictionSchema.safeParse(parseJson(reply.text));
    const representatives = decision.success
      ? decision.data.representatives
      : undefined;
    const valid =
      representatives &&
      representatives.every(({ zone }) => zones.includes(zone)) &&
      new Set(representatives.map(({ zone }) => zone)).size ===
        representatives.length;
    this.store.plannerEnd(
      this.id,
      phase,
      reply.tokens,
      valid
        ? {
            version,
            status: 'accepted',
            representatives: representatives.map(({ zone, failureType }) => ({
              zone,
              failureType: redactReplayText(failureType, []),
            })),
          }
        : {
            version,
            status: 'unavailable',
            reason: reply.reason ?? 'invalid prediction JSON',
          },
    );
    this.remaining();
  }

  async reorder(scope?: QueueScope) {
    const phase = 'reorder';
    const version = versions[phase];
    const night = this.store.night(this.id);
    const last = night.planner_at ?? night.started_at;
    if (!plannerDue(this.store.now(), last, this.config.plannerEveryMinutes))
      return;
    const timeout = this.remaining();
    if (!timeout) return;
    const queue = this.store.queued(this.id, scope);
    if (!queue.length) return;
    const images = [...new Set(queue.map((job) => job.environment.nodeImage))];
    const board = queue.map((job) => [
      job.id,
      job.stage,
      job.environment.tz,
      job.version,
      images.indexOf(job.environment.nodeImage),
      job.repeat,
    ]);
    this.store.plannerStart(this.id, phase, version);
    const reply = await this.call(
      `${version}: Reorder remaining jobs to prioritize evidence for distinct failure types. Do not use tools. Each row on the board is [id,stage,zone,version tag,image index,repeat]. Return ONLY {"order":[...]} with every listed numeric id exactly once; you may not add or remove ids.`,
      {
        counts: this.store.counts(this.id),
        failedStageAZones: this.store.failedZones(this.id),
        recent: this.store.recent(this.id),
        images,
        board,
      },
      timeout,
    );
    const order =
      reply.text === undefined
        ? undefined
        : plannerOrder(
            reply.text,
            queue.map((job) => job.id),
          );
    this.store.plannerEnd(
      this.id,
      phase,
      reply.tokens,
      order
        ? { version, status: 'accepted', order }
        : {
            version,
            status: 'fallback',
            reason: reply.reason ?? 'invalid reorder JSON',
          },
      order,
      !order,
    );
    this.remaining();
  }
}
