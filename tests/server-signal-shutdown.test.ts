import { describe, it, expect, vi, afterEach } from 'vitest';
import { TAC, TACConfig, VoiceChannel } from '@twilio/tac-core';
import { TACServer } from '@twilio/tac-server';
import { createTestTAC } from './helpers/tac';

type Listener = (...args: unknown[]) => void;

describe('TACServer signal shutdown', () => {
  let tac: TAC;
  let server: TACServer;

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await server?.stop().catch(() => {});
  });

  /** Start a server and return the SIGTERM listener its shutdown plugin added. */
  async function startServer(): Promise<Listener> {
    tac = await createTestTAC(
      new TACConfig({
        accountSid: 'ACtest123456789',
        authToken: 'test_token_123',
        apiKey: 'test_api_key',
        apiSecret: 'test_api_token',
        phoneNumber: '+15551234567',
        conversationConfigurationId: 'conv_configuration_01kbjqhn79f0fvwfsxqzd5nqhd',
        voicePublicDomain: 'test.ngrok.io',
      })
    );
    tac.registerChannel(new VoiceChannel(tac));
    server = new TACServer(tac, { development: true, host: '127.0.0.1', port: 0 });

    const before = new Set(process.listeners('SIGTERM'));
    await server.start();
    const added = process.listeners('SIGTERM').filter(l => !before.has(l));
    expect(added).toHaveLength(1);
    // Called directly rather than via process.emit, so no other SIGTERM
    // listener in the test worker runs; and removed so it can't fire later.
    process.removeListener('SIGTERM', added[0]!);
    return added[0] as Listener;
  }

  it('lets the WebSocket drain run past the plugin default 10 s, then shuts TAC down', async () => {
    const onSigterm = await startServer();
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const tacShutdown = vi.spyOn(tac, 'shutdown');

    // A live call: one open WebSocket.
    const clients = server.fastify.websocketServer.clients as Set<unknown>;
    const liveCall = {};
    clients.add(liveCall);

    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'Date'] });
    onSigterm();

    // The plugin's default timeout would have exited with code 1 here.
    await vi.advanceTimersByTimeAsync(20_000);
    expect(exit).not.toHaveBeenCalled();
    expect(tacShutdown).not.toHaveBeenCalled();

    // The call ends; the next drain check sees no WebSockets.
    clients.delete(liveCall);
    await vi.advanceTimersByTimeAsync(5_000);
    vi.useRealTimers();

    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
    expect(tacShutdown).toHaveBeenCalledWith({ flushAnalytics: false });
  });

  it('still exits once the drain times out with a call that never ends', async () => {
    const onSigterm = await startServer();
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const tacShutdown = vi.spyOn(tac, 'shutdown');

    const clients = server.fastify.websocketServer.clients as Set<unknown>;
    // fastify.close() closes the WebSockets still open after the drain.
    const stuckCall = { close: vi.fn(() => clients.delete(stuckCall)) };
    clients.add(stuckCall);

    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'Date'] });
    onSigterm();

    // The drain gives up at 30 s and shutdown continues, inside the hard limit.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(tacShutdown).toHaveBeenCalledWith({ flushAnalytics: false });
    vi.useRealTimers();

    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
    expect(exit).not.toHaveBeenCalledWith(1);
    expect(stuckCall.close).toHaveBeenCalled();
  });
});
