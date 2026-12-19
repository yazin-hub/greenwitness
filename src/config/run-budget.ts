import { ConfigurationError } from './environment.js';

export interface RunLimits {
  calls: number;
  inputTokens: number;
  wallMs: number;
}
export const defaultRunLimits: Readonly<RunLimits> = {
  calls: 4,
  inputTokens: 400_000,
  wallMs: 45 * 60_000,
};
export type BudgetReason = 'tirion_calls' | 'input_tokens' | 'wall_clock';
export interface BudgetUsage extends RunLimits {
  limits: RunLimits;
}

export function parseRunLimits(env: NodeJS.ProcessEnv): RunLimits {
  const read = (key: string, fallback: number, scale = 1) => {
    const raw = env[key]?.trim();
    if (!raw) return fallback;
    const value = Number(raw) * scale;
    if (!/^\d+$/.test(raw) || value <= 0 || !Number.isSafeInteger(value)) {
      throw new ConfigurationError(
        `${key} must be a positive integer within range.`,
      );
    }
    return value;
  };
  return {
    calls: read('GREENWITNESS_MAX_TIRION_CALLS', defaultRunLimits.calls),
    inputTokens: read(
      'GREENWITNESS_MAX_INPUT_TOKENS',
      defaultRunLimits.inputTokens,
    ),
    wallMs: read(
      'GREENWITNESS_MAX_WALL_MINUTES',
      defaultRunLimits.wallMs,
      60_000,
    ),
  };
}

export class BudgetExceeded extends Error {
  constructor(readonly reason: BudgetReason) {
    super(reason);
  }
}

export function exceeded(
  usage: BudgetUsage,
  reservingCall = false,
): BudgetReason | undefined {
  const { limits } = usage;
  if (usage.wallMs >= limits.wallMs) return 'wall_clock';
  if (
    usage.inputTokens > limits.inputTokens ||
    (reservingCall && usage.inputTokens === limits.inputTokens)
  )
    return 'input_tokens';
  if (
    usage.calls > limits.calls ||
    (reservingCall && usage.calls === limits.calls)
  )
    return 'tirion_calls';
}
