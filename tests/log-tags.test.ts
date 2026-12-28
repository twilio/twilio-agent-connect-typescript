import { describe, it, expect } from 'vitest';
import { Writable } from 'node:stream';
import pino from 'pino';
import { withLogTags } from '../packages/core/src/lib/logger';

describe('withLogTags', () => {
  it('does not read the fields of a call below the log level', () => {
    const records: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, cb) {
        records.push(String(chunk));
        cb();
      },
    });
    const logger = withLogTags(pino({ level: 'info' }, stream), {
      accountSid: 'AC' + 'a'.repeat(32),
    });
    const fields = {
      get expensive(): string {
        throw new Error('getter read');
      },
    };

    expect(() => logger.debug(fields, 'skipped')).not.toThrow();
    expect(records).toEqual([]);
  });
});
