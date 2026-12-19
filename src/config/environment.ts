import { loadEnvFile } from 'node:process';
import { z } from 'zod';

const databasePathKey = 'GREENWITNESS_DB_PATH';
const defaultDatabasePath = '.local/experiments.sqlite';
const databasePathSchema = z.string().refine((value) => !value.includes('\0'));

export class ConfigurationError extends Error {}

export interface EnvironmentConfig {
  databasePath: string;
}

export function parseEnvironment(
  environment: NodeJS.ProcessEnv,
): EnvironmentConfig {
  const result = databasePathSchema.safeParse(
    environment[databasePathKey] ?? '',
  );
  if (!result.success) {
    throw new ConfigurationError(
      `${databasePathKey} must be a valid filesystem path.`,
    );
  }

  return { databasePath: result.data.trim() || defaultDatabasePath };
}

export function loadLocalEnv(): void {
  try {
    loadEnvFile();
  } catch (error) {
    if (!(
      error instanceof Error &&
      'code' in error &&
      error.code === 'ENOENT'
    )) {
      throw new ConfigurationError('Could not load the local .env file.');
    }
  }
}

export function loadEnvironment(): EnvironmentConfig {
  loadLocalEnv();
  return parseEnvironment(process.env);
}
