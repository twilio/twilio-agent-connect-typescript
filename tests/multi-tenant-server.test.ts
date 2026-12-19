import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import twilio from 'twilio';
import WebSocket from 'ws';
import { createHash } from 'node:crypto';
import net from 'node:net';
import { Writable } from 'node:stream';
import pino from 'pino';
import { AxiosError, type InternalAxiosRequestConfig } from 'axios';
import {
  TAC,
  VoiceChannel,
  SMSChannel,
  createTACInstanceCache,
  TACBuildBackoffError,
} from '@twilio/tac-core';
import { TACServer } from '@twilio/tac-server';
import { createTestTAC } from './helpers/tac';
import { handshakeStatus, rawUpgrade } from './helpers/websocket';

const sid = (n: number): string => 'AC' + n.toString(16).padStart(32, '0');
const A = sid(0xa);
const B = sid(0xb);
const UNKNOWN = sid(0xdead);

const token = (accountSid: string): string => `token-${accountSid.slice(-4)}`;

function tenantConfig(accountSid: string, overrides: Record<string, unknown> = {}) {
  return {
    accountSid,
    authToken: token(accountSid),
    apiKey: 'SKkey',
    apiSecret: 'secret',
    phoneNumber: '+15555550100',
    voicePublicDomain: 'agents.example.com',
    ...overrides,
  };
}

let nextPort = 5200;
const getPort = (): number => nextPort++;

interface Tenant {
  tac: TAC;
  voice: VoiceChannel;
}

async function voiceTenant(
  accountSid: string,
  overrides: Record<string, unknown> = {}
): Promise<Tenant> {
  const tac = await TAC.create({ config: tenantConfig(accountSid, overrides) });
  const voice = new VoiceChannel(tac);
  tac.registerChannel(voice);
  return { tac, voice };
}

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

function axiosFailure(): AxiosError {
  return new AxiosError('Request failed', 'ERR_BAD_RESPONSE', {
    auth: { username: 'SKkey', password: 'token-a' },
    data: '{"to":"+15555550100"}',
  } as InternalAxiosRequestConfig);
}

function signForm(authToken: string, url: string, params: Record<string, string>): string {
  return twilio.getExpectedTwilioSignature(authToken, url, params);
}

