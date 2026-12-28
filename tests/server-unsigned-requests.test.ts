import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { CALL_EVENT_KINDS, TAC, TACConfig, VoiceChannel } from '@twilio/tac-core';
import { TACServer } from '@twilio/tac-server';
import { createTestTAC } from './helpers/tac';

// twilio isn't mocked here, so its real signature check runs.
describe('TACServer rejects unsigned requests', () => {
  let tac: TAC;
  let server: TACServer;

  beforeAll(async () => {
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
    server = new TACServer(tac, {
      development: true,
      host: '127.0.0.1',
      port: 0,
      webhookPaths: { cintel: '/cintel' },
    });
    await server.start();
  });

  afterAll(async () => {
    await server.stop();
    tac.shutdown();
  });

  it.each(CALL_EVENT_KINDS)('on the call %s callback', async kind => {
    const response = await server.fastify.inject({
      method: 'POST',
      url: tac.getConfig().callEventPath(kind),
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: 'CallSid=CA123&CallStatus=completed&AnsweredBy=human&RecordingStatus=completed',
    });

    expect(response.statusCode).toBe(403);
  });

  it('on the Conversation Intelligence webhook', async () => {
    const response = await server.fastify.inject({
      method: 'POST',
      url: '/cintel?bodySHA256=abc123',
      headers: { 'content-type': 'application/json' },
      payload: '{"eventType":"OPERATOR_RESULT"}',
    });

    expect(response.statusCode).toBe(403);
  });
});
