import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { AxiosError, AxiosHeaders } from 'axios';
import { Writable } from 'node:stream';
import pino from 'pino';
import { resolve } from 'node:path';
import ts from 'typescript';
import { ZodError } from 'zod';

const { mockShutdownAnalytics } = vi.hoisted(() => ({
  mockShutdownAnalytics: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../packages/core/src/lib/analytics', async importOriginal => ({
  ...(await importOriginal<typeof import('../packages/core/src/lib/analytics')>()),
  shutdownAnalytics: mockShutdownAnalytics,
}));

import {
  TAC,
  TACConfig,
  VoiceChannel,
  createTACInstanceCache,
  createLogger,
  TACBuildBackoffError,
  type TACInstanceCache,
  type TACInstanceCacheOptions,
} from '@twilio/tac-core';

const sid = (n: number): string => 'AC' + n.toString(16).padStart(32, '0');
const A = sid(1);
const B = sid(2);
const C = sid(3);

interface Tenant {
  agent: string;
}

function tenantConfig(accountSid: string) {
  return {
    accountSid,
    authToken: `token-${accountSid}`,
    apiKey: 'SKkey',
    apiSecret: 'secret',
    phoneNumber: '+15555550100',
    voicePublicDomain: 'agents.example.com',
  };
}

const MINUTE = 60_000;

const WRONG_RESULT_SHAPE =
  'Tenant resolver must return a result with a config, or nothing for an account that is not a tenant';

/** A pino logger whose records are parsed into `records`. */
function recordingLogger(): { logger: pino.Logger; records: Array<Record<string, unknown>> } {
  const records: Array<Record<string, unknown>> = [];
  const stream = new Writable({
    write(chunk, _encoding, cb) {
      records.push(JSON.parse(String(chunk)) as Record<string, unknown>);
      cb();
    },
  });
  return { logger: pino({ level: 'debug' }, stream), records };
}