describe('TACServer multi-tenant mode', () => {
  let port: number;
  let base: string;
  let server: TACServer | undefined;
  let tenants: Map<string, Tenant>;
  let getTAC: ReturnType<typeof vi.fn>;

  async function start(extra: Record<string, unknown> = {}): Promise<TACServer> {
    server = new TACServer({ getTAC, port, ...extra });
    await server.start();
    return server;
  }

  async function postForm(
    path: string,
    params: Record<string, string>,
    signer: string | undefined
  ): Promise<Response> {
    const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded' };
    if (signer)
      headers['X-Twilio-Signature'] = signForm(signer, `https://localhost:${port}${path}`, params);
    return fetch(`${base}${path}`, {
      method: 'POST',
      headers,
      body: new URLSearchParams(params).toString(),
    });
  }

  async function postJson(
    path: string,
    payload: unknown,
    signer: string | undefined,
    rawBody?: string
  ): Promise<Response> {
    const body = rawBody ?? JSON.stringify(payload);
    const hash = createHash('sha256').update(body).digest('hex');
    const sep = path.includes('?') ? '&' : '?';
    const signedPath = `${path}${sep}bodySHA256=${hash}`;
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (signer) {
      headers['X-Twilio-Signature'] = twilio.getExpectedTwilioSignature(
        signer,
        `https://localhost:${port}${signedPath}`,
        {}
      );
    }
    return fetch(`${base}${signedPath}`, { method: 'POST', headers, body });
  }

  beforeEach(async () => {
    port = getPort();
    base = `http://localhost:${port}`;
    tenants = new Map([
      [A, await voiceTenant(A)],
      [B, await voiceTenant(B)],
    ]);
    getTAC = vi.fn(async (accountSid: string) => tenants.get(accountSid)?.tac);
  });

  afterEach(async () => {
    await server?.stop().catch(() => {});
    server = undefined;
    for (const { tac } of tenants.values()) tac.shutdown();
    vi.restoreAllMocks();
  });

  describe('construction', () => {
    it('takes getTAC in place of a TAC', () => {
      expect(() => new TACServer({ getTAC })).not.toThrow();
    });

    it('rejects voiceChannel and messagingChannels, which come from each tenant TAC', () => {
      const { voice } = tenants.get(A)!;
      expect(() => new TACServer({ getTAC, voiceChannel: voice } as never)).toThrow(/voiceChannel/);
      expect(() => new TACServer({ getTAC, messagingChannels: [] } as never)).toThrow(
        /messagingChannels/
      );
    });

    it('rejects a getTAC that is not a function', () => {
      expect(() => new TACServer({ getTAC: 'nope' } as never)).toThrow(
        new TypeError('getTAC must be a function.')
      );
    });

    it('requires exactly one of a TAC and getTAC', () => {
      const { tac } = tenants.get(A)!;
      expect(() => new TACServer(tac, { getTAC } as never)).toThrow(/exactly one/);
      expect(() => new TACServer({} as never)).toThrow(/exactly one/);
      expect(() => new TACServer(null as never)).toThrow(/exactly one/);
      expect(() => new TACServer(undefined as never)).toThrow(/exactly one/);
    });

    it('rejects voice path options in single-tenant mode', () => {
      const { tac } = tenants.get(A)!;
      expect(() => new TACServer(tac, { voiceWebsocketPath: '/v' } as never)).toThrow(/TACConfig/);
    });

    it('accepts voiceChannel and messagingChannels set to undefined', () => {
      expect(
        () =>
          new TACServer({ getTAC, voiceChannel: undefined, messagingChannels: undefined } as never)
      ).not.toThrow();
    });

    it('checks call-event path collisions against its own voice paths', () => {
      expect(
        () =>
          new TACServer({
            getTAC,
            voiceCallEventPath: '/hooks',
            webhookPaths: { twiml: '/hooks/status' },
          })
      ).toThrow(/collides/);
    });

    it('rejects a voice path without a leading slash', () => {
      expect(() => new TACServer({ getTAC, voiceWebsocketPath: 'ws' })).toThrow(
        /voiceWebsocketPath/
      );
    });
  });

  describe('inbound call TwiML', () => {
    it("serves the tenant's TwiML when signed with its token", async () => {
      await start();
      const res = await postForm(
        '/twiml',
        { AccountSid: A, CallSid: 'CA1', From: '+15555550101' },
        token(A)
      );
      expect(res.status).toBe(200);
      const twiml = await res.text();
      expect(twiml).toContain(`wss://agents.example.com/ws?accountSid=${A}`);
      expect(getTAC).toHaveBeenCalledWith(A, expect.any(Function));
    });

    it("rejects tenant A's request signed with tenant B's token", async () => {
      await start();
      const res = await postForm('/twiml', { AccountSid: A, CallSid: 'CA1' }, token(B));
      expect(res.status).toBe(403);
    });

    it('rejects an unsigned request', async () => {
      await start();
      const res = await postForm('/twiml', { AccountSid: A, CallSid: 'CA1' }, undefined);
      expect(res.status).toBe(403);
    });

    it('answers an unknown account exactly like a bad signature', async () => {
      await start();
      const unknown = await postForm(
        '/twiml',
        { AccountSid: UNKNOWN, CallSid: 'CA1' },
        token(UNKNOWN)
      );
      const badSig = await postForm('/twiml', { AccountSid: A, CallSid: 'CA1' }, token(B));
      expect(unknown.status).toBe(403);
      expect(await unknown.json()).toEqual(await badSig.json());
    });

    it('returns the same 403 body for a bad signature, an unknown account and a query/body mismatch', async () => {
      await start();
      const responses = [
        await postForm('/twiml', { AccountSid: A, CallSid: 'CA1' }, token(B)),
        await postForm('/twiml', { AccountSid: UNKNOWN, CallSid: 'CA1' }, token(A)),
        await postForm(`/twiml?accountSid=${B}`, { AccountSid: A, CallSid: 'CA1' }, token(B)),
      ];
      for (const res of responses) {
        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ error: 'Invalid webhook signature' });
      }
    });

    it('rejects a host header that is not a valid URL host', async () => {
      await start();
      const params = { AccountSid: A, CallSid: 'CA1' };
      const res = await fetch(`${base}/twiml`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'X-Twilio-Signature': signForm(token(A), `https://localhost:${port}/twiml`, params),
          'X-Forwarded-Host': 'example.com:99999',
        },
        body: new URLSearchParams(params).toString(),
      });
      expect(res.status).toBe(403);
      const ok = await postForm('/twiml', params, token(A));
      expect(ok.status).toBe(200);
    });

    it('returns 500 without the error message when TwiML generation throws', async () => {
      vi.spyOn(tenants.get(A)!.voice, 'handleIncomingCall').mockRejectedValue(
        new Error('secret detail')
      );
      await start();
      const res = await postForm('/twiml', { AccountSid: A, CallSid: 'CA1' }, token(A));
      expect(res.status).toBe(500);
      const text = await res.text();
      expect(JSON.parse(text)).toEqual({ error: 'Internal server error' });
      expect(text).not.toContain('secret detail');
    });

    it('does not log a rejected token when another token is accepted', async () => {
      getTAC.mockImplementation(async (accountSid: string, verify: (t: string) => boolean) => {
        verify('token-wrong');
        return verify(token(accountSid)) ? tenants.get(accountSid)?.tac : undefined;
      });
      const s = await start();
      const warn = vi.spyOn(s.fastify.log, 'warn');
      const res = await postForm('/twiml', { AccountSid: A, CallSid: 'CA1' }, token(A));
      expect(res.status).toBe(200);
      expect(warn.mock.calls.map(call => call[1])).not.toContain(
        'Invalid Twilio webhook signature'
      );
    });

    it('logs an unknown account and a bad signature differently', async () => {
      const s = await start();
      const warn = vi.spyOn(s.fastify.log, 'warn');
      await postForm('/twiml', { AccountSid: UNKNOWN, CallSid: 'CA1' }, token(UNKNOWN));
      await postForm('/twiml', { AccountSid: A, CallSid: 'CA1' }, token(B));
      const messages = warn.mock.calls.map(call => call[1]);
      expect(messages).toContain('Unknown account');
      expect(messages).toContain('Invalid Twilio webhook signature');
      const badSignature = warn.mock.calls.find(
        call => call[1] === 'Invalid Twilio webhook signature'
      );
      expect(badSignature?.[0]).toMatchObject({ accountSid: A });
    });

    it('returns 400 when the Account SID is missing', async () => {
      await start();
      const res = await postForm('/twiml', { CallSid: 'CA1' }, token(A));
      expect(res.status).toBe(400);
      expect(getTAC).not.toHaveBeenCalled();
    });

    it('returns 400 for a malformed Account SID', async () => {
      await start();
      const res = await postForm('/twiml', { AccountSid: 'ACnot-a-sid', CallSid: 'CA1' }, token(A));
      expect(res.status).toBe(400);
      expect(getTAC).not.toHaveBeenCalled();
    });

    it('returns 503 when getTAC throws, and logs the account', async () => {
      getTAC.mockRejectedValueOnce(new Error('db down'));
      const s = await start();
      const error = vi.spyOn(s.fastify.log, 'error');
      const res = await postForm('/twiml', { AccountSid: A, CallSid: 'CA1' }, token(A));
      expect(res.status).toBe(503);
      const failed = error.mock.calls.find(call => call[1] === 'TAC lookup failed');
      expect(failed?.[0]).toMatchObject({
        accountSid: A,
        err: expect.objectContaining({ message: 'db down' }),
      });
    });

    it('logs a backoff rejection as a one-line warning, not a lookup failure', async () => {
      getTAC.mockRejectedValueOnce(
        new TACBuildBackoffError(`TAC build for ${A} failed recently; backing off for 750 ms`)
      );
      const s = await start();
      const warn = vi.spyOn(s.fastify.log, 'warn');
      const error = vi.spyOn(s.fastify.log, 'error');
      const res = await postForm('/twiml', { AccountSid: A, CallSid: 'CA1' }, token(A));
      expect(res.status).toBe(503);
      const backingOff = warn.mock.calls.find(call => call[1] === 'TAC build backing off');
      expect(backingOff?.[0]).toEqual({
        accountSid: A,
        error: `TAC build for ${A} failed recently; backing off for 750 ms`,
      });
      expect(error.mock.calls.find(call => call[1] === 'TAC lookup failed')).toBeUndefined();
    });

    it('returns 500 when the tenant TAC has no voice channel', async () => {
      const bare = await TAC.create({ config: tenantConfig(A) });
      getTAC.mockResolvedValue(bare);
      await start();
      const res = await postForm('/twiml', { AccountSid: A, CallSid: 'CA1' }, token(A));
      expect(res.status).toBe(500);
      bare.shutdown();
    });

    it.each(
      ['voiceWebsocketPath', 'voiceActionPath', 'voiceCallEventPath'].flatMap(option =>
        ['', '   '].map(path => [option, path] as const)
      )
    )('uses the default for an empty voice path (%s %j)', async (option, path) => {
      tenants.set(A, await voiceTenant(A));
      await start({ [option]: path });
      const res = await postForm('/twiml', { AccountSid: A, CallSid: 'CA1' }, token(A));
      expect(res.status).toBe(200);
    });

    it.each(
      (
        [
          ['voiceWebsocketPath', '/custom-ws'],
          ['voiceActionPath', '/custom-action'],
          ['voiceCallEventPath', '/custom-events'],
        ] as const
      ).flatMap(([option, path]) =>
        [` ${path}`, `${path} `].map(padded => [option, path, padded] as const)
      )
    )('trims a voice path like TACConfig does (%s %j)', async (option, path, padded) => {
      tenants.set(A, await voiceTenant(A, { [option]: padded }));
      await start({ [option]: padded });
      const res = await postForm('/twiml', { AccountSid: A, CallSid: 'CA1' }, token(A));
      expect(res.status).toBe(200);
      expect(tenants.get(A)!.tac.getConfig()[option]).toBe(path);
    });

    it("returns 500 when the tenant TAC's voice paths differ from the server's", async () => {
      tenants.set(A, await voiceTenant(A, { voiceWebsocketPath: '/other-ws' }));
      const s = await start();
      const error = vi.spyOn(s.fastify.log, 'error');
      const res = await postForm('/twiml', { AccountSid: A, CallSid: 'CA1' }, token(A));
      expect(res.status).toBe(500);
      const logged = error.mock.calls.find(
        call => call[1] === "Tenant TAC's voice path differs from the server's"
      );
      expect(logged?.[0]).toMatchObject({ accountSid: A, field: 'voiceWebsocketPath' });
    });

    it("returns 500 when getTAC returns another account's TAC", async () => {
      getTAC.mockResolvedValue(tenants.get(B)!.tac);
      const s = await start();
      const error = vi.spyOn(s.fastify.log, 'error');
      // Signed with B's token, which the wrong TAC would otherwise accept
      const res = await postForm('/twiml', { AccountSid: A, CallSid: 'CA1' }, token(B));
      expect(res.status).toBe(500);
      expect(JSON.stringify(error.mock.calls)).toContain('another account');
    });

    it('tags route handler logs with the accountSid', async () => {
      const { logger, records } = recordingLogger();
      vi.spyOn(tenants.get(A)!.voice, 'handleIncomingCall').mockRejectedValue(
        new Error('handler broke')
      );
      await start({ fastify: { loggerInstance: logger } });
      await postForm('/twiml', { AccountSid: A, CallSid: 'CA1' }, token(A));
      const failed = records.find(r => r.msg === 'TwiML generation error');
      expect(failed).toMatchObject({ accountSid: A, err: { message: 'handler broke' } });
    });

    it('logs a failed HTTP request from the TwiML handler without its request config', async () => {
      const { logger, records } = recordingLogger();
      vi.spyOn(tenants.get(A)!.voice, 'handleIncomingCall').mockRejectedValue(axiosFailure());
      await start({ fastify: { loggerInstance: logger } });
      await postForm('/twiml', { AccountSid: A, CallSid: 'CA1' }, token(A));
      const failed = records.find(r => r.msg === 'TwiML generation error');
      expect(failed).toMatchObject({ accountSid: A, error: 'Request failed' });
      expect(JSON.stringify(failed)).not.toContain('token-a');
    });

    it("tags a custom getTAC TAC's logs from its first request on", async () => {
      const { logger, records } = recordingLogger();
      const tac = await TAC.create({ config: tenantConfig(A), logger });
      const voice = new VoiceChannel(tac);
      tac.registerChannel(voice);
      getTAC.mockResolvedValue(tac);
      await start();

      tac.logger.info('before');
      await postForm('/twiml', { AccountSid: A, CallSid: 'CA1' }, token(A));
      tac.logger.info('from tac');
      (voice as unknown as { logger: pino.Logger }).logger.info('from channel');

      const tagged = (msg: string): unknown => records.find(r => r.msg === msg)?.accountSid;
      expect(tagged('before')).toBeUndefined();
      expect(tagged('from tac')).toBe(A);
      expect(tagged('from channel')).toBe(A);
      tac.shutdown();
    });

    it('tags the callback URLs of a TAC built without the cache', async () => {
      tenants.set(A, await voiceTenant(A));
      await start();
      const res = await postForm('/twiml', { AccountSid: A, CallSid: 'CA1' }, token(A));
      expect(res.status).toBe(200);
      expect(await res.text()).toContain(`accountSid=${A}`);
    });
  });

  describe('callbacks on URLs TAC minted', () => {
    it('routes a call-status event by the accountSid query param', async () => {
      await start();
      const seenA = vi.fn();
      const seenB = vi.fn();
      tenants.get(A)!.voice.onCallStatus(seenA);
      tenants.get(B)!.voice.onCallStatus(seenB);

      const res = await postForm(
        `/twilio/call-events/status?accountSid=${A}`,
        { CallSid: 'CA1', CallStatus: 'completed' },
        token(A)
      );

      expect(res.status).toBe(200);
      expect(seenA).toHaveBeenCalledTimes(1);
      expect(seenB).not.toHaveBeenCalled();
    });

    it('falls back to AccountSid in the body when the query param is absent', async () => {
      await start();
      const seenB = vi.fn();
      tenants.get(B)!.voice.onAmd(seenB);
      const res = await postForm(
        '/twilio/call-events/amd',
        { AccountSid: B, CallSid: 'CA1', AnsweredBy: 'human' },
        token(B)
      );
      expect(res.status).toBe(200);
      expect(seenB).toHaveBeenCalledTimes(1);
    });

    it('rejects a request whose query and body name different accounts', async () => {
      await start();
      const res = await postForm(
        `/conversation-relay-callback?accountSid=${A}`,
        { AccountSid: B, CallSid: 'CA1' },
        token(A)
      );
      expect(res.status).toBe(403);
      expect(getTAC).not.toHaveBeenCalled();
    });

    it.each([
      ['/twilio/call-events/status', 'handleCallStatusEvent', 'Call status callback error'],
      ['/twilio/call-events/amd', 'handleAmdEvent', 'Call amd callback error'],
      ['/twilio/call-events/recording', 'handleRecordingEvent', 'Call recording callback error'],
      [
        '/conversation-relay-callback',
        'handleTwilioProviderCallback',
        'ConversationRelay callback error',
      ],
    ] as const)('logs a failing voice callback on %s by route', async (path, handler, message) => {
      const { logger, records } = recordingLogger();
      vi.spyOn(tenants.get(A)!.voice, handler).mockRejectedValue(new Error('handler broke'));
      await start({ fastify: { loggerInstance: logger } });
      await postForm(path, { AccountSid: A, CallSid: 'CA1' }, token(A));
      const failed = records.find(r => r.msg === message);
      expect(failed).toMatchObject({ accountSid: A, err: { message: 'handler broke' } });
    });

    it.each([
      ['/twilio/call-events/status', 'handleCallStatusEvent', 'Call status callback error'],
      ['/twilio/call-events/amd', 'handleAmdEvent', 'Call amd callback error'],
      ['/twilio/call-events/recording', 'handleRecordingEvent', 'Call recording callback error'],
      [
        '/conversation-relay-callback',
        'handleTwilioProviderCallback',
        'ConversationRelay callback error',
      ],
    ] as const)(
      'logs a failed HTTP request on %s without its request config',
      async (path, handler, message) => {
        const { logger, records } = recordingLogger();
        vi.spyOn(tenants.get(A)!.voice, handler).mockRejectedValue(axiosFailure());
        await start({ fastify: { loggerInstance: logger } });
        await postForm(path, { AccountSid: A, CallSid: 'CA1' }, token(A));
        const failed = records.find(r => r.msg === message);
        expect(failed).toMatchObject({ accountSid: A, error: 'Request failed' });
        expect(JSON.stringify(failed)).not.toContain('token-a');
      }
    );

    it('logs a rejection with its path and no query', async () => {
      const { logger, records } = recordingLogger();
      await start({ fastify: { loggerInstance: logger } });
      await postForm(`/twiml?accountSid=${B}`, { AccountSid: A, CallSid: 'CA1' }, token(B));
      await postForm(`/twiml?accountSid=${A}`, { AccountSid: A, CallSid: 'CA1' }, token(B));
      const differ = records.find(r => r.msg === 'Account SID in query and body differ');
      expect(differ).toMatchObject({ path: '/twiml' });
      expect(differ).not.toHaveProperty('url');
      const bad = records.find(r => r.msg === 'Invalid Twilio webhook signature');
      expect(bad).toMatchObject({ path: '/twiml', accountSid: A, hasSignature: true });
      expect(bad).not.toHaveProperty('url');
    });

    it('ignores accountId in a form body', async () => {
      await start();
      const res = await postForm(
        '/twilio/call-events/status',
        { accountId: A, CallSid: 'CA1' },
        token(A)
      );
      expect(res.status).toBe(400);
      expect(getTAC).not.toHaveBeenCalled();
    });

    it('returns 400 for a repeated accountSid query param', async () => {
      await start();
      const res = await postForm(
        `/twilio/call-events/status?accountSid=${A}&accountSid=${B}`,
        { CallSid: 'CA1' },
        token(B)
      );
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Missing or invalid Account SID' });
      expect(getTAC).not.toHaveBeenCalled();
    });

    it('returns 400 for a repeated AccountSid in a form body', async () => {
      await start();
      const res = await fetch(`${base}/twilio/call-events/status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `AccountSid=${A}&AccountSid=${B}&CallSid=CA1`,
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Missing or invalid Account SID' });
      expect(getTAC).not.toHaveBeenCalled();
    });

    it('returns 403 for a signed form body that repeats a parameter, before the lookup', async () => {
      await start();
      const path = '/twilio/call-events/status';
      const params = { AccountSid: A, CallSid: 'CA1' };
      const res = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'X-Twilio-Signature': signForm(token(A), `https://localhost:${port}${path}`, params),
        },
        body: `${new URLSearchParams(params).toString()}&CallSid=CA1`,
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'Invalid webhook signature' });
      expect(getTAC).not.toHaveBeenCalled();
    });

    it('returns 400 for an Account SID with a trailing newline', async () => {
      await start();
      const res = await postForm(
        `/twilio/call-events/status?accountSid=${A}%0A`,
        { CallSid: 'CA1' },
        token(A)
      );
      expect(res.status).toBe(400);
      expect(getTAC).not.toHaveBeenCalled();
    });

    it('returns 500 and releases the tenant when a callback throws', async () => {
      const { tac, voice } = tenants.get(A)!;
      vi.spyOn(voice, 'handleRecordingEvent').mockRejectedValue(new Error('x'));
      await start();
      const res = await postForm(
        `/twilio/call-events/recording?accountSid=${A}`,
        { CallSid: 'CA1' },
        token(A)
      );
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: 'Internal server error' });
      expect(tac.isIdle()).toBe(true);
    });

    it('returns 500 for a callback to a tenant with no voice channel', async () => {
      tenants.set(A, {
        tac: await TAC.create({ config: tenantConfig(A) }),
        voice: undefined as never,
      });
      await start();
      const res = await postForm(
        `/twilio/call-events/status?accountSid=${A}`,
        { CallSid: 'CA1' },
        token(A)
      );
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: 'Voice channel not available' });
    });

    it('serves the ConversationRelay action callback for the tenant', async () => {
      await start();
      const handle = vi.spyOn(tenants.get(A)!.voice, 'handleTwilioProviderCallback');
      const res = await postForm(
        `/conversation-relay-callback?accountSid=${A}`,
        { AccountSid: A, CallSid: 'CA1', CallStatus: 'completed' },
        token(A)
      );
      expect(res.status).not.toBe(403);
      expect(handle).toHaveBeenCalledTimes(1);
    });

    it('serves call events on custom voice paths', async () => {
      tenants.set(A, await voiceTenant(A, { voiceCallEventPath: '/hooks/calls' }));
      await start({ voiceCallEventPath: '/hooks/calls' });
      const seen = vi.fn();
      tenants.get(A)!.voice.onRecording(seen);
      const res = await postForm(
        `/hooks/calls/recording?accountSid=${A}`,
        {
          CallSid: 'CA1',
          RecordingSid: 'RE1',
          RecordingUrl: 'https://example.com/r',
          RecordingStatus: 'completed',
        },
        token(A)
      );
      expect(res.status).toBe(200);
      expect(seen).toHaveBeenCalledTimes(1);
    });
  });

  describe('Conversation Orchestrator webhook', () => {
    async function messagingTenant(accountSid: string): Promise<{ tac: TAC; sms: SMSChannel }> {
      const tac = await createTestTAC(
        tenantConfig(accountSid, {
          conversationConfigurationId: 'conv_configuration_01kbjqhn79f0fvwfsxqzd5nqhd',
        }) as never
      );
      const sms = new SMSChannel(tac);
      tac.registerChannel(sms);
      return { tac, sms };
    }

    it("fans out only to the named tenant's channels", async () => {
      const a = await messagingTenant(A);
      const b = await messagingTenant(B);
      tenants.set(A, { tac: a.tac, voice: undefined as never });
      tenants.set(B, { tac: b.tac, voice: undefined as never });
      const processA = vi.spyOn(a.sms, 'processWebhook').mockResolvedValue(undefined);
      const processB = vi.spyOn(b.sms, 'processWebhook').mockResolvedValue(undefined);
      await start();

      const res = await postJson(
        '/webhook',
        { eventType: 'COMMUNICATION_CREATED', data: { accountId: A, conversationId: 'conv_1' } },
        token(A)
      );

      expect(res.status).toBe(200);
      expect(processA).toHaveBeenCalledTimes(1);
      expect(processB).not.toHaveBeenCalled();
    });

    it("rejects a JSON webhook signed with another tenant's token", async () => {
      await start();
      const res = await postJson(
        '/webhook',
        { eventType: 'COMMUNICATION_CREATED', data: { accountId: A } },
        token(B)
      );
      expect(res.status).toBe(403);
    });

    it('returns 400 when the JSON body names no account', async () => {
      await start();
      const res = await postJson(
        '/webhook',
        { eventType: 'COMMUNICATION_CREATED', data: {} },
        token(A)
      );
      expect(res.status).toBe(400);
    });

    it('ignores AccountSid in a JSON body', async () => {
      await start();
      const res = await postJson('/webhook', { AccountSid: A }, token(A));
      expect(res.status).toBe(400);
      expect(getTAC).not.toHaveBeenCalled();
    });

    it('fans out in registration order', async () => {
      const a = await messagingTenant(A);
      const voice = new VoiceChannel(a.tac);
      a.tac.registerChannel(voice);
      tenants.set(A, { tac: a.tac, voice });
      const order: string[] = [];
      vi.spyOn(a.sms, 'processWebhook').mockImplementation(async () => {
        order.push('sms');
      });
      vi.spyOn(voice, 'processWebhook').mockImplementation(async () => {
        order.push('voice');
      });
      await start();

      const res = await postJson('/webhook', { eventType: 'X', data: { accountId: A } }, token(A));
      await a.tac.whenIdle();
      expect(res.status).toBe(200);
      expect(order).toEqual(['sms', 'voice']);
    });

    it.each([
      ['malformed JSON', 'not json', 'application/json', 400, { error: 'Invalid JSON body' }],
      ['empty JSON', '', 'application/json', 400, { error: 'Invalid JSON body' }],
      [
        'JSON that is not UTF-8',
        new Uint8Array([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d]),
        'application/json; charset=utf-8',
        400,
        { error: 'Invalid JSON body' },
      ],
      ['NaN', '{"a": NaN}', 'application/json', 400, { error: 'Invalid JSON body' }],
      ['-Infinity', '{"a": -Infinity}', 'application/json', 400, { error: 'Invalid JSON body' }],
      [
        'a JSON body that is not an object',
        '[]',
        'application/json',
        400,
        { error: 'Webhook payload must be a JSON object' },
      ],
      ['text/plain', 'hello', 'text/plain', 415, { error: 'Unsupported Content-Type' }],
      ['application/xml', '<a/>', 'application/xml', 415, { error: 'Unsupported Content-Type' }],
      ['no content type', 'hello', undefined, 415, { error: 'Unsupported Content-Type' }],
    ] as const)(
      'rejects %s before the lookup',
      async (_name, body, contentType, status, expected) => {
        await start();
        const headers: Record<string, string> = { 'X-Twilio-Signature': 'sig' };
        if (contentType) headers['Content-Type'] = contentType;
        const init: RequestInit = { method: 'POST', headers, body };
        if (!contentType) init.body = new Blob([body]);
        const res = await fetch(`${base}/webhook?accountSid=${A}`, init);
        expect(res.status).toBe(status);
        expect(await res.json()).toEqual(expected);
        expect(getTAC).not.toHaveBeenCalled();
      }
    );

    it('accepts a signed JSON body that starts with a byte-order mark', async () => {
      const a = await messagingTenant(A);
      tenants.set(A, { tac: a.tac, voice: undefined as never });
      const process = vi.spyOn(a.sms, 'processWebhook').mockResolvedValue(undefined);
      await start();

      const payload = { eventType: 'X', data: { accountId: A } };
      const res = await postJson('/webhook', payload, token(A), `\uFEFF${JSON.stringify(payload)}`);
      await a.tac.whenIdle();
      expect(res.status).toBe(200);
      expect(process).toHaveBeenCalledWith(payload, undefined);
    });

    it('checks a request with no body and no content type as an empty form', async () => {
      await start();
      const path = `/twilio/call-events/status?accountSid=${A}`;
      vi.spyOn(tenants.get(A)!.voice, 'handleCallStatusEvent').mockResolvedValue({
        status: 200,
        content: '',
        contentType: 'text/plain',
      });
      const res = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: {
          'X-Twilio-Signature': signForm(token(A), `https://localhost:${port}${path}`, {}),
        },
      });
      expect(res.status).toBe(200);
    });

    it('returns 200 and processes nothing for a tenant with no messaging channels', async () => {
      await start();
      const res = await postJson(
        '/webhook',
        { eventType: 'COMMUNICATION_CREATED', data: { accountId: A } },
        token(A)
      );
      expect(res.status).toBe(200);
    });

    it('logs a failing channel with its error message, tagged with the accountSid', async () => {
      const { logger, records } = recordingLogger();
      const a = await messagingTenant(A);
      tenants.set(A, { tac: a.tac, voice: undefined as never });
      vi.spyOn(a.sms, 'processWebhook').mockRejectedValue(new Error('send failed'));
      await start({ fastify: { loggerInstance: logger } });

      await postJson('/webhook', { eventType: 'X', data: { accountId: A } }, token(A));
      await a.tac.whenIdle();
      const failed = records.find(r => r.msg === 'Webhook processing error');
      expect(failed).toMatchObject({
        accountSid: A,
        channel: 'sms',
        err: { message: 'send failed' },
      });
    });

    it('logs a failed HTTP request from a channel without its request config', async () => {
      const { logger, records } = recordingLogger();
      const a = await messagingTenant(A);
      tenants.set(A, { tac: a.tac, voice: undefined as never });
      vi.spyOn(a.sms, 'processWebhook').mockRejectedValue(axiosFailure());
      await start({ fastify: { loggerInstance: logger } });

      await postJson('/webhook', { eventType: 'X', data: { accountId: A } }, token(A));
      await a.tac.whenIdle();
      const failed = records.find(r => r.msg === 'Webhook processing error');
      expect(failed).toMatchObject({ accountSid: A, channel: 'sms', error: 'Request failed' });
      expect(JSON.stringify(failed)).not.toContain('token-a');
    });

    it('keeps the tenant busy until fanned-out processing finishes', async () => {
      const a = await messagingTenant(A);
      tenants.set(A, { tac: a.tac, voice: undefined as never });
      let finish!: () => void;
      vi.spyOn(a.sms, 'processWebhook').mockReturnValue(new Promise<void>(r => (finish = r)));
      await start();

      await postJson('/webhook', { eventType: 'X', data: { accountId: A } }, token(A));
      expect(a.tac.isIdle()).toBe(false);

      finish();
      await a.tac.whenIdle();
      expect(a.tac.isIdle()).toBe(true);
    });
  });

  describe('Conversation Intelligence webhook', () => {
    it('routes by the top-level accountId', async () => {
      const process = vi
        .spyOn(tenants.get(B)!.tac, 'processCintelEvent')
        .mockResolvedValue({ success: true, skipped: true, skipReason: 'test' } as never);
      vi.spyOn(tenants.get(B)!.tac, 'isCintelEnabled').mockReturnValue(true);
      await start({ webhookPaths: { cintel: '/cintel' } });

      const res = await postJson('/cintel', { accountId: B, conversationId: 'conv_1' }, token(B));

      expect(res.status).toBe(200);
      expect(process).toHaveBeenCalledTimes(1);
    });

    it('logs a failed HTTP request without its request config', async () => {
      const { logger, records } = recordingLogger();
      vi.spyOn(tenants.get(A)!.tac, 'isCintelEnabled').mockReturnValue(true);
      vi.spyOn(tenants.get(A)!.tac, 'processCintelEvent').mockRejectedValue(axiosFailure());
      await start({ webhookPaths: { cintel: '/cintel' }, fastify: { loggerInstance: logger } });

      await postJson('/cintel', { accountId: A }, token(A));

      const failed = records.find(r => r.msg === 'CI webhook error');
      expect(failed).toMatchObject({ accountSid: A, error: 'Request failed' });
      expect(JSON.stringify(failed)).not.toContain('token-a');
    });

    it('returns 400 when the tenant has Conversation Intelligence off', async () => {
      await start({ webhookPaths: { cintel: '/cintel' } });
      const res = await postJson('/cintel', { accountId: A }, token(A));
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe(
        'Conversation Intelligence is not enabled'
      );
    });

    it('returns 500 without the error message when processing throws', async () => {
      vi.spyOn(tenants.get(A)!.tac, 'isCintelEnabled').mockReturnValue(true);
      vi.spyOn(tenants.get(A)!.tac, 'processCintelEvent').mockRejectedValue(
        new Error('secret detail')
      );
      await start({ webhookPaths: { cintel: '/cintel' } });
      const res = await postJson('/cintel', { accountId: A }, token(A));
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: 'Internal server error' });
    });
  });

  describe('activity tracking', () => {
    it('keeps the tenant busy while its request is handled', async () => {
      const { tac, voice } = tenants.get(A)!;
      let finish!: () => void;
      let busyDuring: boolean | undefined;
      vi.spyOn(voice, 'handleIncomingCall').mockImplementation(async () => {
        busyDuring = !tac.isIdle();
        await new Promise<void>(r => (finish = r));
        return '<Response/>';
      });
      await start();

      const pending = postForm('/twiml', { AccountSid: A, CallSid: 'CA1' }, token(A));
      await vi.waitFor(() => expect(finish).toBeDefined());
      finish();
      await pending;

      expect(busyDuring).toBe(true);
      await tac.whenIdle();
      expect(tac.isIdle()).toBe(true);
    });

    it('releases the tenant when the signature check fails', async () => {
      await start();
      await postForm('/twiml', { AccountSid: A, CallSid: 'CA1' }, token(B));
      expect(tenants.get(A)!.tac.isIdle()).toBe(true);
    });
  });

  describe('WebSocket', () => {
    const wsUrl = (query: string): string => `ws://localhost:${port}/ws${query}`;

    function signWs(signer: string, params: Record<string, string>): string {
      return twilio.getExpectedTwilioSignature(signer, `wss://localhost:${port}/ws`, params);
    }

    function closeOf(ws: WebSocket): Promise<{ code: number; reason: string }> {
      return new Promise(resolve =>
        ws.on('close', (code, reason) => resolve({ code, reason: reason.toString() }))
      );
    }

    it("hands the connection to the tenant's voice channel", async () => {
      const handleA = vi
        .spyOn(tenants.get(A)!.voice, 'handleWebSocketConnection')
        .mockImplementation(() => {});
      const handleB = vi.spyOn(tenants.get(B)!.voice, 'handleWebSocketConnection');
      await start();

      const ws = new WebSocket(wsUrl(`?accountSid=${A}`), {
        headers: { 'x-twilio-signature': signWs(token(A), { accountSid: A }) },
      });
      await new Promise(resolve => ws.on('open', resolve));
      await vi.waitFor(() => expect(handleA).toHaveBeenCalledTimes(1));
      expect(handleB).not.toHaveBeenCalled();
      ws.close();
    });

    it('accepts a signature computed over the full URL, query included', async () => {
      const handle = vi
        .spyOn(tenants.get(A)!.voice, 'handleWebSocketConnection')
        .mockImplementation(() => {});
      await start();
      const signature = twilio.getExpectedTwilioSignature(
        token(A),
        `wss://localhost:${port}/ws?accountSid=${A}`,
        {}
      );
      const ws = new WebSocket(wsUrl(`?accountSid=${A}`), {
        headers: { 'x-twilio-signature': signature },
      });
      await new Promise(resolve => ws.on('open', resolve));
      await vi.waitFor(() => expect(handle).toHaveBeenCalledTimes(1));
      ws.close();
    });

    it('does not upgrade until the tenant lookup settles', async () => {
      vi.spyOn(tenants.get(A)!.voice, 'handleWebSocketConnection').mockImplementation(() => {});
      let release!: () => void;
      const gate = new Promise<void>(r => (release = r));
      getTAC.mockImplementation(async (accountSid: string) => {
        await gate;
        return tenants.get(accountSid)?.tac;
      });
      await start();

      const ws = new WebSocket(wsUrl(`?accountSid=${A}`), {
        headers: { 'x-twilio-signature': signWs(token(A), { accountSid: A }) },
      });
      let opened = false;
      ws.on('open', () => (opened = true));
      await new Promise(r => setTimeout(r, 200));
      expect(opened).toBe(false);
      release();
      await vi.waitFor(() => expect(opened).toBe(true));
      ws.close();
    });

    it('accepts a full-URL signature over the URL exactly as sent', async () => {
      const handle = vi
        .spyOn(tenants.get(A)!.voice, 'handleWebSocketConnection')
        .mockImplementation(() => {});
      await start();
      const target = `/w%73?accountSid=${A}&x=a'b`;
      const host = `LocalHost:${port}`;
      const signature = twilio.getExpectedTwilioSignature(token(A), `wss://${host}${target}`, {});
      const status = await rawUpgrade(port, target, {
        Host: host,
        'X-Twilio-Signature': signature,
      });
      expect(status).toBe(101);
      await vi.waitFor(() => expect(handle).toHaveBeenCalled());
    });

    it('keeps the tenant busy while the socket is open', async () => {
      const { tac, voice } = tenants.get(A)!;
      vi.spyOn(voice, 'handleWebSocketConnection').mockImplementation(() => {});
      await start();
      const ws = new WebSocket(wsUrl(`?accountSid=${A}`), {
        headers: { 'x-twilio-signature': signWs(token(A), { accountSid: A }) },
      });
      await new Promise(resolve => ws.on('open', resolve));
      await vi.waitFor(() => expect(tac.isIdle()).toBe(false));
      ws.close();
      await vi.waitFor(() => expect(tac.isIdle()).toBe(true));
    });

    it.each([
      ['no accountSid', '', () => signWs(token(A), {})],
      [
        'a malformed accountSid',
        '?accountSid=ACbad',
        () => signWs(token(A), { accountSid: 'ACbad' }),
      ],
      [
        'a repeated accountSid',
        `?accountSid=${A}&accountSid=${A}`,
        () => signWs(token(A), { accountSid: A }),
      ],
      [
        'an unknown account',
        `?accountSid=${UNKNOWN}`,
        () => signWs(token(UNKNOWN), { accountSid: UNKNOWN }),
      ],
      ["another tenant's token", `?accountSid=${A}`, () => signWs(token(B), { accountSid: A })],
    ])('refuses the handshake with 403 for %s', async (_label, query, signature) => {
      await start();
      const ws = new WebSocket(wsUrl(query), { headers: { 'x-twilio-signature': signature() } });
      const refused = await handshakeStatus(ws);
      expect(refused).toEqual({ status: 403, body: { error: 'Invalid webhook signature' } });
    });

    it('refuses a repeated query parameter with 403 without calling getTAC', async () => {
      await start();
      const ws = new WebSocket(wsUrl(`?accountSid=${A}&a=1&a=1`), {
        headers: { 'x-twilio-signature': signWs(token(A), { accountSid: A, a: '1' }) },
      });
      expect(await handshakeStatus(ws)).toEqual({
        status: 403,
        body: { error: 'Invalid webhook signature' },
      });
      expect(getTAC).not.toHaveBeenCalled();
    });

    it('refuses a missing signature with 403 without calling getTAC', async () => {
      const { logger, records } = recordingLogger();
      await start({ fastify: { loggerInstance: logger } });
      const ws = new WebSocket(wsUrl(`?accountSid=${A}`));
      expect((await handshakeStatus(ws)).status).toBe(403);
      expect(getTAC).not.toHaveBeenCalled();
      expect(
        records.find(r => r.msg === 'WebSocket connection rejected: missing signature')
      ).toMatchObject({ accountSid: A });
    });

    it('refuses a missing host with 403 before the lookup', async () => {
      await start();
      const signature = signWs(token(A), { accountSid: A });
      const status = await rawUpgrade(port, `/ws?accountSid=${A}`, {
        Host: '',
        'X-Twilio-Signature': signature,
      });
      expect(status).toBe(403);
      expect(getTAC).not.toHaveBeenCalled();
    });

    it('rejects a host header that is not a valid URL host, and keeps serving', async () => {
      await start();
      const ws = new WebSocket(wsUrl(`?accountSid=${A}`), {
        headers: {
          'x-twilio-signature': signWs(token(A), { accountSid: A }),
          'x-forwarded-host': 'example.com:99999',
        },
      });
      expect((await handshakeStatus(ws)).status).toBe(403);

      const res = await fetch(`${base}/twiml`, { method: 'POST' });
      expect(res.status).toBe(400);
    });

    it("refuses the handshake with 503 when getTAC returns another account's TAC", async () => {
      getTAC.mockResolvedValue(tenants.get(B)!.tac);
      await start();
      const ws = new WebSocket(wsUrl(`?accountSid=${A}`), {
        headers: { 'x-twilio-signature': signWs(token(B), { accountSid: A }) },
      });
      expect(await handshakeStatus(ws)).toEqual({
        status: 503,
        body: { error: 'Service unavailable' },
      });
    });

    it('logs a bad signature', async () => {
      const { logger, records } = recordingLogger();
      await start({ fastify: { loggerInstance: logger } });
      const ws = new WebSocket(wsUrl(`?accountSid=${A}`), {
        headers: { 'x-twilio-signature': signWs(token(B), { accountSid: A }) },
      });
      await handshakeStatus(ws);
      const rejected = records.find(
        r => r.msg === 'WebSocket connection rejected: invalid Twilio signature'
      );
      expect(rejected).toMatchObject({ accountSid: A, hasSignature: true });
    });

    it('refuses the handshake with 503 for a tenant with no voice channel', async () => {
      const bare = await TAC.create({ config: tenantConfig(A) });
      getTAC.mockResolvedValue(bare);
      await start();
      const ws = new WebSocket(wsUrl(`?accountSid=${A}`), {
        headers: { 'x-twilio-signature': signWs(token(A), { accountSid: A }) },
      });
      expect((await handshakeStatus(ws)).status).toBe(503);
      bare.shutdown();
    });

    it('refuses the handshake with 503 when the tenant voice paths differ', async () => {
      const other = await voiceTenant(A, { voiceActionPath: '/other' });
      getTAC.mockResolvedValue(other.tac);
      const { logger, records } = recordingLogger();
      await start({ fastify: { loggerInstance: logger } });
      const ws = new WebSocket(wsUrl(`?accountSid=${A}`), {
        headers: { 'x-twilio-signature': signWs(token(A), { accountSid: A }) },
      });
      expect((await handshakeStatus(ws)).status).toBe(503);
      expect(
        records.find(
          r => r.msg === 'WebSocket for a tenant whose voice channel is missing or misconfigured'
        )
      ).toMatchObject({ accountSid: A, field: 'voiceActionPath' });
      other.tac.shutdown();
    });

    it('refuses the handshake with 503 when getTAC throws', async () => {
      getTAC.mockRejectedValueOnce(new Error('db down'));
      await start();
      const ws = new WebSocket(wsUrl(`?accountSid=${A}`), {
        headers: { 'x-twilio-signature': signWs(token(A), { accountSid: A }) },
      });
      expect((await handshakeStatus(ws)).status).toBe(503);
    });

    it('logs and refuses with 500 when a check after the lookup throws', async () => {
      const { tac } = tenants.get(A)!;
      vi.spyOn(tac, 'getChannel').mockImplementation(() => {
        throw new Error('secret detail');
      });
      const { logger, records } = recordingLogger();
      await start({ fastify: { loggerInstance: logger } });
      const ws = new WebSocket(wsUrl(`?accountSid=${A}`), {
        headers: { 'x-twilio-signature': signWs(token(A), { accountSid: A }) },
      });
      expect(await handshakeStatus(ws)).toEqual({
        status: 500,
        body: { error: 'Internal server error' },
      });
      expect(records.find(r => r.msg === 'WebSocket connection failed')).toMatchObject({
        accountSid: A,
      });
      expect(tac.isIdle()).toBe(true);
    });

    it('tags callback URLs for a custom getTAC tenant first reached over the WebSocket', async () => {
      const { tac, voice } = tenants.get(A)!;
      vi.spyOn(voice, 'handleWebSocketConnection').mockImplementation(() => {});
      const enable = vi.spyOn(tac, 'enableAccountSidInCallbackUrls');
      await start();
      const ws = new WebSocket(wsUrl(`?accountSid=${A}`), {
        headers: { 'x-twilio-signature': signWs(token(A), { accountSid: A }) },
      });
      await new Promise(resolve => ws.on('open', resolve));
      expect(enable).toHaveBeenCalled();
      ws.close();
    });

    it('logs a failed HTTP request while connecting without its request config', async () => {
      const { logger, records } = recordingLogger();
      vi.spyOn(tenants.get(A)!.voice, 'handleWebSocketConnection').mockImplementation(() => {
        throw axiosFailure();
      });
      await start({ fastify: { loggerInstance: logger } });
      const ws = new WebSocket(wsUrl(`?accountSid=${A}`), {
        headers: { 'x-twilio-signature': signWs(token(A), { accountSid: A }) },
      });
      expect((await closeOf(ws)).code).toBe(1011);
      const failed = records.find(r => r.msg === 'WebSocket connection failed');
      expect(failed).toMatchObject({ accountSid: A, error: 'Request failed' });
      expect(JSON.stringify(failed)).not.toContain('token-a');
    });

    it('releases the tenant when the caller hangs up before the TAC is ready', async () => {
      let entered!: () => void;
      const lookingUp = new Promise<void>(r => (entered = r));
      let release!: () => void;
      const gate = new Promise<void>(r => (release = r));
      getTAC.mockImplementation(async (accountSid: string) => {
        entered();
        await gate;
        return tenants.get(accountSid)?.tac;
      });
      const handle = vi.spyOn(tenants.get(A)!.voice, 'handleWebSocketConnection');
      await start();

      const socket = net.connect(port, '127.0.0.1');
      socket.on('error', () => {});
      socket.write(
        [
          `GET /ws?accountSid=${A} HTTP/1.1`,
          `Host: localhost:${port}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
          'Sec-WebSocket-Version: 13',
          `X-Twilio-Signature: ${signWs(token(A), { accountSid: A })}`,
          '',
          '',
        ].join('\r\n')
      );
      await lookingUp;
      socket.destroy();
      await new Promise(r => setTimeout(r, 50));
      release();
      await new Promise(r => setTimeout(r, 100));

      expect(handle).not.toHaveBeenCalled();
      expect(tenants.get(A)!.tac.isIdle()).toBe(true);
    });
  });

  describe('with createTACInstanceCache', () => {
    it('serves two tenants end to end from one server', async () => {
      const configured: string[] = [];
      const cache = createTACInstanceCache({
        getTACConfigurationForAccountSid: accountSid =>
          accountSid === A || accountSid === B ? { config: tenantConfig(accountSid) } : undefined,
        configureTACInstance: (tac, accountSid) => {
          configured.push(accountSid);
          tac.registerChannel(new VoiceChannel(tac));
        },
      });
      server = new TACServer({ getTAC: cache.getTAC, port });
      await server.start();

      const resA = await postForm('/twiml', { AccountSid: A, CallSid: 'CA1' }, token(A));
      const resB = await postForm('/twiml', { AccountSid: B, CallSid: 'CA2' }, token(B));
      const resForged = await postForm('/twiml', { AccountSid: B, CallSid: 'CA3' }, token(A));

      expect(resA.status).toBe(200);
      expect(await resA.text()).toContain(`accountSid=${A}`);
      expect(resB.status).toBe(200);
      expect(await resB.text()).toContain(`accountSid=${B}`);
      expect(resForged.status).toBe(403);
      expect(configured.sort()).toEqual([A, B].sort());

      await server.stop();
      server = undefined;
      await cache.shutdown();
    });

    async function startWithCache(): Promise<{ configured: string[]; stop: () => Promise<void> }> {
      const configured: string[] = [];
      const cache = createTACInstanceCache({
        getTACConfigurationForAccountSid: accountSid =>
          accountSid === A ? { config: tenantConfig(accountSid) } : undefined,
        configureTACInstance: (tac, accountSid) => {
          configured.push(accountSid);
          tac.registerChannel(new VoiceChannel(tac));
        },
      });
      server = new TACServer({ getTAC: cache.getTAC, port });
      await server.start();
      return {
        configured,
        stop: async () => {
          await server!.stop();
          server = undefined;
          await cache.shutdown();
        },
      };
    }

    it('builds no TAC for a forged request', async () => {
      const { configured, stop } = await startWithCache();
      const forged = await postForm('/twiml', { AccountSid: A, CallSid: 'CA1' }, token(B));
      expect(forged.status).toBe(403);
      expect(configured).toEqual([]);

      const signed = await postForm('/twiml', { AccountSid: A, CallSid: 'CA2' }, token(A));
      expect(signed.status).toBe(200);
      expect(configured).toEqual([A]);
      await stop();
    });

    it('answers a forged request for a tenant with an invalid config like any forged request', async () => {
      const configured: string[] = [];
      const cache = createTACInstanceCache({
        getTACConfigurationForAccountSid: accountSid => ({
          config: { accountSid, authToken: token(accountSid) } as never,
        }),
        configureTACInstance: (_tac, accountSid) => {
          configured.push(accountSid);
        },
      });
      server = new TACServer({ getTAC: cache.getTAC, port });
      await server.start();

      const forged = await postForm('/twiml', { AccountSid: A, CallSid: 'CA1' }, token(B));
      expect(forged.status).toBe(403);
      expect(configured).toEqual([]);

      await server.stop();
      server = undefined;
      await cache.shutdown();
    });

    it.each([
      ['missing', undefined],
      ['not a string', 123],
    ])('answers 403 and builds nothing when the auth token is %s', async (_name, authToken) => {
      const configured: string[] = [];
      const cache = createTACInstanceCache({
        getTACConfigurationForAccountSid: accountSid => {
          const { authToken: _omit, ...rest } = tenantConfig(accountSid);
          return { config: (authToken === undefined ? rest : { ...rest, authToken }) as never };
        },
        configureTACInstance: (_tac, accountSid) => {
          configured.push(accountSid);
        },
      });
      server = new TACServer({ getTAC: cache.getTAC, port });
      await server.start();

      const res = await postForm('/twiml', { AccountSid: A, CallSid: 'CA1' }, token(A));
      expect(res.status).toBe(403);
      expect(configured).toEqual([]);

      await server.stop();
      server = undefined;
      await cache.shutdown();
    });

    it("logs the cache's backoff rejection as a one-line warning, on HTTP and WebSocket", async () => {
      const cache = createTACInstanceCache({
        getTACConfigurationForAccountSid: accountSid => ({ config: tenantConfig(accountSid) }),
        configureTACInstance: () => {
          throw new Error('agent setup failed');
        },
        buildRetryBackoffMs: { initial: 60_000 },
      });
      server = new TACServer({ getTAC: cache.getTAC, port });
      await server.start();
      const warn = vi.spyOn(server.fastify.log, 'warn');
      const error = vi.spyOn(server.fastify.log, 'error');
      const backingOff = (): unknown[][] =>
        warn.mock.calls.filter(call => call[1] === 'TAC build backing off');

      const failed = await postForm('/twiml', { AccountSid: A, CallSid: 'CA1' }, token(A));
      expect(failed.status).toBe(503);
      expect(error.mock.calls.filter(call => call[1] === 'TAC lookup failed')).toHaveLength(1);
      expect(backingOff()).toHaveLength(0);

      const rejected = await postForm('/twiml', { AccountSid: A, CallSid: 'CA2' }, token(A));
      expect(rejected.status).toBe(503);
      expect(backingOff()).toHaveLength(1);
      expect(backingOff()[0]![0]).toEqual({
        accountSid: A,
        error: expect.stringMatching(
          new RegExp(`^TAC build for ${A} failed recently; backing off`)
        ),
      });

      const signature = twilio.getExpectedTwilioSignature(token(A), `wss://localhost:${port}/ws`, {
        accountSid: A,
      });
      const ws = new WebSocket(`ws://localhost:${port}/ws?accountSid=${A}`, {
        headers: { 'x-twilio-signature': signature },
      });
      expect((await handshakeStatus(ws)).status).toBe(503);
      expect(backingOff()).toHaveLength(2);
      expect(error.mock.calls.filter(call => call[1] === 'TAC lookup failed')).toHaveLength(1);

      await server.stop();
      server = undefined;
      await cache.shutdown();
    });

    it('builds no TAC for a forged WebSocket upgrade', async () => {
      const { configured, stop } = await startWithCache();
      const signature = twilio.getExpectedTwilioSignature(token(B), `wss://localhost:${port}/ws`, {
        accountSid: A,
      });
      const ws = new WebSocket(`ws://localhost:${port}/ws?accountSid=${A}`, {
        headers: { 'x-twilio-signature': signature },
      });
      expect((await handshakeStatus(ws)).status).toBe(403);
      expect(configured).toEqual([]);
      await stop();
    });
  });
});

describe('TACServer single-tenant mode', () => {
  it('still takes a TAC and does not require accountSid', async () => {
    const port = getPort();
    const tac = await TAC.create({
      config: tenantConfig(A),
    });
    tac.registerChannel(new VoiceChannel(tac));
    const server = new TACServer(tac, { port });
    await server.start();

    const params = { CallSid: 'CA1' };
    const res = await fetch(`http://localhost:${port}/twiml`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-Twilio-Signature': signForm(token(A), `https://localhost:${port}/twiml`, params),
      },
      body: new URLSearchParams(params).toString(),
    });

    expect(res.status).toBe(200);
    expect(await res.text()).toContain('url="wss://agents.example.com/ws"');
    await server.stop();
    tac.shutdown();
  });
});
