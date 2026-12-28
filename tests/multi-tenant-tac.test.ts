import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { mockShutdownAnalytics } = vi.hoisted(() => ({
  mockShutdownAnalytics: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../packages/core/src/lib/analytics', async importOriginal => ({
  ...(await importOriginal<typeof import('../packages/core/src/lib/analytics')>()),
  shutdownAnalytics: mockShutdownAnalytics,
}));

import { TAC, VoiceChannel } from '@twilio/tac-core';

const config = {
  accountSid: 'AC' + 'a'.repeat(32),
  authToken: 'token',
  apiKey: 'SKkey',
  apiSecret: 'secret',
  phoneNumber: '+15555550100',
};

describe('TAC activity tracking', () => {
  let tac: TAC;

  beforeEach(async () => {
    vi.useFakeTimers({ now: 1_000 });
    tac = await TAC.create({ config });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('starts idle', () => {
    expect(tac.isIdle()).toBe(true);
  });

  it('is busy while any activity is open', () => {
    const releaseA = tac.trackActivity();
    const releaseB = tac.trackActivity();
    releaseA();
    expect(tac.isIdle()).toBe(false);
    releaseB();
    expect(tac.isIdle()).toBe(true);
  });

  it('ignores a release called twice', () => {
    const releaseA = tac.trackActivity();
    const releaseB = tac.trackActivity();
    releaseA();
    releaseA();
    expect(tac.isIdle()).toBe(false);
    releaseB();
    expect(tac.isIdle()).toBe(true);
  });

  it('records when it last went idle, on the performance.now() clock', () => {
    const created = performance.now();
    expect(tac.lastActiveAt).toBe(created);
    const release = tac.trackActivity();
    vi.advanceTimersByTime(4_000);
    expect(tac.lastActiveAt).toBe(created + 4_000); // busy counts as active now
    vi.advanceTimersByTime(2_000);
    release();
    vi.advanceTimersByTime(2_000);
    expect(tac.lastActiveAt).toBe(created + 6_000);
  });

  it('ignores wall-clock jumps', () => {
    const before = tac.lastActiveAt;
    vi.setSystemTime(Date.now() + 86_400_000);
    expect(tac.lastActiveAt).toBe(before);
  });

  it('whenIdle resolves at once when idle', async () => {
    await expect(tac.whenIdle()).resolves.toBeUndefined();
  });

  it('whenIdle resolves after the last activity ends', async () => {
    const release = tac.trackActivity();
    let resolved = false;
    const idle = tac.whenIdle().then(() => {
      resolved = true;
    });
    await Promise.resolve();
    expect(resolved).toBe(false);
    release();
    await idle;
    expect(resolved).toBe(true);
  });
});

describe('TAC.shutdown analytics flush', () => {
  beforeEach(() => {
    mockShutdownAnalytics.mockClear();
  });

  it('flushes the shared analytics client by default', async () => {
    const tac = await TAC.create({ config });
    tac.shutdown();
    expect(mockShutdownAnalytics).toHaveBeenCalledTimes(1);
  });

  it('shuts down its channels', async () => {
    const tac = await TAC.create({
      config: { ...config, voicePublicDomain: 'agents.example.com' },
    });
    const voice = new VoiceChannel(tac);
    tac.registerChannel(voice);
    const channelShutdown = vi.spyOn(voice, 'shutdown');
    tac.shutdown();
    expect(channelShutdown).toHaveBeenCalledTimes(1);
    expect(tac.getChannel('voice')).toBeUndefined();
  });
});

describe('TAC.enableAccountSidInCallbackUrls', () => {
  it('tags the callback URLs the TAC builds', async () => {
    const tac = await TAC.create({
      config: { ...config, voicePublicDomain: 'agents.example.com' },
    });
    expect(tac.getConfig().callEventUrl('status')).not.toContain('accountSid=');
    tac.enableAccountSidInCallbackUrls();
    expect(tac.getConfig().callEventUrl('status')).toBe(
      `https://agents.example.com/twilio/call-events/status?accountSid=${config.accountSid}`
    );
  });
});