describe('createTACInstanceCache', () => {
  let tenants: Map<string, Tenant>;
  let resolver: ReturnType<typeof vi.fn>;
  let configure: ReturnType<typeof vi.fn>;
  let cache: TACInstanceCache | undefined;

  function makeCache(overrides: Partial<TACInstanceCacheOptions<Tenant>> = {}): TACInstanceCache {
    cache = createTACInstanceCache<Tenant>({
      getTACConfigurationForAccountSid: resolver,
      configureTACInstance: configure,
      ...overrides,
    });
    return cache;
  }

  beforeEach(() => {
    vi.useFakeTimers({ now: 0 });
    // No backoff jitter unless a test asks for it.
    vi.spyOn(Math, 'random').mockReturnValue(0.999999);
    mockShutdownAnalytics.mockClear();
    tenants = new Map([
      [A, { agent: 'alpha' }],
      [B, { agent: 'bravo' }],
      [C, { agent: 'charlie' }],
    ]);
    resolver = vi.fn(async (accountSid: string) => {
      const tenant = tenants.get(accountSid);
      if (!tenant) return undefined;
      return { config: tenantConfig(accountSid), context: tenant };
    });
    configure = vi.fn();
  });

  afterEach(async () => {
    await cache?.shutdown();
    cache = undefined;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe('building', () => {
    it('builds a TAC from the resolver and passes the context to configureTACInstance', async () => {
      const tenantsCache = makeCache();
      const tac = await tenantsCache.getTAC(A);

      expect(tac).toBeInstanceOf(TAC);
      expect(tac!.getConfig().accountSid).toBe(A);
      expect(tac!.getConfig().authToken).toBe(`token-${A}`);
      expect(configure).toHaveBeenCalledWith(tac, A, { agent: 'alpha' });
    });

    it('turns on accountSid tagging for every TAC it builds', async () => {
      const tac = await makeCache().getTAC(A);
      expect(tac!.getConfig().callEventUrl('status')).toContain(`accountSid=${A}`);
    });

    it('fills in accountSid when the resolver leaves it out', async () => {
      resolver.mockImplementation(async (accountSid: string) => {
        const { accountSid: _omit, ...rest } = tenantConfig(accountSid);
        return { config: rest, context: { agent: 'x' } };
      });
      const tac = await makeCache().getTAC(A);
      expect(tac!.getConfig().accountSid).toBe(A);
    });

    it('rejects a config whose accountSid names another account', async () => {
      resolver.mockResolvedValue({ config: tenantConfig(B), context: { agent: 'x' } });
      await expect(makeCache().getTAC(A)).rejects.toThrow(
        new Error(`Tenant resolver returned a config for ${B} when asked for ${A}`)
      );
    });

    it.each([
      ['a bare config', () => tenantConfig(A)],
      ['a bare TACConfig', () => new TACConfig(tenantConfig(A))],
      ['false', () => false],
      ['0', () => 0],
      ['an empty string', () => ''],
      ['a result whose config is not an object', () => ({ config: 'not a config' })],
      ['a result whose config is an array', () => ({ config: [] })],
    ])('rejects %s from the resolver with a TypeError', async (_name, result) => {
      resolver.mockResolvedValue(result());
      const tenantsCache = makeCache();
      const error: unknown = await tenantsCache.getTAC(A).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(TypeError);
      expect((error as Error).message).toBe(WRONG_RESULT_SHAPE);
      expect(tenantsCache.size).toBe(0);
    });

    it('treats null like undefined: not a tenant', async () => {
      resolver.mockResolvedValue(null);
      expect(await makeCache().getTAC(A)).toBeUndefined();
    });

    it('builds from a TACConfig instance without changing it', async () => {
      const config = new TACConfig(tenantConfig(A));
      resolver.mockResolvedValue({ config, context: { agent: 'x' } });
      const tac = await makeCache().getTAC(A);
      expect(tac!.getConfig().authToken).toBe(`token-${A}`);
      expect(tac!.getConfig().callEventUrl('status')).toContain(`accountSid=${A}`);
      expect(config.callEventUrl('status')).not.toContain('accountSid=');
    });

    it('rejects an invalid config', async () => {
      resolver.mockResolvedValue({
        config: { ...tenantConfig(A), authToken: '' },
        context: { agent: 'x' },
      });
      await expect(makeCache().getTAC(A)).rejects.toThrow(/^Invalid configuration: authToken: /);
    });

    it('leaves the config values out of an invalid config error', async () => {
      resolver.mockResolvedValue({ config: { authToken: 'token-a' }, context: { agent: 'x' } });
      const error: unknown = await makeCache()
        .getTAC(A)
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(ZodError);
      const message = (error as Error).message;
      expect(message).toMatch(/^Invalid configuration: /);
      expect(message).toContain('apiKey');
      expect(message).not.toContain('token-a');
    });

    it('awaits an async configureTACInstance before returning the TAC', async () => {
      let configured = false;
      configure.mockImplementation(async () => {
        await Promise.resolve();
        configured = true;
      });
      await makeCache().getTAC(A);
      expect(configured).toBe(true);
    });

    it('gives each TAC a logger tagged with its accountSid', async () => {
      const logger = createLogger({ name: 'test' });
      const child = vi.spyOn(logger, 'child');
      await makeCache({ logger }).getTAC(A);
      expect(child).toHaveBeenCalledWith({ accountSid: A });
    });

    it('types a resolver that returns null, and requires a context its type does not allow to be missing', () => {
      const root = resolve(__dirname, '..');
      const file = resolve(root, 'resolver-types.ts');
      const source = [
        "import { createTACInstanceCache, type TACConfigurationResult } from '@twilio/tac-core';",
        'type Tenant = { name: string };',
        "const config = { authToken: 'token-a' } as TACConfigurationResult<Tenant>['config'];",
        'createTACInstanceCache<Tenant>({',
        '  getTACConfigurationForAccountSid: () => null,',
        '  configureTACInstance: () => {},',
        '});',
        'createTACInstanceCache<Tenant>({',
        '  getTACConfigurationForAccountSid: async () => null,',
        '  configureTACInstance: () => {},',
        '});',
        'export const missing: TACConfigurationResult<Tenant> = { config };',
      ].join('\n');
      const { config } = ts.readConfigFile(resolve(root, 'tsconfig.json'), ts.sys.readFile);
      const { options } = ts.parseJsonConfigFileContent(config, ts.sys, root);
      const host = ts.createCompilerHost(options);
      const getSourceFile = host.getSourceFile.bind(host);
      host.getSourceFile = (name, version, ...rest) =>
        resolve(name) === file
          ? ts.createSourceFile(name, source, version)
          : getSourceFile(name, version, ...rest);
      const program = ts.createProgram([file], { ...options, noEmit: true }, host);
      const errors = ts
        .getPreEmitDiagnostics(program)
        .filter(d => d.file && resolve(d.file.fileName) === file)
        .map(d => d.file!.getLineAndCharacterOfPosition(d.start!).line + 1);
      expect(errors).toEqual([12]);
    }, 30_000);

    it('allows a resolver with no context', async () => {
      const noContext = createTACInstanceCache({
        getTACConfigurationForAccountSid: async accountSid => ({
          config: tenantConfig(accountSid),
        }),
        configureTACInstance: configure,
      });
      const tac = await noContext.getTAC(A);
      expect(configure).toHaveBeenCalledWith(tac, A, undefined);
      await noContext.shutdown();
    });
  });

  describe('caching', () => {
    it('returns the cached TAC without calling the resolver again', async () => {
      const tenantsCache = makeCache();
      const first = await tenantsCache.getTAC(A);
      const second = await tenantsCache.getTAC(A);
      expect(second).toBe(first);
      expect(resolver).toHaveBeenCalledTimes(1);
      expect(configure).toHaveBeenCalledTimes(1);
    });

    it('shares one build between concurrent first requests', async () => {
      const create = vi.spyOn(TAC, 'create');
      const tenantsCache = makeCache();
      const [x, y, z] = await Promise.all([
        tenantsCache.getTAC(A),
        tenantsCache.getTAC(A),
        tenantsCache.getTAC(A),
      ]);
      expect(x).toBe(y);
      expect(y).toBe(z);
      expect(resolver).toHaveBeenCalledTimes(1);
      expect(create).toHaveBeenCalledTimes(1);
    });

    describe('a request that starts as the shared lookup ends', () => {
      // Each resolver call waits on its own gate. The second request starts
      // `hops` microtasks after the first lookup ends, so some land between
      // the lookup ending and its build starting.
      function gatedLookups(gates: Array<Promise<void>>): void {
        let calls = 0;
        resolver.mockImplementation(async (accountSid: string) => {
          await gates[calls++];
          return { config: tenantConfig(accountSid), context: tenants.get(accountSid)! };
        });
      }

      async function startAfter(gate: Promise<void>, hops: number): Promise<void> {
        await gate;
        for (let i = 0; i < hops; i++) await Promise.resolve();
      }

      it('joins the build', async () => {
        for (let hops = 0; hops < 10; hops++) {
          let open!: () => void;
          const gate = new Promise<void>(resolve => (open = resolve));
          gatedLookups([gate, Promise.resolve()]);
          configure.mockClear();
          const tenantsCache = makeCache();
          const first = tenantsCache.getTAC(A);
          const second = startAfter(gate, hops).then(() => tenantsCache.getTAC(A));
          open();
          expect(await second).toBe(await first);
          expect(configure).toHaveBeenCalledTimes(1);
          await tenantsCache.shutdown();
        }
      });

      it('reuses the TAC its build made', async () => {
        for (let hops = 0; hops < 10; hops++) {
          let openFirst!: () => void;
          let openSecond!: () => void;
          const firstGate = new Promise<void>(resolve => (openFirst = resolve));
          const secondGate = new Promise<void>(resolve => (openSecond = resolve));
          gatedLookups([firstGate, secondGate]);
          configure.mockClear();
          const tenantsCache = makeCache();
          const first = tenantsCache.getTAC(A);
          const second = startAfter(firstGate, hops).then(() => tenantsCache.getTAC(A));
          openFirst();
          const built = await first;
          openSecond();
          expect(await second).toBe(built);
          expect(configure).toHaveBeenCalledTimes(1);
          expect(tenantsCache.size).toBe(1);
          await tenantsCache.shutdown();
        }
      });
    });

    it('keeps tenants apart', async () => {
      const tenantsCache = makeCache();
      const a = await tenantsCache.getTAC(A);
      const b = await tenantsCache.getTAC(B);
      expect(a).not.toBe(b);
      expect(b!.getConfig().authToken).toBe(`token-${B}`);
      expect(tenantsCache.size).toBe(2);
    });
  });

  describe('signature check', () => {
    it("checks the tenant's auth token before building", async () => {
      const verify = vi.fn(() => true);
      expect(await makeCache().getTAC(A, verify)).toBeInstanceOf(TAC);
      expect(verify).toHaveBeenCalledWith(`token-${A}`);
      expect(configure).toHaveBeenCalledTimes(1);
    });

    it('checks the auth token of a TACConfig', async () => {
      resolver.mockResolvedValue({
        config: new TACConfig(tenantConfig(A)),
        context: { agent: 'x' },
      });
      const tenantsCache = makeCache();
      const seen: string[] = [];
      expect(await tenantsCache.getTAC(A, token => (seen.push(token), false))).toBeUndefined();
      expect(await tenantsCache.getTAC(A, token => token === `token-${A}`)).toBeInstanceOf(TAC);
      expect(seen).toEqual([`token-${A}`]);
    });

    it('builds nothing for a rejected request', async () => {
      const tenantsCache = makeCache();
      expect(await tenantsCache.getTAC(A, () => false)).toBeUndefined();
      expect(configure).not.toHaveBeenCalled();
      expect(tenantsCache.size).toBe(0);
      // Not remembered as unknown: a signed request still gets the TAC.
      expect(await tenantsCache.getTAC(A, () => true)).toBeInstanceOf(TAC);
      expect(resolver).toHaveBeenCalledTimes(2);
    });

    it('does not let a forged request fail a real one sharing the lookup', async () => {
      const tenantsCache = makeCache();
      const [forged, real] = await Promise.all([
        tenantsCache.getTAC(A, () => false),
        tenantsCache.getTAC(A, () => true),
      ]);
      expect(forged).toBeUndefined();
      expect(real).toBeInstanceOf(TAC);
      expect(resolver).toHaveBeenCalledTimes(1);
      expect(configure).toHaveBeenCalledTimes(1);
    });

    it('does not back off after a failed lookup for a checked request', async () => {
      resolver.mockRejectedValueOnce(new Error('throttled'));
      const tenantsCache = makeCache();
      await expect(tenantsCache.getTAC(A, () => false)).rejects.toThrow('throttled');
      expect(await tenantsCache.getTAC(A, () => true)).toBeInstanceOf(TAC);
    });

    it('backs off after a failed lookup a trusted call shares', async () => {
      resolver.mockRejectedValueOnce(new Error('down'));
      const tenantsCache = makeCache();
      const checked = tenantsCache.getTAC(A, () => true);
      const trusted = tenantsCache.getTAC(A);
      await expect(checked).rejects.toThrow('down');
      await expect(trusted).rejects.toThrow('down');
      await expect(tenantsCache.getTAC(A, () => true)).rejects.toThrow(/backing off/i);
    });

    it('builds nothing and backs nothing off for a forged request to a tenant with an invalid config', async () => {
      const { logger, records } = recordingLogger();
      resolver.mockResolvedValue({
        config: { accountSid: A, authToken: `token-${A}` },
        context: { agent: 'x' },
      });
      const tenantsCache = makeCache({ logger });
      expect(await tenantsCache.getTAC(A, () => false)).toBeUndefined();
      expect(records.some(r => r.msg === 'TAC build failed')).toBe(false);
      expect(configure).not.toHaveBeenCalled();
      // Not backed off: the next call reaches the build and fails validation there.
      await expect(tenantsCache.getTAC(A)).rejects.toThrow(/^Invalid configuration: /);
      expect(records.some(r => r.msg === 'TAC build failed')).toBe(true);
    });

    it('fails the build and backs off for a verified request to a tenant with an invalid config', async () => {
      resolver.mockResolvedValue({
        config: { accountSid: A, authToken: `token-${A}` },
        context: { agent: 'x' },
      });
      const tenantsCache = makeCache();
      const verify = (token: string): boolean => token === `token-${A}`;
      await expect(tenantsCache.getTAC(A, verify)).rejects.toThrow(/^Invalid configuration: /);
      await expect(tenantsCache.getTAC(A, verify)).rejects.toThrow(/backing off/i);
    });

    it.each([
      ['missing', undefined],
      ['not a string', 123],
    ])('does not verify a request when the auth token is %s', async (_name, authToken) => {
      const { authToken: _omit, ...rest } = tenantConfig(A);
      resolver.mockResolvedValue({
        config: authToken === undefined ? rest : { ...rest, authToken },
        context: { agent: 'x' },
      });
      const verify = vi.fn(() => true);
      const tenantsCache = makeCache();
      expect(await tenantsCache.getTAC(A, verify)).toBeUndefined();
      expect(verify).not.toHaveBeenCalled();
      expect(configure).not.toHaveBeenCalled();
      expect(tenantsCache.size).toBe(0);
    });

    it('checks requests that arrive during the build', async () => {
      let finish!: () => void;
      configure.mockImplementationOnce(() => new Promise<void>(resolve => (finish = resolve)));
      const tenantsCache = makeCache();
      const real = tenantsCache.getTAC(A, () => true);
      await vi.waitFor(() => expect(configure).toHaveBeenCalledTimes(1));

      expect(await tenantsCache.getTAC(A, () => false)).toBeUndefined();
      finish();
      expect(await real).toBeInstanceOf(TAC);
      expect(resolver).toHaveBeenCalledTimes(1);
    });
  });

  describe('unknown accounts', () => {
    it('returns undefined for an account the resolver does not know', async () => {
      expect(await makeCache().getTAC(sid(99))).toBeUndefined();
    });

    it('remembers an unknown account for unknownAccountTtlMs', async () => {
      const tenantsCache = makeCache({ unknownAccountTtlMs: 10_000 });
      await tenantsCache.getTAC(sid(99));
      await tenantsCache.getTAC(sid(99));
      expect(resolver).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(10_001);
      await tenantsCache.getTAC(sid(99));
      expect(resolver).toHaveBeenCalledTimes(2);
    });

    it('shares one lookup between concurrent requests for an unknown account', async () => {
      const tenantsCache = makeCache();
      await Promise.all([tenantsCache.getTAC(sid(99)), tenantsCache.getTAC(sid(99))]);
      expect(resolver).toHaveBeenCalledTimes(1);
    });

    it('picks up a newly added tenant after invalidate', async () => {
      const tenantsCache = makeCache();
      expect(await tenantsCache.getTAC(sid(99))).toBeUndefined();
      tenants.set(sid(99), { agent: 'new' });
      tenantsCache.invalidate(sid(99));
      expect(await tenantsCache.getTAC(sid(99))).toBeInstanceOf(TAC);
    });

    it('forgets the oldest unknown account past 10,000', async () => {
      const tenantsCache = makeCache();
      for (let n = 1_000; n < 11_001; n++) await tenantsCache.getTAC(sid(n));
      expect(resolver).toHaveBeenCalledTimes(10_001);

      await tenantsCache.getTAC(sid(11_000));
      expect(resolver).toHaveBeenCalledTimes(10_001);
      await tenantsCache.getTAC(sid(1_000));
      expect(resolver).toHaveBeenCalledTimes(10_002);
    });

    it('does not count unknown accounts toward maxTenants', async () => {
      const tenantsCache = makeCache({ maxTenants: 1 });
      await tenantsCache.getTAC(sid(99));
      const a = await tenantsCache.getTAC(A);
      expect(tenantsCache.size).toBe(1);
      expect(await tenantsCache.getTAC(A)).toBe(a);
    });
  });

  describe('build failures', () => {
    it('rejects, does not cache the failure, and backs off before retrying', async () => {
      resolver.mockRejectedValueOnce(new Error('db down'));
      const tenantsCache = makeCache({ buildRetryBackoffMs: { initial: 1_000, max: 8_000 } });

      await expect(tenantsCache.getTAC(A)).rejects.toThrow('db down');
      // Inside the backoff: rejects without calling the resolver
      await expect(tenantsCache.getTAC(A)).rejects.toThrow(/backing off/i);
      expect(resolver).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(1_001);
      expect(await tenantsCache.getTAC(A)).toBeInstanceOf(TAC);
      expect(resolver).toHaveBeenCalledTimes(2);
    });

    it('doubles the backoff on repeated failures, up to the max', async () => {
      resolver.mockRejectedValue(new Error('db down'));
      const tenantsCache = makeCache({ buildRetryBackoffMs: { initial: 1_000, max: 3_000 } });

      await expect(tenantsCache.getTAC(A)).rejects.toThrow('db down');
      vi.advanceTimersByTime(1_001);
      await expect(tenantsCache.getTAC(A)).rejects.toThrow('db down'); // backoff now 2s
      vi.advanceTimersByTime(1_500);
      await expect(tenantsCache.getTAC(A)).rejects.toThrow(/backing off/i);
      vi.advanceTimersByTime(600);
      await expect(tenantsCache.getTAC(A)).rejects.toThrow('db down'); // backoff now capped at 3s
      vi.advanceTimersByTime(2_900);
      await expect(tenantsCache.getTAC(A)).rejects.toThrow(/backing off/i);
      vi.advanceTimersByTime(200);
      await expect(tenantsCache.getTAC(A)).rejects.toThrow('db down');
      expect(resolver).toHaveBeenCalledTimes(4);
    });

    it('shortens each wait by up to half, at random', async () => {
      vi.mocked(Math.random).mockReturnValue(0);
      resolver.mockRejectedValue(new Error('db down'));
      const tenantsCache = makeCache({ buildRetryBackoffMs: { initial: 1_000, max: 8_000 } });

      await expect(tenantsCache.getTAC(A)).rejects.toThrow('db down');
      vi.advanceTimersByTime(499);
      await expect(tenantsCache.getTAC(A)).rejects.toThrow(/backing off/i);
      vi.advanceTimersByTime(2);
      await expect(tenantsCache.getTAC(A)).rejects.toThrow('db down');
      expect(resolver).toHaveBeenCalledTimes(2);
    });

    it('forgets a failure one backoff period after its retry time', async () => {
      resolver
        .mockRejectedValueOnce(new Error('db down'))
        .mockRejectedValueOnce(new Error('again'));
      const tenantsCache = makeCache({
        buildRetryBackoffMs: { initial: 1_000, max: 60_000 },
        sweepIntervalMs: 2_000,
      });
      await expect(tenantsCache.getTAC(A)).rejects.toThrow('db down');
      vi.advanceTimersByTime(2_000); // retry at 1 s, forgotten at 1 s + 1 s
      await expect(tenantsCache.getTAC(A)).rejects.toThrow('again');
      vi.advanceTimersByTime(1_000); // the initial 1 s again, not 2 s
      expect(await tenantsCache.getTAC(A)).toBeInstanceOf(TAC);
    });

    it('purges expired unknown and failure records at the sweep', async () => {
      const tenantsCache = makeCache({
        unknownAccountTtlMs: 60_000,
        buildRetryBackoffMs: { initial: 1_000, max: 4_000 },
        sweepIntervalMs: 60_000,
      });
      await tenantsCache.getTAC(sid(99));
      resolver
        .mockRejectedValueOnce(new Error('db down'))
        .mockRejectedValueOnce(new Error('again'));
      await expect(tenantsCache.getTAC(A)).rejects.toThrow('db down');
      vi.advanceTimersByTime(60_000);

      await expect(tenantsCache.getTAC(A)).rejects.toThrow('again');
      vi.advanceTimersByTime(1_000); // the initial wait: the first failure was purged
      expect(await tenantsCache.getTAC(A)).toBeInstanceOf(TAC);
      expect(await tenantsCache.getTAC(sid(99))).toBeUndefined();
      expect(resolver).toHaveBeenCalledTimes(5);
    });

    it('forgets a failure when the account turns out not to be a tenant', async () => {
      const tenantsCache = makeCache({
        unknownAccountTtlMs: 0,
        buildRetryBackoffMs: { initial: 1_000, max: 60_000 },
      });
      resolver.mockRejectedValueOnce(new Error('db down'));
      await expect(tenantsCache.getTAC(A)).rejects.toThrow('db down');
      vi.advanceTimersByTime(1_000);
      resolver.mockResolvedValueOnce(undefined);
      expect(await tenantsCache.getTAC(A)).toBeUndefined();
      resolver.mockRejectedValueOnce(new Error('down again'));
      await expect(tenantsCache.getTAC(A)).rejects.toThrow('down again');
      vi.advanceTimersByTime(1_000); // the initial wait, not a doubled one
      expect(await tenantsCache.getTAC(A)).toBeInstanceOf(TAC);
    });

    it('lowers the initial backoff to a max set alone below it', async () => {
      resolver
        .mockRejectedValueOnce(new Error('db down'))
        .mockRejectedValueOnce(new Error('again'));
      const tenantsCache = makeCache({ buildRetryBackoffMs: { max: 500 } });
      await expect(tenantsCache.getTAC(A)).rejects.toThrow('db down');
      vi.advanceTimersByTime(250);
      await expect(tenantsCache.getTAC(A)).rejects.toThrow(/backing off/i);
      vi.advanceTimersByTime(250);
      await expect(tenantsCache.getTAC(A)).rejects.toThrow('again');
      vi.advanceTimersByTime(500); // still 500 ms: the max
      expect(await tenantsCache.getTAC(A)).toBeInstanceOf(TAC);
    });

    it('raises the max backoff to an initial set alone above it', async () => {
      resolver
        .mockRejectedValueOnce(new Error('db down'))
        .mockRejectedValueOnce(new Error('again'));
      const tenantsCache = makeCache({ buildRetryBackoffMs: { initial: 120_000 } });
      await expect(tenantsCache.getTAC(A)).rejects.toThrow('db down');
      vi.advanceTimersByTime(119_000);
      await expect(tenantsCache.getTAC(A)).rejects.toThrow(/backing off/i);
      vi.advanceTimersByTime(1_000);
      await expect(tenantsCache.getTAC(A)).rejects.toThrow('again');
      vi.advanceTimersByTime(119_000); // stays at 120 s: the max rose to the initial
      await expect(tenantsCache.getTAC(A)).rejects.toThrow(/backing off/i);
      vi.advanceTimersByTime(1_000);
      expect(await tenantsCache.getTAC(A)).toBeInstanceOf(TAC);
    });

    it('logs an HTTP error without its request headers', async () => {
      const logger = createLogger({ name: 'test' });
      const logged = vi.spyOn(logger, 'error');
      const headers = new AxiosHeaders({ Authorization: 'Basic c2VjcmV0' });
      resolver.mockRejectedValueOnce(
        new AxiosError('Request failed', 'ERR_BAD_RESPONSE', { headers })
      );
      await expect(makeCache({ logger }).getTAC(A)).rejects.toThrow('Request failed');

      const [fields] = logged.mock.calls.find(call => call[1] === 'TAC build failed')!;
      expect(fields).toMatchObject({ accountSid: A, error: 'Request failed' });
      expect(JSON.stringify(fields)).not.toContain('c2VjcmV0');
    });

    it('masks its own logs when given an app logger', async () => {
      const { logger, records } = recordingLogger();
      resolver.mockRejectedValueOnce(
        new Error('lookup failed for +15555550100 and person@example.com')
      );
      await expect(makeCache({ logger }).getTAC(A)).rejects.toThrow('lookup failed');

      expect(records.some(r => r.msg === 'TAC build failed')).toBe(true);
      expect(JSON.stringify(records)).not.toContain('+15555550100');
      expect(JSON.stringify(records)).not.toContain('person@example.com');
    });

    it('logs a failed build with its error message and stack', async () => {
      const { logger, records } = recordingLogger();
      resolver.mockRejectedValueOnce(new Error('db down'));
      await expect(
        makeCache({ logger, buildRetryBackoffMs: { initial: 2_000, max: 8_000 } }).getTAC(A)
      ).rejects.toThrow('db down');

      const failed = records.find(r => r.msg === 'TAC build failed')!;
      expect(failed).toMatchObject({ accountSid: A, waitMs: 2_000 });
      const err = failed.err as { message: string; stack: string };
      expect(err.message).toBe('db down');
      expect(err.stack).toContain('db down');
    });

    it('names the account and the wait in ms in the backoff error', async () => {
      resolver.mockRejectedValueOnce(new Error('db down'));
      const tenantsCache = makeCache({ buildRetryBackoffMs: { initial: 1_000, max: 8_000 } });
      await expect(tenantsCache.getTAC(A)).rejects.toThrow('db down');
      vi.advanceTimersByTime(250);
      const rejection = tenantsCache.getTAC(A);
      await expect(rejection).rejects.toThrow(
        `TAC build for ${A} failed recently; backing off for 750 ms`
      );
      await expect(rejection).rejects.toBeInstanceOf(TACBuildBackoffError);
    });

    it('keeps the backoff of a replacement build when an invalidated one finishes later', async () => {
      let finishStale!: (value: unknown) => void;
      resolver
        .mockImplementationOnce(() => new Promise(resolve => (finishStale = resolve)))
        .mockRejectedValueOnce(new Error('db down'));
      const tenantsCache = makeCache();
      const stale = tenantsCache.getTAC(A);
      await vi.advanceTimersByTimeAsync(0);
      tenantsCache.invalidate(A);
      await expect(tenantsCache.getTAC(A)).rejects.toThrow('db down');

      finishStale({ config: tenantConfig(A), context: tenants.get(A) });
      await stale;
      await expect(tenantsCache.getTAC(A)).rejects.toThrow(/backing off/i);
      expect(resolver).toHaveBeenCalledTimes(2);
    });

    it('resets the backoff after a successful build', async () => {
      resolver.mockRejectedValueOnce(new Error('db down'));
      const tenantsCache = makeCache({ buildRetryBackoffMs: { initial: 1_000, max: 60_000 } });
      await expect(tenantsCache.getTAC(A)).rejects.toThrow();
      vi.advanceTimersByTime(1_001);
      await tenantsCache.getTAC(A);

      tenantsCache.invalidate(A);
      resolver.mockRejectedValueOnce(new Error('db down again'));
      await expect(tenantsCache.getTAC(A)).rejects.toThrow('db down again');
      vi.advanceTimersByTime(1_001); // the initial backoff, not a doubled one
      expect(await tenantsCache.getTAC(A)).toBeInstanceOf(TAC);
    });

    it('backs off per account, so one failing tenant does not block others', async () => {
      resolver.mockRejectedValueOnce(new Error('db down'));
      const tenantsCache = makeCache();
      await expect(tenantsCache.getTAC(A)).rejects.toThrow();
      expect(await tenantsCache.getTAC(B)).toBeInstanceOf(TAC);
    });

    it('fails the build and caches nothing when configureTACInstance throws', async () => {
      const shutdown = vi.spyOn(TAC.prototype, 'shutdown');
      configure.mockImplementationOnce(() => {
        throw new Error('bad agent');
      });
      const tenantsCache = makeCache();
      await expect(tenantsCache.getTAC(A)).rejects.toThrow('bad agent');
      await vi.advanceTimersByTimeAsync(0);
      expect(shutdown).not.toHaveBeenCalled();
      expect(tenantsCache.size).toBe(0);
    });

    it('fails every concurrent waiter of a failed build', async () => {
      resolver.mockRejectedValueOnce(new Error('db down'));
      const tenantsCache = makeCache();
      const results = await Promise.allSettled([tenantsCache.getTAC(A), tenantsCache.getTAC(A)]);
      expect(results.map(r => r.status)).toEqual(['rejected', 'rejected']);
      expect(resolver).toHaveBeenCalledTimes(1);
    });

    it('invalidate clears the backoff', async () => {
      resolver.mockRejectedValueOnce(new Error('db down'));
      const tenantsCache = makeCache();
      await expect(tenantsCache.getTAC(A)).rejects.toThrow();
      tenantsCache.invalidate(A);
      expect(await tenantsCache.getTAC(A)).toBeInstanceOf(TAC);
    });
  });

  describe('maxTenants', () => {
    it('evicts the least recently used idle TAC when over the cap', async () => {
      const tenantsCache = makeCache({ maxTenants: 2 });
      const a = await tenantsCache.getTAC(A);
      vi.advanceTimersByTime(10);
      const b = await tenantsCache.getTAC(B);
      vi.advanceTimersByTime(10);
      await tenantsCache.getTAC(A); // A is now the most recently used
      vi.advanceTimersByTime(10);

      await tenantsCache.getTAC(C);
      await vi.advanceTimersByTimeAsync(0);

      expect(tenantsCache.size).toBe(2);
      expect(await tenantsCache.getTAC(A)).toBe(a);
      expect(await tenantsCache.getTAC(B)).not.toBe(b);
    });

    it('breaks ties by insertion order', async () => {
      const tenantsCache = makeCache({ maxTenants: 2 });
      const b = await tenantsCache.getTAC(B);
      const a = await tenantsCache.getTAC(A);
      await vi.advanceTimersByTimeAsync(0);
      await tenantsCache.getTAC(C);
      expect(tenantsCache.size).toBe(2);
      expect(await tenantsCache.getTAC(A)).toBe(a);
      expect(await tenantsCache.getTAC(B)).not.toBe(b);
    });

    it('never evicts a busy TAC, and runs over the cap instead', async () => {
      const tenantsCache = makeCache({ maxTenants: 1 });
      const a = await tenantsCache.getTAC(A);
      const release = a!.trackActivity();
      const shutdownA = vi.spyOn(a!, 'shutdown');

      await tenantsCache.getTAC(B);
      expect(shutdownA).not.toHaveBeenCalled();
      expect(tenantsCache.size).toBe(2);
      expect(await tenantsCache.getTAC(A)).toBe(a);

      release();
    });

    it('trims back to the cap once busy TACs go idle', async () => {
      const tenantsCache = makeCache({ maxTenants: 1, sweepIntervalMs: 1_000 });
      const a = await tenantsCache.getTAC(A);
      const release = a!.trackActivity();
      const b = await tenantsCache.getTAC(B);
      const releaseB = b!.trackActivity();
      vi.advanceTimersByTime(10);
      expect(tenantsCache.size).toBe(2);

      release();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(tenantsCache.size).toBe(1);
      releaseB();
    });

    it('warns once while every TAC is busy, and again after dropping back under the cap', async () => {
      const message =
        'Every cached TAC is busy; holding more than the tenant limit until some go idle';
      const { logger, records } = recordingLogger();
      const tenantsCache = makeCache({ logger, maxTenants: 1, sweepIntervalMs: 1_000 });
      const releaseA = (await tenantsCache.getTAC(A))!.trackActivity();
      const releaseB = (await tenantsCache.getTAC(B))!.trackActivity();
      await tenantsCache.getTAC(C);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(records.filter(r => r.msg === message)).toHaveLength(1);
      expect(records.find(r => r.msg === message)).not.toHaveProperty('accountSid');

      releaseA();
      releaseB();
      await vi.advanceTimersByTimeAsync(1_000);
      (await tenantsCache.getTAC(A))!.trackActivity();
      await tenantsCache.getTAC(B);
      expect(records.filter(r => r.msg === message)).toHaveLength(2);
    });

    it('warns again when invalidate drops back under the cap before a sweep', async () => {
      const message =
        'Every cached TAC is busy; holding more than the tenant limit until some go idle';
      const { logger, records } = recordingLogger();
      const tenantsCache = makeCache({ logger, maxTenants: 1, sweepIntervalMs: 60_000 });
      (await tenantsCache.getTAC(A))!.trackActivity();
      (await tenantsCache.getTAC(B))!.trackActivity();
      expect(records.filter(r => r.msg === message)).toHaveLength(1);

      tenantsCache.invalidate(B);
      (await tenantsCache.getTAC(B))!.trackActivity();
      await tenantsCache.getTAC(C);
      expect(records.filter(r => r.msg === message)).toHaveLength(2);
    });

    it('logs evictions with reason idle, invalidate and maxTenants', async () => {
      const { logger, records } = recordingLogger();
      const tenantsCache = makeCache({
        logger,
        maxTenants: 1,
        idleTimeoutMs: 10_000,
        sweepIntervalMs: 10_000,
      });
      await tenantsCache.getTAC(A);
      vi.advanceTimersByTime(1);
      await tenantsCache.getTAC(B); // evicts A over the cap
      tenantsCache.invalidate(B);
      await tenantsCache.getTAC(C);
      await vi.advanceTimersByTimeAsync(20_000);

      const evictions = records
        .filter(r => r.msg === 'Evicting TAC')
        .map(r => [r.accountSid, r.reason]);
      expect(evictions).toEqual([
        [A, 'maxTenants'],
        [B, 'invalidate'],
        [C, 'idle'],
      ]);
    });

    it('never evicts the TAC it just built', async () => {
      const tenantsCache = makeCache({ maxTenants: 1 });
      const [, b] = await Promise.all([tenantsCache.getTAC(A), tenantsCache.getTAC(B)]);
      await vi.advanceTimersByTimeAsync(0);
      expect(tenantsCache.size).toBe(1);
      expect(await tenantsCache.getTAC(B)).toBe(b);
    });

    it('does not evict a new TAC before the requests waiting on its build can mark it busy', async () => {
      const tenantsCache = makeCache({ maxTenants: 1 });
      const [a, b] = await Promise.all([tenantsCache.getTAC(A), tenantsCache.getTAC(B)]);
      const releaseA = a!.trackActivity();
      const releaseB = b!.trackActivity();
      await vi.advanceTimersByTimeAsync(0);

      expect(tenantsCache.size).toBe(2);
      expect(await tenantsCache.getTAC(A)).toBe(a);
      expect(resolver).toHaveBeenCalledTimes(2);
      releaseA();
      releaseB();
    });

    it('claims a new TAC even when no request picks it up', async () => {
      const tenantsCache = makeCache({ maxTenants: 1 });
      void tenantsCache.getTAC(A);
      await vi.advanceTimersByTimeAsync(0);
      vi.advanceTimersByTime(1);
      await tenantsCache.getTAC(B);
      expect(tenantsCache.size).toBe(1);
      expect(resolver).toHaveBeenCalledTimes(2);
      await tenantsCache.getTAC(A);
      expect(resolver).toHaveBeenCalledTimes(3);
    });

    it('forgets an evicted TAC without shutting it down', async () => {
      const tenantsCache = makeCache({ maxTenants: 1 });
      configure.mockImplementation((tac: TAC) => tac.registerChannel(new VoiceChannel(tac)));
      const a = await tenantsCache.getTAC(A);
      await vi.advanceTimersByTimeAsync(0);
      const shutdownA = vi.spyOn(a!, 'shutdown');
      // A request receives A, then B's build evicts A before the request's work ends
      const [handedOut] = await Promise.all([tenantsCache.getTAC(A), tenantsCache.getTAC(B)]);
      handedOut!.trackActivity()();
      await vi.advanceTimersByTimeAsync(0);
      expect(tenantsCache.size).toBe(1);
      expect(shutdownA).not.toHaveBeenCalled();
      expect(a!.getChannel('voice')).toBeDefined();
    });
  });

  describe('idle eviction', () => {
    it('evicts a TAC idle longer than idleTimeoutMs', async () => {
      const tenantsCache = makeCache({ idleTimeoutMs: 5 * MINUTE, sweepIntervalMs: MINUTE });
      const a = await tenantsCache.getTAC(A);
      const shutdownA = vi.spyOn(a!, 'shutdown');

      await vi.advanceTimersByTimeAsync(4 * MINUTE);
      expect(shutdownA).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(2 * MINUTE);
      expect(tenantsCache.size).toBe(0);
      expect(shutdownA).not.toHaveBeenCalled();
    });

    it('measures idleness on a monotonic clock, so a wall-clock jump evicts nothing', async () => {
      const tenantsCache = makeCache({ idleTimeoutMs: 5 * MINUTE, sweepIntervalMs: MINUTE });
      await tenantsCache.getTAC(A);
      vi.setSystemTime(Date.now() + 365 * 24 * 60 * MINUTE);
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(tenantsCache.size).toBe(1);
    });

    it('measures backoff on a monotonic clock, so a wall-clock jump does not end it', async () => {
      resolver.mockRejectedValueOnce(new Error('db down'));
      const tenantsCache = makeCache({ buildRetryBackoffMs: { initial: 10_000, max: 60_000 } });
      await expect(tenantsCache.getTAC(A)).rejects.toThrow('db down');
      vi.setSystemTime(Date.now() + 24 * 60 * MINUTE);
      await expect(tenantsCache.getTAC(A)).rejects.toThrow(/backing off/i);
    });

    it('logs a failed sweep and keeps sweeping', async () => {
      const { logger, records } = recordingLogger();
      const tenantsCache = makeCache({ logger, idleTimeoutMs: MINUTE, sweepIntervalMs: MINUTE });
      const a = await tenantsCache.getTAC(A);
      vi.spyOn(a!, 'isIdle').mockImplementationOnce(() => {
        throw new Error('boom');
      });
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(tenantsCache.size).toBe(1);
      const failed = records.find(r => r.msg === 'TAC instance cache sweep failed')!;
      expect((failed.err as { message: string }).message).toBe('boom');

      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(tenantsCache.size).toBe(0);
    });

    it('measures idleness from the last request', async () => {
      const tenantsCache = makeCache({ idleTimeoutMs: 5 * MINUTE, sweepIntervalMs: MINUTE });
      await tenantsCache.getTAC(A);
      await vi.advanceTimersByTimeAsync(4 * MINUTE);
      await tenantsCache.getTAC(A);
      await vi.advanceTimersByTimeAsync(4 * MINUTE);
      expect(tenantsCache.size).toBe(1);
    });

    it('measures idleness from the end of the last activity, so a long call is not cut off', async () => {
      const tenantsCache = makeCache({ idleTimeoutMs: 5 * MINUTE, sweepIntervalMs: MINUTE });
      const a = await tenantsCache.getTAC(A);
      const release = a!.trackActivity();

      await vi.advanceTimersByTimeAsync(30 * MINUTE);
      expect(tenantsCache.size).toBe(1);

      release();
      await vi.advanceTimersByTimeAsync(4 * MINUTE);
      expect(tenantsCache.size).toBe(1);
      await vi.advanceTimersByTimeAsync(2 * MINUTE);
      expect(tenantsCache.size).toBe(0);
    });

    it('builds a fresh TAC after an eviction', async () => {
      const tenantsCache = makeCache({ idleTimeoutMs: MINUTE, sweepIntervalMs: MINUTE });
      const first = await tenantsCache.getTAC(A);
      await vi.advanceTimersByTimeAsync(3 * MINUTE);
      const second = await tenantsCache.getTAC(A);
      expect(second).not.toBe(first);
      expect(resolver).toHaveBeenCalledTimes(2);
    });
  });

  describe('invalidate', () => {
    it('makes requests sharing an invalidated lookup share one build', async () => {
      let open!: () => void;
      const gate = new Promise<void>(resolve => (open = resolve));
      resolver.mockImplementation(async (accountSid: string) => {
        await gate;
        return { config: tenantConfig(accountSid), context: tenants.get(accountSid)! };
      });
      const tenantsCache = makeCache();
      const waiters = [tenantsCache.getTAC(A), tenantsCache.getTAC(A), tenantsCache.getTAC(A)];
      tenantsCache.invalidate(A);
      open();
      const [first, second, third] = await Promise.all(waiters);
      expect(second).toBe(first);
      expect(third).toBe(first);
      expect(configure).toHaveBeenCalledTimes(1);
      expect(tenantsCache.size).toBe(0);
    });

    it('makes the next request build a fresh TAC with the new config', async () => {
      const tenantsCache = makeCache();
      const old = await tenantsCache.getTAC(A);
      resolver.mockImplementationOnce(async (accountSid: string) => ({
        config: { ...tenantConfig(accountSid), authToken: 'rotated' },
        context: { agent: 'alpha' },
      }));

      tenantsCache.invalidate(A);
      const fresh = await tenantsCache.getTAC(A);

      expect(fresh).not.toBe(old);
      expect(fresh!.getConfig().authToken).toBe('rotated');
    });

    it('leaves a TAC the app still holds working', async () => {
      configure.mockImplementation((tac: TAC) => tac.registerChannel(new VoiceChannel(tac)));
      const tenantsCache = makeCache();
      const old = await tenantsCache.getTAC(A);
      const release = old!.trackActivity();
      const shutdown = vi.spyOn(old!, 'shutdown');

      tenantsCache.invalidate(A);
      release();
      await vi.advanceTimersByTimeAsync(0);
      expect(shutdown).not.toHaveBeenCalled();
      expect(old!.getChannel('voice')).toBeDefined();
    });

    it('does not log "not a tenant" for a lookup that invalidate superseded', async () => {
      let open!: () => void;
      const gate = new Promise<void>(resolve => (open = resolve));
      resolver.mockImplementationOnce(async () => {
        await gate;
        return undefined;
      });
      const { logger, records } = recordingLogger();
      const tenantsCache = makeCache({ logger });
      const lookup = tenantsCache.getTAC(sid(99));
      await Promise.resolve();
      tenantsCache.invalidate(sid(99));
      open();
      expect(await lookup).toBeUndefined();
      expect(records.some(r => r.msg === 'Account is not a tenant')).toBe(false);
    });

    it('does not remember an unknown account from a lookup in flight', async () => {
      let open!: () => void;
      const gate = new Promise<void>(resolve => (open = resolve));
      resolver.mockImplementationOnce(async () => {
        await gate;
        return undefined;
      });
      const tenantsCache = makeCache();
      const lookup = tenantsCache.getTAC(sid(99));
      await Promise.resolve();
      tenants.set(sid(99), { agent: 'new' });
      tenantsCache.invalidate(sid(99));
      open();
      await lookup;
      expect(await tenantsCache.getTAC(sid(99))).toBeInstanceOf(TAC);
    });

    it('does not cache a build that was in flight when invalidated', async () => {
      let finishResolve!: () => void;
      const gate = new Promise<void>(resolve => (finishResolve = resolve));
      resolver.mockImplementationOnce(async (accountSid: string) => {
        await gate;
        return { config: tenantConfig(accountSid), context: { agent: 'stale' } };
      });
      const tenantsCache = makeCache();

      const staleRequest = tenantsCache.getTAC(A);
      await Promise.resolve();
      tenantsCache.invalidate(A);
      finishResolve();
      const stale = await staleRequest;

      const fresh = await tenantsCache.getTAC(A);
      expect(fresh).not.toBe(stale);
      expect(configure).toHaveBeenLastCalledWith(fresh, A, { agent: 'alpha' });
    });

    it('is a no-op for an account with nothing cached', () => {
      expect(() => makeCache().invalidate(sid(42))).not.toThrow();
    });
  });

  describe('warm', () => {
    it('builds the given tenants and reports which were ready, unknown or failed', async () => {
      resolver.mockImplementation(async (accountSid: string) => {
        if (accountSid === C) throw new Error('db down');
        const tenant = tenants.get(accountSid);
        return tenant ? { config: tenantConfig(accountSid), context: tenant } : undefined;
      });
      const tenantsCache = makeCache();

      const result = await tenantsCache.warm([A, B, C, sid(99)]);

      expect(result.ready).toEqual([A, B]);
      expect(result.unknown).toEqual([sid(99)]);
      expect(result.failed).toEqual([{ accountSid: C, error: expect.any(Error) }]);
      expect(tenantsCache.size).toBe(2);
    });

    it('reports in input order even when a later tenant finishes first', async () => {
      let open!: () => void;
      const gate = new Promise<void>(resolve => (open = resolve));
      resolver.mockImplementation(async (accountSid: string) => {
        if (accountSid === A || accountSid === C) await gate;
        if (accountSid === C || accountSid === sid(99)) throw new Error('db down');
        return { config: tenantConfig(accountSid), context: tenants.get(accountSid)! };
      });
      const tenantsCache = makeCache();
      const warming = tenantsCache.warm([A, B, C, sid(99)]);
      for (let i = 0; i < 20; i++) await Promise.resolve();
      open();
      const result = await warming;
      expect(result.ready).toEqual([A, B]);
      expect(result.failed.map(f => f.accountSid)).toEqual([C, sid(99)]);
    });

    it('accepts any iterable', async () => {
      const result = await makeCache().warm(new Set([A]));
      expect(result.ready).toEqual([A]);
    });
  });

  describe('shutdown', () => {
    it('forgets every TAC, leaves a held one working, and flushes analytics once', async () => {
      configure.mockImplementation((tac: TAC) => tac.registerChannel(new VoiceChannel(tac)));
      const tenantsCache = makeCache();
      const a = await tenantsCache.getTAC(A);
      await tenantsCache.getTAC(B);
      const shutdownA = vi.spyOn(a!, 'shutdown');

      await tenantsCache.shutdown();
      await tenantsCache.shutdown();
      cache = undefined;

      expect(shutdownA).not.toHaveBeenCalled();
      expect(a!.getChannel('voice')).toBeDefined();
      expect(mockShutdownAnalytics).toHaveBeenCalledTimes(1);
      expect(tenantsCache.size).toBe(0);
    });

    it('rejects getTAC after shutdown', async () => {
      const tenantsCache = makeCache();
      await tenantsCache.shutdown();
      cache = undefined;
      await expect(tenantsCache.getTAC(A)).rejects.toThrow(/shut down/);
    });

    it('stops the sweep timer', async () => {
      const tenantsCache = makeCache();
      await tenantsCache.shutdown();
      cache = undefined;
      expect(vi.getTimerCount()).toBe(0);
    });

    it('fails, and caches nothing, for a build that finishes after shutdown', async () => {
      let finishResolve!: () => void;
      const gate = new Promise<void>(resolve => (finishResolve = resolve));
      resolver.mockImplementationOnce(async (accountSid: string) => {
        await gate;
        return { config: tenantConfig(accountSid), context: { agent: 'late' } };
      });
      const shutdown = vi.spyOn(TAC.prototype, 'shutdown');
      const tenantsCache = makeCache();
      const late = tenantsCache.getTAC(A);
      await Promise.resolve();

      await tenantsCache.shutdown();
      cache = undefined;
      finishResolve();

      await expect(late).rejects.toThrow(/shut down/);
      expect(tenantsCache.size).toBe(0);
      expect(shutdown).not.toHaveBeenCalled();
    });
  });

  describe('options', () => {
    const sweepMessage =
      'sweepIntervalMs must be a positive number of at most 2147483647 milliseconds';
    it.each<[Partial<TACInstanceCacheOptions<Tenant>>, string]>([
      ...[0, 1.5, NaN, Infinity, true, null].map(
        (value): [Partial<TACInstanceCacheOptions<Tenant>>, string] => [
          { maxTenants: value as number },
          'maxTenants must be an integer of at least 1',
        ]
      ),
      ...[0, NaN, Infinity, null].map(
        (value): [Partial<TACInstanceCacheOptions<Tenant>>, string] => [
          { idleTimeoutMs: value as number },
          'idleTimeoutMs must be a positive number',
        ]
      ),
      ...[-1, NaN, Infinity, null].map(
        (value): [Partial<TACInstanceCacheOptions<Tenant>>, string] => [
          { unknownAccountTtlMs: value as number },
          'unknownAccountTtlMs must be a non-negative number',
        ]
      ),
      ...[0, -1, NaN, Infinity, 2_147_483_648, null].map(
        (value): [Partial<TACInstanceCacheOptions<Tenant>>, string] => [
          { sweepIntervalMs: value as number },
          sweepMessage,
        ]
      ),
      ...(['initial', 'max'] as const).flatMap(name =>
        [0, -1, NaN, Infinity, null].map(
          (value): [Partial<TACInstanceCacheOptions<Tenant>>, string] => [
            { buildRetryBackoffMs: { [name]: value as number } },
            `buildRetryBackoffMs.${name} must be a positive number`,
          ]
        )
      ),
      [{ buildRetryBackoffMs: null as never }, 'buildRetryBackoffMs must be an object'],
      [{ buildRetryBackoffMs: 5 as never }, 'buildRetryBackoffMs must be an object'],
      [
        { buildRetryBackoffMs: { initial: 10, max: 5 } },
        'buildRetryBackoffMs.initial must not be greater than buildRetryBackoffMs.max',
      ],
    ])('rejects %o', (overrides, message) => {
      expect(() => makeCache(overrides)).toThrow(new Error(message));
      cache = undefined;
    });

    it('accepts the largest sweep interval', () => {
      expect(() => makeCache({ sweepIntervalMs: 2_147_483_647 })).not.toThrow();
    });

    it.each([
      ['getTACConfigurationForAccountSid', { getTACConfigurationForAccountSid: 'nope' }],
      ['configureTACInstance', { configureTACInstance: 'nope' }],
    ])('rejects a %s that is not a function', (name, overrides) => {
      let error: unknown;
      try {
        makeCache(overrides as never);
      } catch (e) {
        error = e;
      }
      cache = undefined;
      expect(error).toBeInstanceOf(TypeError);
      expect((error as Error).message).toBe(`${name} must be callable`);
    });

    it('does not keep the process alive with its sweep timer', () => {
      const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
      makeCache();
      const timer = setIntervalSpy.mock.results[0]?.value as { hasRef?: () => boolean };
      expect(timer.hasRef?.()).toBe(false);
    });
  });
});
