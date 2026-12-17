import { describe, expect, it } from 'vitest';
import {
  ConfigurationError,
  parseEnvironment,
} from '../src/config/environment.js';

const defaultPath = '.local/experiments.sqlite';

describe('environment configuration', () => {
  it.each([undefined, '', '  '])(
    'defaults the database path for %j',
    (value) => {
      expect(parseEnvironment({ GREENWITNESS_DB_PATH: value })).toEqual({
        databasePath: defaultPath,
      });
    },
  );

  it('accepts a custom path containing spaces and ignores unrelated variables', () => {
    expect(
      parseEnvironment({
        GREENWITNESS_DB_PATH: ' .local/my runs.sqlite ',
        UNRELATED: 'ignored',
      }),
    ).toEqual({ databasePath: '.local/my runs.sqlite' });
  });

  it('rejects a null byte without echoing the supplied path', () => {
    const configure = () =>
      parseEnvironment({ GREENWITNESS_DB_PATH: 'private\0path' });
    expect(configure).toThrow(ConfigurationError);
    expect(configure).toThrow(
      /^GREENWITNESS_DB_PATH must be a valid filesystem path\.$/,
    );
  });
});
