import { describe, it, expect, vi, afterEach } from 'vitest';
import { createLogger } from '@twilio/tac-core';
import { parseLogLevel, resetLogLevelWarnings } from '../packages/core/src/lib/logger';
import { buildApp } from '../getting_started/twilio-setup/src/app';
import { createTestTAC } from './helpers/tac';

const TEST_CONFIG = {
  accountSid: 'ACtest123',
  authToken: 'test_token_123',
  apiKey: 'SK123',
  apiSecret: 'test_api_token',
  phoneNumber: '+15551234567',
};

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetLogLevelWarnings();
});

/** Spy on process warnings without printing them. */
function spyOnWarnings(): ReturnType<typeof vi.spyOn> {
  return vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
}

describe('parseLogLevel', () => {
  it.each([
    ['trace', 'trace'],
    ['debug', 'debug'],
    ['info', 'info'],
    ['warn', 'warn'],
    ['error', 'error'],
    ['fatal', 'fatal'],
    ['silent', 'silent'],
    ['DEBUG', 'debug'],
    ['Info', 'info'],
    ['WARNING', 'warn'],
    ['warning', 'warn'],
    ['CRITICAL', 'fatal'],
    ['critical', 'fatal'],
    [' DEBUG ', 'debug'],
  ])('parses %j as %j', (name, expected) => {
    expect(parseLogLevel(name)).toBe(expected);
  });

  it.each(['', 'NOTSET', 'verbose', 'bogus', '10', 'constructor', '__proto__'])(
    'rejects %j',
    name => {
      expect(parseLogLevel(name)).toBeUndefined();
    }
  );
});

describe('createLogger level from TWILIO_LOG_LEVEL', () => {
  it.each([
    ['WARNING', 'warn'],
    ['CRITICAL', 'fatal'],
    ['debug', 'debug'],
  ])('uses %j as %j without a warning', (value, expected) => {
    const warn = spyOnWarnings();
    vi.stubEnv('TWILIO_LOG_LEVEL', value);

    expect(createLogger().level).toBe(expected);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each(['', '   '])('treats %j as unset: info, no warning', value => {
    const warn = spyOnWarnings();
    vi.stubEnv('TWILIO_LOG_LEVEL', value);

    expect(createLogger().level).toBe('info');
    expect(warn).not.toHaveBeenCalled();
  });

  it('falls back to info on an unrecognized value and warns once, naming it', () => {
    const warn = spyOnWarnings();
    vi.stubEnv('TWILIO_LOG_LEVEL', 'verbose-once');

    expect(createLogger().level).toBe('info');
    expect(createLogger().level).toBe('info');

    expect(warn).toHaveBeenCalledTimes(1);
    const [message, options] = warn.mock.calls[0] as [string, { code: string }];
    expect(message).toContain('TWILIO_LOG_LEVEL="verbose-once"');
    expect(options.code).toBe('TAC_INVALID_LOG_LEVEL');
  });
});

describe('createLogger explicit level', () => {
  it('parses an explicit level the same way and prefers it over TWILIO_LOG_LEVEL', () => {
    vi.stubEnv('TWILIO_LOG_LEVEL', 'error');

    expect(createLogger({ level: 'WARNING' }).level).toBe('warn');
    expect(createLogger({ level: 'debug' }).level).toBe('debug');
  });

  it('throws on an invalid explicit level, listing the valid ones', () => {
    expect(() => createLogger({ level: 'degub' })).toThrow(
      /Invalid log level "degub"\. Use one of: trace, debug, info/
    );
  });

  it('falls through to TWILIO_LOG_LEVEL when the explicit level is empty', () => {
    vi.stubEnv('TWILIO_LOG_LEVEL', 'error');

    expect(createLogger({ level: '' }).level).toBe('error');
  });
});

describe('TAC logger level', () => {
  it.each([
    ['WARNING', 'warn'],
    ['CRITICAL', 'fatal'],
  ])('creates TAC with TWILIO_LOG_LEVEL=%s and logs at %s', async (value, expected) => {
    vi.stubEnv('TWILIO_LOG_LEVEL', value);

    const tac = await createTestTAC(TEST_CONFIG);

    expect(tac.logger.level).toBe(expected);
  });

  it('creates TAC at info, with a warning, on an unrecognized TWILIO_LOG_LEVEL', async () => {
    const warn = spyOnWarnings();
    vi.stubEnv('TWILIO_LOG_LEVEL', 'verbose-tac');

    const tac = await createTestTAC(TEST_CONFIG);

    expect(tac.logger.level).toBe('info');
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe('setup wizard log level', () => {
  it.each([
    ['WARNING', 'warn'],
    ['critical', 'fatal'],
    ['', 'info'],
  ])('uses TWILIO_LOG_LEVEL=%j as %j', async (value, expected) => {
    vi.stubEnv('TWILIO_LOG_LEVEL', value);
    const app = buildApp();

    expect(app.log.level).toBe(expected);
    await app.close();
  });

  it('falls back to info with a warning on an unrecognized value', async () => {
    const warn = spyOnWarnings();
    vi.stubEnv('TWILIO_LOG_LEVEL', 'bogus');
    const app = buildApp();

    expect(app.log.level).toBe('info');
    expect(warn).toHaveBeenCalledTimes(1);
    const [message, options] = warn.mock.calls[0] as [string, { code: string }];
    expect(message).toContain('TWILIO_LOG_LEVEL="bogus"');
    expect(message).toContain('Use one of: trace, debug, info');
    expect(options.code).toBe('TAC_INVALID_LOG_LEVEL');
    await app.close();
  });
});
