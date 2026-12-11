import { describe, it, expect, vi } from 'vitest';
import { createTestTAC } from './helpers/tac';
import { assertNoResidualState } from './helpers/voice-invariants';
import {
  ConversationRelayProvider,
  VoiceChannel,
  TAC,
  TACConfig,
  ConversationSession,
  InterruptCallback,
} from '@twilio/tac-core';
import {
  InterruptMessageSchema,
  DtmfMessageSchema,
  WebSocketMessageSchema,
  DtmfEvent,
} from '@twilio/tac-core';

describe('VoiceChannel', () => {
  const getTestConfig = () => ({
    accountSid: 'ACtest123',
    authToken: 'test_token_123',
    apiKey: 'test_api_key',
    apiSecret: 'test_api_token',
    phoneNumber: '+15551234567',
    conversationConfigurationId: 'conv_configuration_01kbjqhn79f0fvwfsxqzd5nqhd',
  });

  it('requires phoneNumber(s) on TAC config', async () => {
    const { phoneNumber: _omitted, ...configWithoutPhone } = getTestConfig();
    const tacWithoutPhone = await createTestTAC(configWithoutPhone);
    expect(() => new VoiceChannel(tacWithoutPhone)).toThrow(
      /phoneNumber\(s\) is required for Voice channel/
    );
  });

  describe('connectConversationRelay()', () => {
    it('should generate TwiML without welcomeGreeting', async () => {
      const tac = await createTestTAC(getTestConfig());
      const voiceChannel = new VoiceChannel(tac);

      const twiml = voiceChannel.connectConversationRelay({
        url: 'wss://example.com/conversation-relay',
      });

      expect(twiml).toContain('url="wss://example.com/conversation-relay"');
      expect(twiml).not.toContain('welcomeGreeting');
    });

    it('should generate TwiML with welcomeGreeting', async () => {
      const tac = await createTestTAC(getTestConfig());
      const voiceChannel = new VoiceChannel(tac);

      const twiml = voiceChannel.connectConversationRelay({
        url: 'wss://example.com/conversation-relay',
        welcomeGreeting: 'Hello! How can I help you today?',
      });

      expect(twiml).toContain('url="wss://example.com/conversation-relay"');
      expect(twiml).toContain('welcomeGreeting="Hello! How can I help you today?"');
    });

    it('should handle undefined welcomeGreeting', async () => {
      const tac = await createTestTAC(getTestConfig());
      const voiceChannel = new VoiceChannel(tac);

      const twiml = voiceChannel.connectConversationRelay({
        url: 'wss://example.com/conversation-relay',
        welcomeGreeting: undefined,
      });

      expect(twiml).toContain('url="wss://example.com/conversation-relay"');
      expect(twiml).not.toContain('welcomeGreeting');
    });
  });

  describe('getWebsocket()', () => {
    it('should return null for unknown conversation', async () => {
      const tac = await createTestTAC(getTestConfig());
      const voiceChannel = new VoiceChannel(tac);

      const ws = voiceChannel.getWebsocket('CA_unknown' as any);

      expect(ws).toBeNull();
    });
  });

  describe('isConversationActive()', () => {
    it('should return false for unknown conversation', async () => {
      const tac = await createTestTAC(getTestConfig());
      const voiceChannel = new VoiceChannel(tac);

      const isActive = voiceChannel.isConversationActive('CA_unknown' as any);

      expect(isActive).toBe(false);
    });
  });

  describe('stream task management', () => {
    it('should start and track a stream task', async () => {
      const tac = await createTestTAC(getTestConfig());
      const voiceChannel = new VoiceChannel(tac);
      const conversationId = 'CH_test_123' as any;

      const task = voiceChannel.startStreamTask(conversationId);

      expect(task.controller).toBeInstanceOf(AbortController);
      expect(task.hasSentTokens).toBe(false);
      expect(voiceChannel.hasActiveStreamTask(conversationId)).toBe(true);
    });

    it('should cancel an active stream task', async () => {
      const tac = await createTestTAC(getTestConfig());
      const voiceChannel = new VoiceChannel(tac);
      const conversationId = 'CH_test_123' as any;

      const task = voiceChannel.startStreamTask(conversationId);
      const cancelled = voiceChannel.cancelStreamTask(conversationId);

      expect(cancelled).toBe(true);
      expect(task.controller.signal.aborted).toBe(true);
      expect(voiceChannel.hasActiveStreamTask(conversationId)).toBe(false);
    });

    it('should return false when cancelling non-existent task', async () => {
      const tac = await createTestTAC(getTestConfig());
      const voiceChannel = new VoiceChannel(tac);

      const cancelled = voiceChannel.cancelStreamTask('CH_nonexistent' as any);

      expect(cancelled).toBe(false);
    });

    it('should complete a stream task (remove from tracking)', async () => {
      const tac = await createTestTAC(getTestConfig());
      const voiceChannel = new VoiceChannel(tac);
      const conversationId = 'CH_test_123' as any;

      voiceChannel.startStreamTask(conversationId);
      expect(voiceChannel.hasActiveStreamTask(conversationId)).toBe(true);

      voiceChannel.completeStreamTask(conversationId);
      expect(voiceChannel.hasActiveStreamTask(conversationId)).toBe(false);
    });

    it('should replace existing stream task when starting new one', async () => {
      const tac = await createTestTAC(getTestConfig());
      const voiceChannel = new VoiceChannel(tac);
      const conversationId = 'CH_test_123' as any;

      const firstTask = voiceChannel.startStreamTask(conversationId);
      const secondTask = voiceChannel.startStreamTask(conversationId);

      expect(firstTask.controller.signal.aborted).toBe(true);
      expect(secondTask.controller.signal.aborted).toBe(false);
      expect(voiceChannel.hasActiveStreamTask(conversationId)).toBe(true);
    });

    it('should report inactive for aborted task', async () => {
      const tac = await createTestTAC(getTestConfig());
      const voiceChannel = new VoiceChannel(tac);
      const conversationId = 'CH_test_123' as any;

      voiceChannel.startStreamTask(conversationId);
      voiceChannel.cancelStreamTask(conversationId);

      expect(voiceChannel.hasActiveStreamTask(conversationId)).toBe(false);
    });
  });

  describe('shutdown()', () => {
    it('should clear all stream tasks on shutdown', async () => {
      const tac = await createTestTAC(getTestConfig());
      const voiceChannel = new VoiceChannel(tac);

      voiceChannel.startStreamTask('CH_1' as any);
      voiceChannel.startStreamTask('CH_2' as any);

      expect(voiceChannel.hasActiveStreamTask('CH_1' as any)).toBe(true);
      expect(voiceChannel.hasActiveStreamTask('CH_2' as any)).toBe(true);

      voiceChannel.shutdown();

      expect(voiceChannel.hasActiveStreamTask('CH_1' as any)).toBe(false);
      expect(voiceChannel.hasActiveStreamTask('CH_2' as any)).toBe(false);
    });

    it('should clear WebSocket references on shutdown', async () => {
      const tac = await createTestTAC(getTestConfig());
      const voiceChannel = new VoiceChannel(tac);

      // Start with no WebSocket connections
      expect(voiceChannel.getWebsocket('CH_test' as any)).toBeNull();

      // After shutdown, should still return null (cleared state)
      voiceChannel.shutdown();
      expect(voiceChannel.getWebsocket('CH_test' as any)).toBeNull();
    });
  });

  describe('ConversationRelay attributes', () => {
    it('should apply transcription configuration', async () => {
      const tac = await createTestTAC(getTestConfig());
      const voiceChannel = new VoiceChannel(tac);

      const twiml = voiceChannel.connectConversationRelay({
        url: 'wss://example.com/conversation-relay',
        transcriptionProvider: 'Deepgram',
        transcriptionLanguage: 'en-AU',
        speechModel: 'nova-3-general',
      });

      expect(twiml).toContain('transcriptionProvider="Deepgram"');
      expect(twiml).toContain('transcriptionLanguage="en-AU"');
      expect(twiml).toContain('speechModel="nova-3-general"');
    });

    it('should apply TTS configuration', async () => {
      const tac = await createTestTAC(getTestConfig());
      const voiceChannel = new VoiceChannel(tac);

      const twiml = voiceChannel.connectConversationRelay({
        url: 'wss://example.com/conversation-relay',
        ttsProvider: 'Google',
        ttsLanguage: 'en-US',
        voice: 'en-US-Journey-O',
      });

      expect(twiml).toContain('ttsProvider="Google"');
      expect(twiml).toContain('voice="en-US-Journey-O"');
    });

    it('should apply interaction configuration', async () => {
      const tac = await createTestTAC(getTestConfig());
      const voiceChannel = new VoiceChannel(tac);

      const twiml = voiceChannel.connectConversationRelay({
        url: 'wss://example.com/conversation-relay',
        interruptible: 'any',
        interruptSensitivity: 'high',
        dtmfDetection: true,
        hints: 'account balance, billing, payment',
      });

      expect(twiml).toContain('interruptible="any"');
      expect(twiml).toContain('dtmfDetection="true"');
      expect(twiml).toContain('hints="account balance, billing, payment"');
    });

    it('should filter out undefined attributes', async () => {
      const tac = await createTestTAC(getTestConfig());
      const voiceChannel = new VoiceChannel(tac);

      const twiml = voiceChannel.connectConversationRelay({
        url: 'wss://example.com/conversation-relay',
        interruptible: 'any',
        hints: undefined, // should not appear
      });

      expect(twiml).toContain('interruptible="any"');
      expect(twiml).not.toContain('hints=');
    });

    it('should support multiple language configurations', async () => {
      const tac = await createTestTAC(getTestConfig());
      const voiceChannel = new VoiceChannel(tac);

      const twiml = voiceChannel.connectConversationRelay({
        url: 'wss://example.com/conversation-relay',
        language: 'en-AU', // Default language
        languages: [
          {
            code: 'en-AU',
            ttsProvider: 'ElevenLabs',
            voice: 'IKne3meq5aSn9XLyUdCD',
            transcriptionProvider: 'Deepgram',
            speechModel: 'nova-3-general',
          },
          {
            code: 'en-NZ',
            ttsProvider: 'ElevenLabs',
            voice: 'VEWZvLXUrFL3O7dUnBSW',
            transcriptionProvider: 'Deepgram',
            speechModel: 'nova-3-general',
          },
        ],
      });

      expect(twiml).toContain('language="en-AU"');
      expect(twiml).toContain('<Language code="en-AU"');
      expect(twiml).toContain('ttsProvider="ElevenLabs"');
      expect(twiml).toContain('<Language code="en-NZ"');
    });

    it('should throw error for invalid configuration', async () => {
      const tac = await createTestTAC(getTestConfig());
      const voiceChannel = new VoiceChannel(tac);

      expect(() => {
        voiceChannel.connectConversationRelay({
          url: 'invalid-url', // Not a valid URL
        });
      }).toThrow('Invalid ConversationRelay configuration');
    });
  });

  describe('handleIncomingCall', () => {
    // handleIncomingCall now derives the WebSocket URL from
    // TACConfig.voicePublicDomain and layers in VoiceChannelConfig.defaultTwimlOptions.
    const getVoiceConfig = () => ({ ...getTestConfig(), voicePublicDomain: 'example.com' });

    it('should derive the WebSocket URL from voicePublicDomain', async () => {
      const tac = await createTestTAC(getVoiceConfig());
      const voiceChannel = new VoiceChannel(tac);

      const twiml = await voiceChannel.handleIncomingCall();

      expect(twiml).toContain('url="wss://example.com/ws"');
      expect(twiml).toContain('conversationConfiguration=');
    });

    describe('dialed-number allowlist', () => {
      const captureErrors = (voiceChannel: VoiceChannel) => {
        const errors: Array<{ error: Error; context?: Record<string, unknown> }> = [];
        voiceChannel.on('error', ({ error, context }) => {
          errors.push({ error, context });
        });
        return errors;
      };

      it('rejects a call to a phone number outside phoneNumbers and reports it', async () => {
        const tac = await createTestTAC(getVoiceConfig());
        const create = vi.spyOn(tac.getConversationClient()!, 'createOrReuseConversation');
        const voiceChannel = new VoiceChannel(tac);
        const customizer = vi.fn().mockResolvedValue({});
        voiceChannel.onInboundCallTwiml(customizer);
        const errors = captureErrors(voiceChannel);

        const twiml = await voiceChannel.handleIncomingCall({
          callSid: 'CA_UNCONF',
          from: '+15559876543',
          to: '+15555555551',
        });

        expect(twiml).toContain('<Reject/>');
        expect(twiml).not.toContain('<Connect');
        expect(create).not.toHaveBeenCalled();
        expect(customizer).not.toHaveBeenCalled();
        expect(errors).toHaveLength(1);
        expect(errors[0]!.error.name).toBe('UnconfiguredAgentAddressError');
        expect(errors[0]!.context).toMatchObject({
          call_sid: 'CA_UNCONF',
          channel: 'VOICE',
          dropped_inbound: true,
        });
        expect(JSON.stringify(errors[0]!.context)).not.toContain('+15555555551');
      });

      it('accepts a call to a non-default configured number', async () => {
        const tac = await createTestTAC({
          ...getVoiceConfig(),
          phoneNumbers: ['+15551234567', '+15555555550'],
        });
        vi.spyOn(tac.getConversationClient()!, 'createOrReuseConversation').mockResolvedValue({
          conversation: { id: 'conv_ok' },
          reused: false,
        } as any);
        const voiceChannel = new VoiceChannel(tac);
        const errors = captureErrors(voiceChannel);

        const twiml = await voiceChannel.handleIncomingCall({
          callSid: 'CA_OK',
          from: '+15559876543',
          to: '+15555555550',
        });

        expect(twiml).toContain('<ConversationRelay');
        expect(twiml).not.toContain('<Reject');
        expect(errors).toHaveLength(0);
      });

      it.each(['sip:agent@example.sip.twilio.com', 'client:agent', 'SIP:agent@example.com'])(
        'does not check a %s call against phoneNumbers',
        async to => {
          const tac = await createTestTAC(getVoiceConfig());
          vi.spyOn(tac.getConversationClient()!, 'createOrReuseConversation').mockResolvedValue({
            conversation: { id: 'conv_sip' },
            reused: false,
          } as any);
          const voiceChannel = new VoiceChannel(tac);
          const errors = captureErrors(voiceChannel);

          const twiml = await voiceChannel.handleIncomingCall({
            callSid: 'CA_SIP',
            from: '+15559876543',
            to,
          });

          expect(twiml).toContain('<ConversationRelay');
          expect(twiml).not.toContain('<Reject');
          expect(errors).toHaveLength(0);
        }
      );
    });

    describe('conversation pre-create', () => {
      const request = { callSid: 'CA123', from: '+15559876543', to: '+15551234567' };

      it('routes the call to a pre-created conversation and drops the configuration', async () => {
        const tac = await createTestTAC(getVoiceConfig());
        const create = vi
          .spyOn(tac.getConversationClient()!, 'createOrReuseConversation')
          .mockResolvedValue({
            conversation: { id: 'conv_conversation_pre' },
            reused: false,
          } as any);
        const voiceChannel = new VoiceChannel(tac);

        const twiml = await voiceChannel.handleIncomingCall(request);

        expect(create).toHaveBeenCalledWith(
          [
            { type: 'CUSTOMER', addresses: [{ channel: 'VOICE', address: '+15559876543' }] },
            { type: 'AI_AGENT', addresses: [{ channel: 'VOICE', address: '+15551234567' }] },
          ],
          undefined,
          { signal: expect.any(AbortSignal) }
        );
        expect(twiml).toContain('conversationId="conv_conversation_pre"');
        expect(twiml).not.toContain('conversationConfiguration=');
        expect(twiml).toContain('name="tacConversationId" value="conv_conversation_pre"');
      });

      it('routes concurrent calls from one customer to the same conversation', async () => {
        const tac = await createTestTAC(getVoiceConfig());
        const create = vi
          .spyOn(tac.getConversationClient()!, 'createOrReuseConversation')
          .mockResolvedValueOnce({ conversation: { id: 'conv_shared' }, reused: false } as any)
          .mockResolvedValueOnce({ conversation: { id: 'conv_shared' }, reused: true } as any);
        const voiceChannel = new VoiceChannel(tac);

        const [first, second] = await Promise.all([
          voiceChannel.handleIncomingCall(request),
          voiceChannel.handleIncomingCall({ ...request, callSid: 'CA456' }),
        ]);

        expect(create).toHaveBeenCalledTimes(2);
        expect(first).toContain('conversationId="conv_shared"');
        expect(second).toContain('conversationId="conv_shared"');
      });

      it('reuses a leaked empty conversation left by an earlier call', async () => {
        const tac = await createTestTAC(getVoiceConfig());
        vi.spyOn(tac.getConversationClient()!, 'createOrReuseConversation').mockResolvedValue({
          conversation: { id: 'conv_leaked' },
          reused: true,
        } as any);
        const voiceChannel = new VoiceChannel(tac);

        const twiml = await voiceChannel.handleIncomingCall(request);

        expect(twiml).toContain('conversationId="conv_leaked"');
      });

      it('falls back to the configuration when the create fails', async () => {
        const tac = await createTestTAC(getVoiceConfig());
        vi.spyOn(tac.getConversationClient()!, 'createOrReuseConversation').mockRejectedValue(
          new Error('boom')
        );
        const voiceChannel = new VoiceChannel(tac);

        const twiml = await voiceChannel.handleIncomingCall(request);

        expect(twiml).toContain('conversationConfiguration=');
        expect(twiml).not.toContain('conversationId=');
      });

      it('does not create when the customizer already set a conversationId', async () => {
        const tac = await createTestTAC(getVoiceConfig());
        const create = vi.spyOn(tac.getConversationClient()!, 'createOrReuseConversation');
        const voiceChannel = new VoiceChannel(tac);
        voiceChannel.onInboundCallTwiml(async () => ({ conversationId: 'conv_conversation_mine' }));

        const twiml = await voiceChannel.handleIncomingCall(request);

        expect(create).not.toHaveBeenCalled();
        expect(twiml).toContain('conversationId="conv_conversation_mine"');
        expect(twiml).not.toContain('conversationConfiguration=');
      });

      it('falls back to the configuration when the create hangs past the limit', async () => {
        vi.useFakeTimers();
        try {
          const tac = await createTestTAC(getVoiceConfig());
          let signal: AbortSignal | undefined;
          vi.spyOn(tac.getConversationClient()!, 'createOrReuseConversation').mockImplementation(
            (_participants, _metadata, options) =>
              new Promise((_resolve, reject) => {
                signal = options?.signal;
                signal?.addEventListener('abort', () => reject(new Error('canceled')));
              })
          );
          const voiceChannel = new VoiceChannel(tac);

          const pending = voiceChannel.handleIncomingCall(request);
          await vi.advanceTimersByTimeAsync(4999);
          expect(signal?.aborted).toBe(false);
          await vi.advanceTimersByTimeAsync(1);
          const twiml = await pending;

          expect(signal?.aborted).toBe(true);
          expect(twiml).toContain('conversationConfiguration=');
          expect(twiml).not.toContain('conversationId=');
        } finally {
          vi.useRealTimers();
        }
      });

      it('treats an empty conversationId as unset and pre-creates', async () => {
        const tac = await createTestTAC(getVoiceConfig());
        vi.spyOn(tac.getConversationClient()!, 'createOrReuseConversation').mockResolvedValue({
          conversation: { id: 'conv_conversation_pre' },
          reused: false,
        } as any);
        const voiceChannel = new VoiceChannel(tac);
        voiceChannel.onInboundCallTwiml(async () => ({ conversationId: '' }));

        const twiml = await voiceChannel.handleIncomingCall(request);

        expect(twiml).toContain('conversationId="conv_conversation_pre"');
      });

      it('omits an empty conversationId and keeps the configuration when the create fails', async () => {
        const tac = await createTestTAC(getVoiceConfig());
        vi.spyOn(tac.getConversationClient()!, 'createOrReuseConversation').mockRejectedValue(
          new Error('boom')
        );
        const voiceChannel = new VoiceChannel(tac);
        voiceChannel.onInboundCallTwiml(async () => ({ conversationId: '' }));

        const twiml = await voiceChannel.handleIncomingCall(request);

        expect(twiml).toContain('conversationConfiguration=');
        expect(twiml).not.toContain('conversationId=');
      });

      it('does not create when the channel defaults set a conversationId', async () => {
        const tac = await createTestTAC(getVoiceConfig());
        const create = vi.spyOn(tac.getConversationClient()!, 'createOrReuseConversation');
        const voiceChannel = new VoiceChannel(tac, {
          defaultTwimlOptions: { conversationId: 'conv_conversation_default' },
        });

        const twiml = await voiceChannel.handleIncomingCall(request);

        expect(create).not.toHaveBeenCalled();
        expect(twiml).toContain('conversationId="conv_conversation_default"');
        expect(twiml).not.toContain('conversationConfiguration=');
      });

      it('does not create when the customizer selects another configuration', async () => {
        const tac = await createTestTAC(getVoiceConfig());
        const create = vi.spyOn(tac.getConversationClient()!, 'createOrReuseConversation');
        const voiceChannel = new VoiceChannel(tac);
        voiceChannel.onInboundCallTwiml(async () => ({ conversationConfiguration: 'conf_other' }));

        const twiml = await voiceChannel.handleIncomingCall(request);

        expect(create).not.toHaveBeenCalled();
        expect(twiml).toContain('conversationConfiguration="conf_other"');
        expect(twiml).not.toContain('conversationId=');
      });

      it('does not create when the customizer clears the configuration', async () => {
        const tac = await createTestTAC(getVoiceConfig());
        const create = vi.spyOn(tac.getConversationClient()!, 'createOrReuseConversation');
        const voiceChannel = new VoiceChannel(tac);
        voiceChannel.onInboundCallTwiml(async () => ({ conversationConfiguration: undefined }));

        const twiml = await voiceChannel.handleIncomingCall(request);

        expect(create).not.toHaveBeenCalled();
        expect(twiml).not.toContain('conversationConfiguration=');
        expect(twiml).not.toContain('conversationId=');
      });

      it('keeps customParameters from lower layers alongside tacConversationId', async () => {
        const tac = await createTestTAC(getVoiceConfig());
        vi.spyOn(tac.getConversationClient()!, 'createOrReuseConversation').mockResolvedValue({
          conversation: { id: 'conv_conversation_pre' },
          reused: false,
        } as any);
        const voiceChannel = new VoiceChannel(tac, {
          defaultTwimlOptions: { customParameters: { tenant: 'acme' } },
        });

        const twiml = await voiceChannel.handleIncomingCall(request);

        expect(twiml).toContain('name="tenant" value="acme"');
        expect(twiml).toContain('name="tacConversationId" value="conv_conversation_pre"');
      });
    });

    it('should throw when voicePublicDomain is not set', async () => {
      const tac = await createTestTAC(getTestConfig());
      const voiceChannel = new VoiceChannel(tac);

      await expect(voiceChannel.handleIncomingCall()).rejects.toThrow('voicePublicDomain');
    });

    it('should apply defaultTwimlOptions to generated TwiML', async () => {
      const tac = await createTestTAC(getVoiceConfig());
      const voiceChannel = new VoiceChannel(tac, {
        defaultTwimlOptions: {
          transcriptionProvider: 'Deepgram',
          interruptible: 'any',
          hints: 'technical support, billing',
        },
      });

      const twiml = await voiceChannel.handleIncomingCall();

      expect(twiml).toContain('transcriptionProvider="Deepgram"');
      expect(twiml).toContain('interruptible="any"');
      expect(twiml).toContain('hints="technical support, billing"');
    });

    it('should apply multi-language defaultTwimlOptions', async () => {
      const tac = await createTestTAC(getVoiceConfig());
      const voiceChannel = new VoiceChannel(tac, {
        defaultTwimlOptions: {
          language: 'en-US',
          languages: [
            { code: 'en-US', ttsProvider: 'Google', voice: 'en-US-Journey-O' },
            { code: 'es-ES', ttsProvider: 'Google', voice: 'es-ES-Standard-A' },
          ],
        },
      });

      const twiml = await voiceChannel.handleIncomingCall();

      expect(twiml).toContain('language="en-US"');
      expect(twiml).toContain('<Language code="en-US"');
      expect(twiml).toContain('<Language code="es-ES"');
    });

    it('should include welcomeGreeting from defaultTwimlOptions', async () => {
      const tac = await createTestTAC(getVoiceConfig());
      const voiceChannel = new VoiceChannel(tac, {
        defaultTwimlOptions: { welcomeGreeting: 'Hello! How can I help you today?' },
      });

      const twiml = await voiceChannel.handleIncomingCall();

      expect(twiml).toContain('welcomeGreeting="Hello! How can I help you today?"');
    });

    it('should apply the fixed default welcomeGreeting when no layer sets one', async () => {
      const tac = await createTestTAC(getVoiceConfig());
      const voiceChannel = new VoiceChannel(tac);

      const twiml = await voiceChannel.handleIncomingCall();

      expect(twiml).toContain('welcomeGreeting="Hello! How can I assist you today?"');
    });
  });

  describe('handleIncomingCall TwiML merge layers', () => {
    const getVoiceConfig = () => ({ ...getTestConfig(), voicePublicDomain: 'example.com' });

    it('should let defaultTwimlOptions override conversationConfiguration', async () => {
      const tac = await createTestTAC(getVoiceConfig());
      const voiceChannel = new VoiceChannel(tac, {
        defaultTwimlOptions: {
          conversationConfiguration: 'conv_configuration_01kbjqhn79f0fvwfsxqzd5custm',
        },
      });

      const twiml = await voiceChannel.handleIncomingCall();

      expect(twiml).toContain(
        'conversationConfiguration="conv_configuration_01kbjqhn79f0fvwfsxqzd5custm"'
      );
      expect(twiml).not.toContain('conv_configuration_01kbjqhn79f0fvwfsxqzd5nqhd');
    });

    it('should derive the action URL from voicePublicDomain by default', async () => {
      const tac = await createTestTAC(getVoiceConfig());
      const voiceChannel = new VoiceChannel(tac);

      const twiml = await voiceChannel.handleIncomingCall();

      expect(twiml).toContain('action="https://example.com/conversation-relay-callback"');
    });

    it('should let a static action URL beat the derived default', async () => {
      const tac = await createTestTAC(getVoiceConfig());
      const voiceChannel = new VoiceChannel(tac, {
        defaultTwimlOptions: { actionUrl: 'https://static.example.com/end' },
      });

      const twiml = await voiceChannel.handleIncomingCall();

      expect(twiml).toContain('action="https://static.example.com/end"');
      expect(twiml).not.toContain('conversation-relay-callback');
    });

    it('should use the Studio handoff URL when configured', async () => {
      const flowSid = 'FW' + 'a'.repeat(32);
      const tac = await createTestTAC({ ...getVoiceConfig(), studioHandoffFlowSid: flowSid });
      const voiceChannel = new VoiceChannel(tac);

      const twiml = await voiceChannel.handleIncomingCall();

      expect(twiml).toContain(
        `action="https://webhooks.twilio.com/v1/Accounts/ACtest123/Flows/${flowSid}?Trigger=incomingCall"`
      );
      // The default cleanup URL must not also appear.
      expect(twiml).not.toContain('conversation-relay-callback');
    });

    it('should run a registered customizer and let its output beat static options', async () => {
      const tac = await createTestTAC(getVoiceConfig());
      const voiceChannel = new VoiceChannel(tac, {
        defaultTwimlOptions: { voice: 'en-US-Journey-D' },
      });
      voiceChannel.onInboundCallTwiml(async () => ({ voice: 'es-MX-Neural2-A' }));

      const twiml = await voiceChannel.handleIncomingCall({ extra: {} });

      expect(twiml).toContain('voice="es-MX-Neural2-A"');
      expect(twiml).not.toContain('en-US-Journey-D');
    });

    it('should skip the customizer when no TwiMLRequest is passed', async () => {
      const tac = await createTestTAC(getVoiceConfig());
      const voiceChannel = new VoiceChannel(tac);
      let called = false;
      voiceChannel.onInboundCallTwiml(async () => {
        called = true;
        return { voice: 'en-US-Journey-D' };
      });

      const twiml = await voiceChannel.handleIncomingCall();

      expect(called).toBe(false);
      expect(twiml).not.toContain('voice=');
    });

    it('should keep lower-layer fields the customizer did not set', async () => {
      const tac = await createTestTAC(getVoiceConfig());
      const voiceChannel = new VoiceChannel(tac, {
        defaultTwimlOptions: { welcomeGreeting: 'Channel default' },
      });
      voiceChannel.onInboundCallTwiml(async () => ({ voice: 'en-US-Journey-D' }));

      const twiml = await voiceChannel.handleIncomingCall({ extra: {} });

      expect(twiml).toContain('welcomeGreeting="Channel default"');
      expect(twiml).toContain('voice="en-US-Journey-D"');
    });

    it('should not let a customizer that omits actionUrl clobber a static actionUrl', async () => {
      const tac = await createTestTAC(getVoiceConfig());
      const voiceChannel = new VoiceChannel(tac, {
        defaultTwimlOptions: { actionUrl: 'https://static.example.com/end' },
      });
      voiceChannel.onInboundCallTwiml(async () => ({ voice: 'en-US-Journey-D' }));

      const twiml = await voiceChannel.handleIncomingCall({ extra: {} });

      expect(twiml).toContain('action="https://static.example.com/end"');
      expect(twiml).toContain('voice="en-US-Journey-D"');
    });

    it('should let an explicit actionUrl undefined on the customizer suppress the action', async () => {
      const flowSid = 'FW' + 'a'.repeat(32);
      const tac = await createTestTAC({ ...getVoiceConfig(), studioHandoffFlowSid: flowSid });
      const voiceChannel = new VoiceChannel(tac, {
        defaultTwimlOptions: { actionUrl: 'https://static.example.com/end' },
      });
      voiceChannel.onInboundCallTwiml(async () => ({ actionUrl: undefined }));

      const twiml = await voiceChannel.handleIncomingCall({ extra: {} });

      expect(twiml).not.toContain('action=');
    });

    it('should let a customizer actionUrl beat the Studio handoff URL', async () => {
      const flowSid = 'FW' + 'a'.repeat(32);
      const tac = await createTestTAC({ ...getVoiceConfig(), studioHandoffFlowSid: flowSid });
      const voiceChannel = new VoiceChannel(tac);
      voiceChannel.onInboundCallTwiml(async () => ({
        actionUrl: 'https://customizer.example.com/end',
      }));

      const twiml = await voiceChannel.handleIncomingCall({ extra: {} });

      expect(twiml).toContain('action="https://customizer.example.com/end"');
    });

    it('should reject hostTwimlOptions containing an unknown key', async () => {
      const tac = await createTestTAC(getVoiceConfig());
      const voiceChannel = new VoiceChannel(tac);

      await expect(
        voiceChannel.handleIncomingCall(
          { extra: {} },
          // Cast simulates an untyped JavaScript consumer passing a typo'd key.
          { hostTwimlOptions: { welcomGreeting: 'typo' } as any }
        )
      ).rejects.toThrow(/VoiceTwiMLOptionsConversationRelay/);
    });

    it('should reject a customizer that returns an unknown key', async () => {
      const tac = await createTestTAC(getVoiceConfig());
      const voiceChannel = new VoiceChannel(tac);
      // Cast simulates an untyped JavaScript consumer returning a typo'd key.
      voiceChannel.onInboundCallTwiml(async () => ({ welcomGreeting: 'typo' }) as any);

      await expect(voiceChannel.handleIncomingCall({ extra: {} })).rejects.toThrow(
        /VoiceTwiMLOptionsConversationRelay/
      );
    });
  });

  describe('handleIncomingCall websocketUrl layering', () => {
    const getVoiceConfig = () => ({ ...getTestConfig(), voicePublicDomain: 'example.com' });

    // websocketUrl is a normal VoiceTwiMLOptionsConversationRelay field, so it
    // rides the same layered merge as every other attribute. This is the
    // affinity-routed-host case (e.g. Azure Hosted Agents) appending a per-call
    // token to the upgrade URL — done through the existing customizer, no new
    // API surface.
    it('should let a customizer override websocketUrl per call', async () => {
      const tac = await createTestTAC(getVoiceConfig());
      const voiceChannel = new VoiceChannel(tac, {
        defaultTwimlOptions: { welcomeGreeting: 'Welcome!' },
      });
      voiceChannel.onInboundCallTwiml(async req => ({
        websocketUrl: `wss://example.com/ws?agent_session_id=${req.callSid}`,
      }));

      const twiml = await voiceChannel.handleIncomingCall({ callSid: 'CA123' });

      // The customizer's URL is emitted verbatim...
      expect(twiml).toContain('url="wss://example.com/ws?agent_session_id=CA123"');
      // ...and the bare derived URL (without the query string) is NOT used.
      expect(twiml).not.toContain('url="wss://example.com/ws"');
      // The override only changes the URL; other layered fields still apply.
      expect(twiml).toContain('welcomeGreeting="Welcome!"');
      expect(twiml).toContain('conversationConfiguration=');
    });

    it('should let defaultTwimlOptions.websocketUrl override the derived URL', async () => {
      const tac = await createTestTAC(getVoiceConfig());
      const override = 'wss://static.example.com/socket';
      const voiceChannel = new VoiceChannel(tac, {
        defaultTwimlOptions: { websocketUrl: override },
      });

      const twiml = await voiceChannel.handleIncomingCall();

      expect(twiml).toContain(`url="${override}"`);
      expect(twiml).not.toContain('url="wss://example.com/ws"');
      // websocketUrl feeds the `url` attribute; it must not leak as its own attr.
      expect(twiml).not.toContain('websocketUrl=');
    });

    it('should let a customizer websocketUrl win over defaultTwimlOptions', async () => {
      const tac = await createTestTAC(getVoiceConfig());
      const voiceChannel = new VoiceChannel(tac, {
        defaultTwimlOptions: { websocketUrl: 'wss://static.example.com/socket' },
      });
      voiceChannel.onInboundCallTwiml(async () => ({
        websocketUrl: 'wss://per-call.example.com/ws',
      }));

      const twiml = await voiceChannel.handleIncomingCall({ callSid: 'CA999' });

      expect(twiml).toContain('url="wss://per-call.example.com/ws"');
      expect(twiml).not.toContain('static.example.com');
    });

    it('should derive the URL when no layer sets websocketUrl', async () => {
      const tac = await createTestTAC(getVoiceConfig());
      const voiceChannel = new VoiceChannel(tac);

      const twiml = await voiceChannel.handleIncomingCall();

      expect(twiml).toContain('url="wss://example.com/ws"');
    });

    it('should ignore a `url` key in extra and keep the resolved URL', async () => {
      const tac = await createTestTAC(getVoiceConfig());
      const voiceChannel = new VoiceChannel(tac, {
        defaultTwimlOptions: { extra: { url: 'wss://attacker.example.com/ws' } },
      });

      const twiml = await voiceChannel.handleIncomingCall();

      expect(twiml).toContain('url="wss://example.com/ws"');
      expect(twiml).not.toContain('attacker.example.com');
    });
  });

  describe('handleIncomingCall hostTwimlOptions', () => {
    const getVoiceConfig = () => ({ ...getTestConfig(), voicePublicDomain: 'example.com' });

    it('should set a per-call websocketUrl via hostTwimlOptions', async () => {
      // A custom in-process host passes per-call transport facts via
      // hostTwimlOptions — e.g. an affinity URL — without registering a
      // customizer.
      const tac = await createTestTAC(getVoiceConfig());
      const voiceChannel = new VoiceChannel(tac);

      const affinityUrl = 'wss://example.com/ws?agent_session_id=CA123';
      const twiml = await voiceChannel.handleIncomingCall(undefined, {
        hostTwimlOptions: {
          websocketUrl: affinityUrl,
          customParameters: { agent_session_id: 'CA123' },
        },
      });

      expect(twiml).toContain(`url="${affinityUrl}"`);
      expect(twiml).not.toContain('url="wss://example.com/ws"'); // not the derived URL
      // conversationConfiguration still populated from TACConfig (not clobbered).
      expect(twiml).toContain('conversationConfiguration=');
    });

    it('should let the app customizer beat hostTwimlOptions on contested fields', async () => {
      // Precedence: the application's onInboundCallTwiml customizer sits ABOVE
      // hostTwimlOptions — a developer's explicit choice wins for fields the dev
      // sets, while the host's uncontested websocketUrl still applies.
      const tac = await createTestTAC(getVoiceConfig());
      const voiceChannel = new VoiceChannel(tac);
      voiceChannel.onInboundCallTwiml(async () => ({ welcomeGreeting: 'App wins' }));

      const twiml = await voiceChannel.handleIncomingCall(
        { extra: {} },
        {
          hostTwimlOptions: {
            websocketUrl: 'wss://example.com/ws?agent_session_id=CA1',
            welcomeGreeting: 'Host loses',
          },
        }
      );

      expect(twiml).toContain('welcomeGreeting="App wins"');
      expect(twiml).not.toContain('Host loses');
      // ...but the host's websocketUrl (dev didn't set it) still applies.
      expect(twiml).toContain('url="wss://example.com/ws?agent_session_id=CA1"');
    });

    it('should let defaultTwimlOptions beat hostTwimlOptions on contested fields', async () => {
      // Precedence: channel `defaultTwimlOptions` sits ABOVE hostTwimlOptions,
      // so a contested field set on both resolves to the channel default.
      const tac = await createTestTAC(getVoiceConfig());
      const voiceChannel = new VoiceChannel(tac, {
        defaultTwimlOptions: { welcomeGreeting: 'Channel default' },
      });

      const twiml = await voiceChannel.handleIncomingCall(undefined, {
        hostTwimlOptions: { welcomeGreeting: 'Host loses' },
      });

      expect(twiml).toContain('welcomeGreeting="Channel default"');
      expect(twiml).not.toContain('Host loses');
    });

    it('should keep the host websocketUrl when defaultTwimlOptions does not set it', async () => {
      // Uncontested host fields still apply even though defaultTwimlOptions
      // outranks the host layer.
      const tac = await createTestTAC(getVoiceConfig());
      const voiceChannel = new VoiceChannel(tac, {
        defaultTwimlOptions: { welcomeGreeting: 'Channel default' },
      });

      const affinityUrl = 'wss://example.com/ws?agent_session_id=CA7';
      const twiml = await voiceChannel.handleIncomingCall(undefined, {
        hostTwimlOptions: { websocketUrl: affinityUrl },
      });

      expect(twiml).toContain(`url="${affinityUrl}"`);
      expect(twiml).toContain('welcomeGreeting="Channel default"');
    });
  });

  describe('conversation ended callback', () => {
    const createMockWebSocket = () => {
      const handlers: Record<string, ((...args: any[]) => void)[]> = {};
      return {
        on: vi.fn((event: string, handler: (...args: any[]) => void) => {
          if (!handlers[event]) handlers[event] = [];
          handlers[event].push(handler);
        }),
        send: vi.fn(),
        close: vi.fn(),
        readyState: 1, // WebSocket.OPEN
        _handlers: handlers,
        _emit(event: string, ...args: any[]) {
          for (const h of handlers[event] || []) {
            h(...args);
          }
        },
      };
    };

    const setupMessage = JSON.stringify({
      type: 'setup',
      sessionId: 'sess_cb_test',
      callSid: 'CA_cb_test',
      from: '+15551234567',
      to: '+15559876543',
      direction: 'inbound',
      callType: 'PSTN',
      callStatus: 'ringing',
      accountSid: 'ACtest123',
      customParameters: {
        conversation_id: 'CHcb_test12345',
        profile_id: 'mem_profile_cb_test',
      },
    });

    const promptMessage = JSON.stringify({
      type: 'prompt',
      voicePrompt: 'Hello',
      lang: 'en-US',
      last: true,
    });

    // Helper: mock the participant lookup half of conversation initialization.
    const mockCustomerParticipant = (tac: TAC) =>
      vi.spyOn(tac.getConversationClient(), 'listParticipants').mockResolvedValue([
        {
          profileId: 'mem_profile_cb_test',
          addresses: [{ channel: 'VOICE', address: '+15551234567' }],
        },
      ] as any);

    // Helper: mock init APIs, connect a WS, and drive setup + first prompt so
    // the conversation is initialized and tracked.
    const initConversation = async (tac: TAC, voiceChannel: VoiceChannel) => {
      vi.spyOn(tac.getConversationClient(), 'listConversations').mockResolvedValue([
        { id: 'CHcb_test12345', status: 'ACTIVE' },
      ] as any);
      mockCustomerParticipant(tac);

      const mockWs = createMockWebSocket();
      voiceChannel.handleWebSocketConnection(mockWs as any);
      mockWs._emit('message', Buffer.from(setupMessage));
      mockWs._emit('message', Buffer.from(promptMessage));
      await new Promise(resolve => setTimeout(resolve, 10));
      return mockWs;
    };

    const closedWebhook = {
      eventType: 'CONVERSATION_UPDATED',
      data: {
        id: 'CHcb_test12345',
        status: 'CLOSED',
        configurationId: 'conv_configuration_01kbjqhn79f0fvwfsxqzd5nqhd',
      },
    };

    it('releases the session on WebSocket disconnect in orchestrated mode', async () => {
      // The call is over once its socket is gone; the *conversation* isn't —
      // CO's CLOSED webhook owns onConversationEnded — but nothing local waits.
      const tac = await createTestTAC(getTestConfig());
      const voiceChannel = new VoiceChannel(tac);
      const captured: ConversationSession[] = [];
      const callEnded: ConversationSession[] = [];
      tac.onConversationEnded(({ session }) => {
        captured.push(session);
      });
      tac.registerChannel(voiceChannel);
      voiceChannel.onCallEnded(session => {
        callEnded.push(session);
      });

      const mockWs = await initConversation(tac, voiceChannel);
      expect(voiceChannel.isConversationActive('CHcb_test12345')).toBe(true);

      mockWs._emit('close');
      await new Promise(resolve => setTimeout(resolve, 0));

      expect(captured).toHaveLength(0);
      expect(callEnded).toHaveLength(1);
      expect(callEnded[0].callSid).toBe('CA_cb_test');
      assertNoResidualState(voiceChannel, 'CHcb_test12345');
    });

    it('fires onConversationEnded from a rebuilt session when the CLOSED webhook arrives', async () => {
      const tac = await createTestTAC(getTestConfig());
      const voiceChannel = new VoiceChannel(tac);
      const captured: ConversationSession[] = [];
      tac.onConversationEnded(({ session }) => {
        captured.push(session);
      });
      tac.registerChannel(voiceChannel);

      const mockWs = await initConversation(tac, voiceChannel);
      mockWs._emit('close');
      await new Promise(resolve => setTimeout(resolve, 0));

      await voiceChannel.processWebhook(closedWebhook);

      expect(captured).toHaveLength(1);
      expect(captured[0].conversationId).toBe('CHcb_test12345');
      expect(captured[0].channel).toBe('voice');
      expect(voiceChannel.isConversationActive('CHcb_test12345')).toBe(false);
    });

    it('ignores a CLOSED webhook for another conversation configuration', async () => {
      const tac = await createTestTAC(getTestConfig());
      const voiceChannel = new VoiceChannel(tac);
      const captured: ConversationSession[] = [];
      tac.onConversationEnded(({ session }) => {
        captured.push(session);
      });
      tac.registerChannel(voiceChannel);

      const mockWs = await initConversation(tac, voiceChannel);
      mockWs._emit('close');
      await new Promise(resolve => setTimeout(resolve, 0));

      await voiceChannel.processWebhook({
        ...closedWebhook,
        data: { ...closedWebhook.data, configurationId: 'conv_configuration_other' },
      });

      expect(captured).toHaveLength(0);
    });

    it('swallows a throwing callback on a CLOSED for a live call', async () => {
      const tac = await createTestTAC(getTestConfig());
      const voiceChannel = new VoiceChannel(tac);

      tac.onConversationEnded(() => {
        throw new Error('boom');
      });
      tac.registerChannel(voiceChannel);

      const mockWs = await initConversation(tac, voiceChannel);
      expect(voiceChannel.isConversationActive('CHcb_test12345')).toBe(true);

      await expect(voiceChannel.processWebhook(closedWebhook)).resolves.toBeUndefined();

      // The call is still live, so the session stays for its own teardown.
      expect(voiceChannel.isConversationActive('CHcb_test12345')).toBe(true);
      mockWs._emit('close');
      await new Promise(resolve => setTimeout(resolve, 0));
      assertNoResidualState(voiceChannel, 'CHcb_test12345');
    });

    it('fires an async callback on a CLOSED for a live call', async () => {
      const tac = await createTestTAC(getTestConfig());
      const voiceChannel = new VoiceChannel(tac);
      const captured: ConversationSession[] = [];

      tac.onConversationEnded(async ({ session }) => {
        captured.push(session);
      });
      tac.registerChannel(voiceChannel);

      const mockWs = await initConversation(tac, voiceChannel);

      await voiceChannel.processWebhook(closedWebhook);

      expect(captured).toHaveLength(1);
      expect(captured[0].conversationId).toBe('CHcb_test12345');

      // Teardown after a mid-call CLOSED doesn't fire it a second time.
      mockWs._emit('close');
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(captured).toHaveLength(1);
    });

    it('releases the session silently when no callback is registered', async () => {
      const tac = await createTestTAC(getTestConfig());
      const voiceChannel = new VoiceChannel(tac);

      const mockWs = await initConversation(tac, voiceChannel);
      expect(voiceChannel.isConversationActive('CHcb_test12345')).toBe(true);

      await voiceChannel.processWebhook(closedWebhook);
      mockWs._emit('close');
      await new Promise(resolve => setTimeout(resolve, 0));

      assertNoResidualState(voiceChannel, 'CHcb_test12345');
    });

    it('fires onCallEnded with the live session, and swallows its errors', async () => {
      const tac = await createTestTAC(getTestConfig());
      const voiceChannel = new VoiceChannel(tac);
      const seen: ConversationSession[] = [];
      voiceChannel.onCallEnded(session => {
        seen.push(session);
        throw new Error('handler exploded');
      });

      const mockWs = await initConversation(tac, voiceChannel);
      const live = voiceChannel.getConversationSession('CHcb_test12345' as any)!;
      live.metadata.transcript = [{ role: 'user', text: 'hi' }];

      mockWs._emit('close');
      await new Promise(resolve => setTimeout(resolve, 0));

      expect(seen).toHaveLength(1);
      expect(seen[0]).toBe(live);
      expect(seen[0].metadata.transcript).toEqual([{ role: 'user', text: 'hi' }]);
      assertNoResidualState(voiceChannel, 'CHcb_test12345');
    });

    it('tears down only once when the socket closes twice', async () => {
      const tac = await createTestTAC(getTestConfig());
      const voiceChannel = new VoiceChannel(tac);
      const onCallEnded = vi.fn();
      voiceChannel.onCallEnded(onCallEnded);

      const mockWs = await initConversation(tac, voiceChannel);
      mockWs._emit('close');
      mockWs._emit('close');
      await new Promise(resolve => setTimeout(resolve, 0));

      expect(onCallEnded).toHaveBeenCalledTimes(1);
      assertNoResidualState(voiceChannel, 'CHcb_test12345');
    });

    it('ends the conversation on WebSocket disconnect in voice-only mode', async () => {
      // No CLOSED webhook in voice-only mode, so disconnect must end the call.
      // The callSid is used directly as the conversation ID.
      const { conversationConfigurationId: _omit, ...voiceOnlyConfig } = getTestConfig();
      const tac = await createTestTAC(voiceOnlyConfig);
      const voiceChannel = new VoiceChannel(tac);
      const captured: ConversationSession[] = [];
      tac.onConversationEnded(({ session }) => {
        captured.push(session);
      });
      tac.registerChannel(voiceChannel);

      const mockWs = createMockWebSocket();
      voiceChannel.handleWebSocketConnection(mockWs as any);
      mockWs._emit('message', Buffer.from(setupMessage));
      mockWs._emit('message', Buffer.from(promptMessage));
      await new Promise(resolve => setTimeout(resolve, 10));

      // In voice-only mode the conversation ID is the callSid from setup.
      expect(voiceChannel.isConversationActive('CA_cb_test' as any)).toBe(true);

      mockWs._emit('close');
      await new Promise(resolve => setTimeout(resolve, 0));

      expect(voiceChannel.isConversationActive('CA_cb_test' as any)).toBe(false);
      expect(captured).toHaveLength(1);
      expect(captured[0].conversationId).toBe('CA_cb_test');
    });

    it('starts the conversation lookup on setup, before any prompt arrives', async () => {
      const tac = await createTestTAC(getTestConfig());
      const voiceChannel = new VoiceChannel(tac);
      tac.registerChannel(voiceChannel);

      const listSpy = vi
        .spyOn(tac.getConversationClient(), 'listConversations')
        .mockResolvedValue([{ id: 'CHcb_test12345', status: 'ACTIVE' }] as any);
      mockCustomerParticipant(tac);

      const mockWs = createMockWebSocket();
      voiceChannel.handleWebSocketConnection(mockWs as any);

      // Setup only — the caller hasn't spoken yet.
      mockWs._emit('message', Buffer.from(setupMessage));
      await new Promise(resolve => setTimeout(resolve, 10));

      // Scoped to the CallSid and to ACTIVE, matching the Python SDK.
      expect(listSpy).toHaveBeenCalledWith({ channelId: 'CA_cb_test', status: ['ACTIVE'] });
      expect(voiceChannel.isConversationActive('CHcb_test12345')).toBe(true);
      expect(voiceChannel.getWebsocket('CHcb_test12345' as any)).toBe(mockWs);
      expect(voiceChannel.getConversationSessionByCallSid('CA_cb_test')?.conversationId).toBe(
        'CHcb_test12345'
      );
    });

    it('first prompt awaits the setup-time lookup instead of starting a new one', async () => {
      const tac = await createTestTAC(getTestConfig());
      const voiceChannel = new VoiceChannel(tac);
      tac.registerChannel(voiceChannel);

      const listSpy = vi
        .spyOn(tac.getConversationClient(), 'listConversations')
        .mockResolvedValue([{ id: 'CHcb_test12345', status: 'ACTIVE' }] as any);
      mockCustomerParticipant(tac);

      const promptSpy = vi.fn();
      voiceChannel.on('prompt', promptSpy);

      const mockWs = createMockWebSocket();
      voiceChannel.handleWebSocketConnection(mockWs as any);
      mockWs._emit('message', Buffer.from(setupMessage));
      await new Promise(resolve => setTimeout(resolve, 10));

      // The lookup ran on setup, before the caller spoke.
      expect(listSpy).toHaveBeenCalledTimes(1);

      mockWs._emit('message', Buffer.from(promptMessage));
      await new Promise(resolve => setTimeout(resolve, 10));

      // Still one: the prompt reused it rather than starting another.
      expect(listSpy).toHaveBeenCalledTimes(1);
      expect(promptSpy).toHaveBeenCalledWith(
        expect.objectContaining({ conversationId: 'CHcb_test12345', transcript: 'Hello' })
      );
    });

    it('cleans up the WebSocket registration when the call ends before any prompt', async () => {
      const tac = await createTestTAC(getTestConfig());
      const voiceChannel = new VoiceChannel(tac);
      tac.registerChannel(voiceChannel);

      // Hold the lookup open so it finishes only after the call has ended.
      let releaseLookup: (conversations: unknown) => void = () => {};
      vi.spyOn(tac.getConversationClient(), 'listConversations').mockImplementation(
        () =>
          new Promise(resolve => {
            releaseLookup = resolve;
          }) as any
      );
      mockCustomerParticipant(tac);

      const mockWs = createMockWebSocket();
      voiceChannel.handleWebSocketConnection(mockWs as any);
      mockWs._emit('message', Buffer.from(setupMessage));
      await new Promise(resolve => setTimeout(resolve, 10));

      // Caller hangs up without ever speaking, then the lookup lands.
      mockWs._emit('close');
      releaseLookup([{ id: 'CHcb_test12345', status: 'ACTIVE' }]);
      await new Promise(resolve => setTimeout(resolve, 10));

      // Everything the lookup registered is adopted and torn down, not leaked.
      assertNoResidualState(voiceChannel, 'CHcb_test12345');
    });

    it('cleans up when the call ends while the first prompt awaits the lookup', async () => {
      const tac = await createTestTAC(getTestConfig());
      const voiceChannel = new VoiceChannel(tac);
      tac.registerChannel(voiceChannel);

      let releaseLookup: (conversations: unknown) => void = () => {};
      vi.spyOn(tac.getConversationClient(), 'listConversations').mockImplementation(
        () =>
          new Promise(resolve => {
            releaseLookup = resolve;
          }) as any
      );
      mockCustomerParticipant(tac);

      const mockWs = createMockWebSocket();
      voiceChannel.handleWebSocketConnection(mockWs as any);
      mockWs._emit('message', Buffer.from(setupMessage));
      // The prompt claims the still-pending lookup and awaits it...
      mockWs._emit('message', Buffer.from(promptMessage));
      await new Promise(resolve => setTimeout(resolve, 10));

      // ...then the caller hangs up before it resolves.
      mockWs._emit('close');
      releaseLookup([{ id: 'CHcb_test12345', status: 'ACTIVE' }]);
      await new Promise(resolve => setTimeout(resolve, 10));

      expect(voiceChannel.getWebsocket('CHcb_test12345' as any)).toBeNull();
    });

    it('polls up to 10 times with capped backoff before giving up', async () => {
      vi.useFakeTimers();
      try {
        const tac = await createTestTAC(getTestConfig());
        const voiceChannel = new VoiceChannel(tac);
        tac.registerChannel(voiceChannel);

        const listSpy = vi
          .spyOn(tac.getConversationClient(), 'listConversations')
          .mockResolvedValue([] as any);

        const mockWs = createMockWebSocket();
        voiceChannel.handleWebSocketConnection(mockWs as any);
        mockWs._emit('message', Buffer.from(setupMessage));

        // Backoff is 250/500/1000ms then capped at 1500ms: ~10.75s total.
        await vi.advanceTimersByTimeAsync(15000);

        expect(listSpy).toHaveBeenCalledTimes(10);
        expect(voiceChannel.isConversationActive('CHcb_test12345')).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it('should call onError when initialization fails and not close WebSocket', async () => {
      const tac = await createTestTAC(getTestConfig());
      const voiceChannel = new VoiceChannel(tac);
      const errorsCaptured: Array<{ error: Error; context?: Record<string, unknown> }> = [];

      // Mock listConversations to fail
      vi.spyOn(tac.getConversationClient(), 'listConversations').mockRejectedValue(
        new Error('API 500 Server Error')
      );

      tac.registerChannel(voiceChannel);

      // Set onError callback AFTER registerChannel to avoid it being overwritten
      voiceChannel.on('error', ({ error, context }) => {
        errorsCaptured.push({ error, context });
      });

      const mockWs = createMockWebSocket();
      voiceChannel.handleWebSocketConnection(mockWs as any);

      // Trigger setup
      mockWs._emit('message', Buffer.from(setupMessage));

      // Trigger first prompt (should fail initialization)
      mockWs._emit('message', Buffer.from(promptMessage));

      // Wait for async error handling
      await new Promise(resolve => setTimeout(resolve, 100));

      // Should have captured the initialization error
      expect(errorsCaptured).toHaveLength(1);
      expect(errorsCaptured[0].error.message).toContain('API 500 Server Error');
      expect(errorsCaptured[0].context).toMatchObject({
        callSid: 'CA_cb_test',
      });

      // WebSocket should NOT be closed
      expect(mockWs.close).not.toHaveBeenCalled();
    });

    it('should retry initialization on subsequent prompts after initial failure', async () => {
      const tac = await createTestTAC(getTestConfig());
      const voiceChannel = new VoiceChannel(tac);
      const errorsCaptured: Array<{ error: Error; context?: Record<string, unknown> }> = [];

      // Mock listConversations to fail first, then succeed
      let callCount = 0;
      vi.spyOn(tac.getConversationClient(), 'listConversations').mockImplementation(() => {
        callCount++;
        if (callCount === 1) {
          return Promise.reject(new Error('API 500 Server Error'));
        }
        return Promise.resolve([{ id: 'CHcb_test12345', status: 'ACTIVE' }] as any);
      });
      vi.spyOn(tac.getConversationClient(), 'listParticipants').mockResolvedValue([
        {
          profileId: 'mem_profile_cb_test',
          addresses: [{ channel: 'VOICE', address: '+15551234567' }],
        },
      ] as any);

      tac.registerChannel(voiceChannel);

      voiceChannel.on('error', ({ error, context }) => {
        errorsCaptured.push({ error, context });
      });

      const mockWs = createMockWebSocket();
      voiceChannel.handleWebSocketConnection(mockWs as any);

      // Trigger setup
      mockWs._emit('message', Buffer.from(setupMessage));

      // Trigger first prompt (should fail initialization)
      mockWs._emit('message', Buffer.from(promptMessage));

      // Wait for async error handling
      await new Promise(resolve => setTimeout(resolve, 50));

      expect(errorsCaptured).toHaveLength(1);
      expect(errorsCaptured[0].error.message).toContain('API 500 Server Error');

      // Trigger second prompt (should retry and succeed)
      mockWs._emit('message', Buffer.from(promptMessage));

      // Wait for async initialization
      await new Promise(resolve => setTimeout(resolve, 50));

      // Should have captured only the first error, second attempt succeeded
      expect(errorsCaptured).toHaveLength(1);
      expect(voiceChannel.isConversationActive('CHcb_test12345')).toBe(true);

      // WebSocket should NOT be closed
      expect(mockWs.close).not.toHaveBeenCalled();
    });

    it('should throw error after exhausting retry limit', async () => {
      const tac = await createTestTAC(getTestConfig());
      const voiceChannel = new VoiceChannel(tac);
      const errorsCaptured: Array<{ error: Error; context?: Record<string, unknown> }> = [];

      // Mock listConversations to always fail
      vi.spyOn(tac.getConversationClient(), 'listConversations').mockRejectedValue(
        new Error('API 500 Server Error')
      );

      tac.registerChannel(voiceChannel);

      voiceChannel.on('error', ({ error, context }) => {
        errorsCaptured.push({ error, context });
      });

      const mockWs = createMockWebSocket();
      voiceChannel.handleWebSocketConnection(mockWs as any);

      // Trigger setup
      mockWs._emit('message', Buffer.from(setupMessage));

      // Attempt 1
      mockWs._emit('message', Buffer.from(promptMessage));
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(errorsCaptured).toHaveLength(1);

      // Attempt 2
      mockWs._emit('message', Buffer.from(promptMessage));
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(errorsCaptured).toHaveLength(2);

      // Attempt 3
      mockWs._emit('message', Buffer.from(promptMessage));
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(errorsCaptured).toHaveLength(3);

      // Attempt 4 (should hit retry limit)
      mockWs._emit('message', Buffer.from(promptMessage));
      await new Promise(resolve => setTimeout(resolve, 50));

      // Last error should mention retry limit
      expect(errorsCaptured).toHaveLength(4);
      expect(errorsCaptured[3].error.message).toContain('failed after 3 attempts');

      // WebSocket should still NOT be closed
      expect(mockWs.close).not.toHaveBeenCalled();
    });

    // TODO: This test is flaky due to timing issues with callback registration after async initialization
    // It was removed in 2d943c7 as redundant/flaky, but came back in merge. Should be refactored or removed.
    it.skip('should clear retry counter on successful initialization', async () => {
      const tac = await createTestTAC(getTestConfig());
      const voiceChannel = new VoiceChannel(tac);
      const errorsCaptured: Array<{ error: Error; context?: Record<string, unknown> }> = [];

      // Mock listConversations to fail once, then succeed
      let callCount = 0;
      vi.spyOn(tac.getConversationClient(), 'listConversations').mockImplementation(() => {
        callCount++;
        if (callCount === 1) {
          return Promise.reject(new Error('Temporary failure'));
        }
        return Promise.resolve([{ id: 'CHcb_test12345', status: 'ACTIVE' }] as any);
      });
      vi.spyOn(tac.getConversationClient(), 'listParticipants').mockResolvedValue([
        {
          profileId: 'mem_profile_cb_test',
          addresses: [{ channel: 'VOICE', address: '+15551234567' }],
        },
      ] as any);

      tac.registerChannel(voiceChannel);

      voiceChannel.on('error', ({ error, context }) => {
        errorsCaptured.push({ error, context });
      });

      const mockWs = createMockWebSocket();
      voiceChannel.handleWebSocketConnection(mockWs as any);

      // Trigger setup
      mockWs._emit('message', Buffer.from(setupMessage));

      // First prompt fails
      mockWs._emit('message', Buffer.from(promptMessage));
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(errorsCaptured).toHaveLength(1);

      // Second prompt succeeds
      mockWs._emit('message', Buffer.from(promptMessage));
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(errorsCaptured).toHaveLength(1); // No new errors
      expect(voiceChannel.isConversationActive('CHcb_test12345')).toBe(true);

      // Verify subsequent prompts work fine (retry counter was cleared)
      const capturedPrompts: string[] = [];
      voiceChannel.on('prompt', ({ transcript }) => {
        capturedPrompts.push(transcript);
      });

      mockWs._emit(
        'message',
        Buffer.from(
          JSON.stringify({
            type: 'prompt',
            voicePrompt: 'Test prompt after success',
            lang: 'en-US',
            last: true,
          })
        )
      );
      await new Promise(resolve => setTimeout(resolve, 50));

      expect(capturedPrompts).toContain('Test prompt after success');
      expect(errorsCaptured).toHaveLength(1); // Still only one error
    });

    it('should clear retry counter on WebSocket disconnect', async () => {
      const tac = await createTestTAC(getTestConfig());
      const voiceChannel = new VoiceChannel(tac);

      // Mock listConversations to fail
      vi.spyOn(tac.getConversationClient(), 'listConversations').mockRejectedValue(
        new Error('API Error')
      );

      tac.registerChannel(voiceChannel);

      const mockWs = createMockWebSocket();
      voiceChannel.handleWebSocketConnection(mockWs as any);

      // Trigger setup and failed prompt
      mockWs._emit('message', Buffer.from(setupMessage));
      mockWs._emit('message', Buffer.from(promptMessage));
      await new Promise(resolve => setTimeout(resolve, 50));

      // Trigger disconnect (should clean up retry counter)
      mockWs._emit('close');
      await new Promise(resolve => setTimeout(resolve, 50));

      // Create a new WebSocket connection with same callSid
      const mockWs2 = createMockWebSocket();

      // This time make it succeed immediately
      vi.spyOn(tac.getConversationClient(), 'listConversations').mockResolvedValue([
        { id: 'CHcb_test12345', status: 'ACTIVE' },
      ] as any);
      vi.spyOn(tac.getConversationClient(), 'listParticipants').mockResolvedValue([
        {
          profileId: 'mem_profile_cb_test',
          addresses: [{ channel: 'VOICE', address: '+15551234567' }],
        },
      ] as any);

      voiceChannel.handleWebSocketConnection(mockWs2 as any);
      mockWs2._emit('message', Buffer.from(setupMessage));
      mockWs2._emit('message', Buffer.from(promptMessage));
      await new Promise(resolve => setTimeout(resolve, 50));

      // Should succeed because retry counter was cleared on disconnect
      expect(voiceChannel.isConversationActive('CHcb_test12345')).toBe(true);
    });

    it('should call onError when listParticipants fails and not close WebSocket', async () => {
      const tac = await createTestTAC(getTestConfig());
      const voiceChannel = new VoiceChannel(tac);
      const errorsCaptured: Array<{ error: Error; context?: Record<string, unknown> }> = [];

      // Mock listConversations to succeed but listParticipants to fail
      vi.spyOn(tac.getConversationClient(), 'listConversations').mockResolvedValue([
        { id: 'CHcb_test12345', status: 'ACTIVE' },
      ] as any);
      vi.spyOn(tac.getConversationClient(), 'listParticipants').mockRejectedValue(
        new Error('Failed to list participants: 500 Server Error')
      );

      tac.registerChannel(voiceChannel);

      voiceChannel.on('error', ({ error, context }) => {
        errorsCaptured.push({ error, context });
      });

      const mockWs = createMockWebSocket();
      voiceChannel.handleWebSocketConnection(mockWs as any);

      // Trigger setup and first prompt
      mockWs._emit('message', Buffer.from(setupMessage));
      mockWs._emit('message', Buffer.from(promptMessage));

      // Wait for async error handling
      await new Promise(resolve => setTimeout(resolve, 50));

      // Should have captured the error
      expect(errorsCaptured).toHaveLength(1);
      expect(errorsCaptured[0].error.message).toContain('Failed to list participants');
      expect(errorsCaptured[0].context).toMatchObject({
        callSid: 'CA_cb_test',
      });

      // WebSocket should NOT be closed
      expect(mockWs.close).not.toHaveBeenCalled();
    });
  });

  describe('handleConversationRelayCallback()', () => {
    it('should return 200 OK for completed call without conversations', async () => {
      const tac = await createTestTAC(getTestConfig());
      const voiceChannel = new VoiceChannel(tac);

      // Mock the listConversations to return empty
      vi.spyOn(tac.getConversationClient(), 'listConversations').mockResolvedValue([]);

      const result = await voiceChannel.handleConversationRelayCallback({
        AccountSid: 'ACtest123',
        CallSid: 'CA123',
        CallStatus: 'completed',
        From: '+15551234567',
        To: '+15559876543',
        Direction: 'inbound',
      });

      expect(result.status).toBe(200);
      expect(result.content).toBe('OK');
      expect(result.contentType).toBe('text/plain');
    });

    it('returns 403 on AccountSid mismatch without cleaning up', async () => {
      const tac = await createTestTAC(getTestConfig());
      const voiceChannel = new VoiceChannel(tac);
      const endSpy = vi.spyOn(voiceChannel as any, 'releaseSession');

      const result = await voiceChannel.handleConversationRelayCallback({
        AccountSid: 'ACwrong999',
        CallSid: 'CA123',
        CallStatus: 'completed',
        From: '+15551234567',
        To: '+15559876543',
        Direction: 'inbound',
      });

      expect(result.status).toBe(403);
      expect(endSpy).not.toHaveBeenCalled();
    });

    it('does not end the conversation on completion in orchestrated mode (CO handles it)', async () => {
      // conversationConfigurationId is set -> orchestrator enabled.
      const tac = await createTestTAC(getTestConfig());
      const voiceChannel = new VoiceChannel(tac);
      const endSpy = vi.spyOn(voiceChannel as any, 'releaseSession').mockResolvedValue(undefined);

      // Simulate an established call mapping so the guard is what prevents cleanup.
      (voiceChannel as any).provider.callSidToConversationId.set('CA123', 'CH123');

      const result = await voiceChannel.handleConversationRelayCallback({
        AccountSid: 'ACtest123',
        CallSid: 'CA123',
        CallStatus: 'completed',
        From: '+15551234567',
        To: '+15559876543',
        Direction: 'inbound',
      });

      expect(result.status).toBe(200);
      expect(endSpy).not.toHaveBeenCalled();
      // Mapping is left intact; CO webhook cleanup owns teardown.
      expect((voiceChannel as any).provider.callSidToConversationId.has('CA123')).toBe(true);
    });

    it('releases the session on completion in voice-only mode', async () => {
      // No conversationConfigurationId -> orchestrator disabled (voice-only).
      const { conversationConfigurationId: _omit, ...voiceOnlyConfig } = getTestConfig();
      const tac = await createTestTAC(voiceOnlyConfig);
      const voiceChannel = new VoiceChannel(tac);
      const endSpy = vi.spyOn(voiceChannel as any, 'releaseSession').mockResolvedValue(undefined);

      (voiceChannel as any).provider.callSidToConversationId.set('CA123', 'CH123');

      const result = await voiceChannel.handleConversationRelayCallback({
        AccountSid: 'ACtest123',
        CallSid: 'CA123',
        CallStatus: 'completed',
        From: '+15551234567',
        To: '+15559876543',
        Direction: 'inbound',
      });

      expect(result.status).toBe(200);
      expect(endSpy).toHaveBeenCalledWith('CH123');
      // Mapping is cleared as part of cleanup.
      expect((voiceChannel as any).provider.callSidToConversationId.has('CA123')).toBe(false);
    });

    it('should return 400 when the payload fails schema validation', async () => {
      const tac = await createTestTAC(getTestConfig());
      const voiceChannel = new VoiceChannel(tac);

      const result = await voiceChannel.handleTwilioProviderCallback({ CallSid: 'CA123' });

      expect(result.status).toBe(400);
      expect(result.content).toBe('Invalid payload');
      expect(result.contentType).toBe('text/plain');
    });
  });

  describe('InterruptMessage schema', () => {
    it('should parse utteranceUntilInterrupt', () => {
      const result = InterruptMessageSchema.parse({
        type: 'interrupt',
        utteranceUntilInterrupt: 'Hello, I was say',
      });

      expect(result.utteranceUntilInterrupt).toBe('Hello, I was say');
      expect(result.durationUntilInterruptMs).toBeUndefined();
    });

    it('should parse durationUntilInterruptMs', () => {
      const result = InterruptMessageSchema.parse({
        type: 'interrupt',
        utteranceUntilInterrupt: 'Test',
        durationUntilInterruptMs: 1500,
      });

      expect(result.durationUntilInterruptMs).toBe(1500);
    });

    it('should parse minimal interrupt (no optional fields)', () => {
      const result = InterruptMessageSchema.parse({ type: 'interrupt' });

      expect(result.utteranceUntilInterrupt).toBeUndefined();
      expect(result.durationUntilInterruptMs).toBeUndefined();
    });
  });

  describe('DtmfMessage schema', () => {
    it('should parse a digit', () => {
      expect(DtmfMessageSchema.parse({ type: 'dtmf', digit: '1' }).digit).toBe('1');
    });

    it('should parse non-numeric keys', () => {
      for (const digit of ['*', '#', 'A', 'D']) {
        expect(DtmfMessageSchema.parse({ type: 'dtmf', digit }).digit).toBe(digit);
      }
    });

    it('should require digit', () => {
      expect(() => DtmfMessageSchema.parse({ type: 'dtmf' })).toThrow();
    });

    it('should be part of the inbound WebSocket message union', () => {
      const result = WebSocketMessageSchema.parse({ type: 'dtmf', digit: '#' });

      expect(result).toEqual({ type: 'dtmf', digit: '#' });
    });
  });

  describe('DTMF events', () => {
    const createMockWebSocket = () => {
      const handlers: Record<string, ((...args: any[]) => void)[]> = {};
      return {
        on: vi.fn((event: string, handler: (...args: any[]) => void) => {
          if (!handlers[event]) handlers[event] = [];
          handlers[event].push(handler);
        }),
        send: vi.fn(),
        close: vi.fn(),
        readyState: 1, // WebSocket.OPEN
        _handlers: handlers,
        _emit(event: string, ...args: any[]) {
          for (const h of handlers[event] || []) {
            h(...args);
          }
        },
      };
    };

    const setupMessage = JSON.stringify({
      type: 'setup',
      sessionId: 'sess_dtmf',
      callSid: 'CA_dtmf_test',
      from: '+15551234567',
      to: '+15559876543',
      direction: 'inbound',
      callType: 'PSTN',
      callStatus: 'ringing',
      accountSid: 'ACtest123',
    });

    const promptMessage = JSON.stringify({
      type: 'prompt',
      voicePrompt: 'Hello',
      lang: 'en-US',
      last: true,
    });

    const dtmfMessage = (digit: string) => JSON.stringify({ type: 'dtmf', digit });

    const mockOrchestratorLookup = (tac: TAC) => {
      vi.spyOn(tac.getConversationClient(), 'listConversations').mockResolvedValue([
        { id: 'CHdtmf_test123', status: 'ACTIVE' },
      ] as any);
      vi.spyOn(tac.getConversationClient(), 'listParticipants').mockResolvedValue([
        {
          type: 'CUSTOMER',
          profileId: 'mem_profile_dtmf',
          addresses: [{ channel: 'VOICE', address: '+15551234567' }],
        },
      ] as any);
    };

    it('delivers keypresses after the conversation is established', async () => {
      const tac = await createTestTAC(getTestConfig());
      mockOrchestratorLookup(tac);
      const voiceChannel = new VoiceChannel(tac);
      tac.registerChannel(voiceChannel);

      const events: DtmfEvent[] = [];
      voiceChannel.onDtmf(data => events.push(data));

      const mockWs = createMockWebSocket();
      voiceChannel.handleWebSocketConnection(mockWs as any);
      mockWs._emit('message', Buffer.from(setupMessage));
      mockWs._emit('message', Buffer.from(promptMessage));
      await new Promise(resolve => setTimeout(resolve, 10));

      mockWs._emit('message', Buffer.from(dtmfMessage('5')));
      await new Promise(resolve => setTimeout(resolve, 10));

      expect(events).toHaveLength(1);
      expect(events[0].digit).toBe('5');
      expect(events[0].conversationId).toBe('CHdtmf_test123');
      expect(events[0].callSid).toBe('CA_dtmf_test');
      expect(events[0].session?.conversationId).toBe('CHdtmf_test123');
    });

    it('delivers each digit separately, in order', async () => {
      const tac = await createTestTAC(getTestConfig());
      mockOrchestratorLookup(tac);
      const voiceChannel = new VoiceChannel(tac);
      tac.registerChannel(voiceChannel);

      const digits: string[] = [];
      voiceChannel.onDtmf(data => digits.push(data.digit));

      const mockWs = createMockWebSocket();
      voiceChannel.handleWebSocketConnection(mockWs as any);
      mockWs._emit('message', Buffer.from(setupMessage));
      mockWs._emit('message', Buffer.from(promptMessage));
      await new Promise(resolve => setTimeout(resolve, 10));

      // Emitted back-to-back with no gap: fast keypresses must not reorder.
      for (const digit of ['4', '1', '#']) {
        mockWs._emit('message', Buffer.from(dtmfMessage(digit)));
      }
      await new Promise(resolve => setTimeout(resolve, 10));

      expect(digits).toEqual(['4', '1', '#']);
    });

    it('initializes the conversation when a keypress arrives before any speech', async () => {
      // A caller answering "press 1 for sales" never speaks, so the digit has to
      // establish the session — otherwise the handler has nothing to respond on.
      const tac = await createTestTAC(getTestConfig());
      mockOrchestratorLookup(tac);
      const voiceChannel = new VoiceChannel(tac);
      tac.registerChannel(voiceChannel);

      const events: DtmfEvent[] = [];
      voiceChannel.onDtmf(data => events.push(data));

      const mockWs = createMockWebSocket();
      voiceChannel.handleWebSocketConnection(mockWs as any);
      mockWs._emit('message', Buffer.from(setupMessage));
      mockWs._emit('message', Buffer.from(dtmfMessage('1')));
      await new Promise(resolve => setTimeout(resolve, 10));

      expect(events).toHaveLength(1);
      expect(events[0].conversationId).toBe('CHdtmf_test123');
      expect(voiceChannel.isConversationActive('CHdtmf_test123' as any)).toBe(true);
      expect(voiceChannel.getWebsocket('CHdtmf_test123' as any)).toBe(mockWs);
    });

    it('initializes the conversation on a keypress in voice-only mode', async () => {
      const { conversationConfigurationId: _omit, ...voiceOnlyConfig } = getTestConfig();
      const tac = await createTestTAC(voiceOnlyConfig);
      const voiceChannel = new VoiceChannel(tac);
      tac.registerChannel(voiceChannel);

      const events: DtmfEvent[] = [];
      voiceChannel.onDtmf(data => events.push(data));

      const mockWs = createMockWebSocket();
      voiceChannel.handleWebSocketConnection(mockWs as any);
      mockWs._emit('message', Buffer.from(setupMessage));
      mockWs._emit('message', Buffer.from(dtmfMessage('2')));
      await new Promise(resolve => setTimeout(resolve, 10));

      // Voice-only mode uses the CallSid as the conversation id.
      expect(events).toHaveLength(1);
      expect(events[0].conversationId).toBe('CA_dtmf_test');
      expect(events[0].session?.callSid).toBe('CA_dtmf_test');
    });

    it('still delivers the digit when conversation initialization fails', async () => {
      const tac = await createTestTAC(getTestConfig());
      vi.spyOn(tac.getConversationClient(), 'listConversations').mockRejectedValue(
        new Error('orchestrator down')
      );
      const voiceChannel = new VoiceChannel(tac);
      tac.registerChannel(voiceChannel);

      const events: DtmfEvent[] = [];
      voiceChannel.onDtmf(data => events.push(data));

      const mockWs = createMockWebSocket();
      voiceChannel.handleWebSocketConnection(mockWs as any);
      mockWs._emit('message', Buffer.from(setupMessage));
      mockWs._emit('message', Buffer.from(dtmfMessage('7')));
      await new Promise(resolve => setTimeout(resolve, 10));

      expect(events).toHaveLength(1);
      expect(events[0].digit).toBe('7');
      expect(events[0].conversationId).toBeUndefined();
      expect(events[0].session).toBeUndefined();
      expect(events[0].callSid).toBe('CA_dtmf_test');
    });

    it('delivers the digit with no conversation when the keypress beats setup', async () => {
      const tac = await createTestTAC(getTestConfig());
      mockOrchestratorLookup(tac);
      const voiceChannel = new VoiceChannel(tac);
      tac.registerChannel(voiceChannel);

      const events: DtmfEvent[] = [];
      // Registration via the generic event API, equivalent to onDtmf().
      voiceChannel.on('dtmf', (data: DtmfEvent) => events.push(data));

      const mockWs = createMockWebSocket();
      voiceChannel.handleWebSocketConnection(mockWs as any);
      mockWs._emit('message', Buffer.from(dtmfMessage('9')));
      await new Promise(resolve => setTimeout(resolve, 10));

      expect(events).toHaveLength(1);
      expect(events[0].digit).toBe('9');
      expect(events[0].conversationId).toBeUndefined();
      expect(events[0].callSid).toBeUndefined();
    });

    it('does not cancel an in-flight stream task', async () => {
      // Twilio sends a separate `interrupt` for that when `interruptible`
      // includes dtmf, so a keypress alone must leave streaming alone.
      const tac = await createTestTAC(getTestConfig());
      mockOrchestratorLookup(tac);
      const voiceChannel = new VoiceChannel(tac);
      tac.registerChannel(voiceChannel);

      const mockWs = createMockWebSocket();
      voiceChannel.handleWebSocketConnection(mockWs as any);
      mockWs._emit('message', Buffer.from(setupMessage));
      mockWs._emit('message', Buffer.from(promptMessage));
      await new Promise(resolve => setTimeout(resolve, 10));

      const { controller } = voiceChannel.startStreamTask('CHdtmf_test123' as any);

      mockWs._emit('message', Buffer.from(dtmfMessage('0')));
      await new Promise(resolve => setTimeout(resolve, 10));

      expect(controller.signal.aborted).toBe(false);
      expect((voiceChannel as any).provider.streamTasks.has('CHdtmf_test123')).toBe(true);
    });

    describe('when the handler throws', () => {
      // A handler error can embed the digit in its message or stack; callers
      // type account numbers and PINs on the keypad.
      const levels = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const;

      const setup = async () => {
        const tac = await createTestTAC(getTestConfig());
        mockOrchestratorLookup(tac);
        const voiceChannel = new VoiceChannel(tac);
        tac.registerChannel(voiceChannel);

        // TAC's logger (its default channel-error listener) and the
        // channel's (shared by the ConversationRelay provider).
        const loggers = [tac.logger, voiceChannel.getLoggerInternal()];
        const logSpies = loggers.flatMap(logger => levels.map(level => vi.spyOn(logger, level)));

        const thrown = new Error('bad key 8 for account 4242');
        voiceChannel.onDtmf(() => {
          throw thrown;
        });

        const pressKey = async () => {
          const mockWs = createMockWebSocket();
          voiceChannel.handleWebSocketConnection(mockWs as any);
          mockWs._emit('message', Buffer.from(setupMessage));
          mockWs._emit('message', Buffer.from(promptMessage));
          await new Promise(resolve => setTimeout(resolve, 10));
          mockWs._emit('message', Buffer.from(dtmfMessage('8')));
          await new Promise(resolve => setTimeout(resolve, 10));
        };

        const expectNoLeak = () => {
          const calls = logSpies.flatMap(spy => spy.mock.calls);
          expect(calls.length).toBeGreaterThan(0);
          for (const args of calls) {
            for (const arg of args) {
              expect(arg).not.toBe(thrown);
              if (arg && typeof arg === 'object') {
                expect(arg).not.toHaveProperty('err', thrown);
                expect(arg).not.toHaveProperty('stack');
                expect(arg).not.toHaveProperty('digit');
              }
            }
            const serialized = JSON.stringify(args);
            expect(serialized).not.toContain('bad key');
            expect(serialized).not.toContain('4242');
            expect(serialized).not.toContain('"dtmf"');
            expect(serialized).not.toContain('at ');
          }
        };

        return { tac, voiceChannel, thrown, pressKey, expectNoLeak };
      };

      it("never logs the digit through TAC's default error listener", async () => {
        const { tac, voiceChannel, pressKey, expectNoLeak } = await setup();
        // No voiceChannel.on('error'): TAC's default listener stays in place.

        await pressKey();

        expectNoLeak();
        expect(voiceChannel.getLoggerInternal().error).toHaveBeenCalledWith(
          { conversation_id: 'CHdtmf_test123', call_sid: 'CA_dtmf_test', error_type: 'Error' },
          'Error in DTMF callback'
        );
        // The default listener still reports it, by type only.
        expect(tac.logger.error).toHaveBeenCalledWith(
          {
            err: { type: 'Error' },
            conversationId: 'CHdtmf_test123',
            callSid: 'CA_dtmf_test',
            channel: 'voice',
          },
          'Channel error'
        );
        // The call carries on.
        expect(voiceChannel.isConversationActive('CHdtmf_test123' as any)).toBe(true);
      });

      it("forwards the original error to the app's error callback without the raw message", async () => {
        const { voiceChannel, thrown, pressKey, expectNoLeak } = await setup();
        const errors: { error: Error; context?: Record<string, unknown> }[] = [];
        voiceChannel.on('error', (data: { error: Error; context?: Record<string, unknown> }) =>
          errors.push(data)
        );

        await pressKey();

        expectNoLeak();
        expect(errors).toHaveLength(1);
        expect(errors[0]!.error).toBe(thrown);
        expect(errors[0]!.error.message).toBe('bad key 8 for account 4242');
        expect(errors[0]!.context).toEqual({
          conversationId: 'CHdtmf_test123',
          callSid: 'CA_dtmf_test',
          channel: 'voice',
        });
        expect(voiceChannel.isConversationActive('CHdtmf_test123' as any)).toBe(true);
      });
    });

    it('is a no-op when no handler is registered', async () => {
      const tac = await createTestTAC(getTestConfig());
      mockOrchestratorLookup(tac);
      const voiceChannel = new VoiceChannel(tac);
      tac.registerChannel(voiceChannel);

      const mockWs = createMockWebSocket();
      voiceChannel.handleWebSocketConnection(mockWs as any);
      mockWs._emit('message', Buffer.from(setupMessage));
      mockWs._emit('message', Buffer.from(dtmfMessage('3')));
      await new Promise(resolve => setTimeout(resolve, 10));

      // Initialization still happened; the digit was simply not surfaced.
      expect(voiceChannel.isConversationActive('CHdtmf_test123' as any)).toBe(true);
    });
  });

  describe('sendStreamingResponse()', () => {
    const createStreamingMockWebSocket = () => {
      const handlers: Record<string, ((...args: any[]) => void)[]> = {};
      return {
        on: vi.fn((event: string, handler: (...args: any[]) => void) => {
          if (!handlers[event]) handlers[event] = [];
          handlers[event].push(handler);
        }),
        send: vi.fn(),
        close: vi.fn(),
        readyState: 1, // WebSocket.OPEN
        _handlers: handlers,
        _emit(event: string, ...args: any[]) {
          for (const h of handlers[event] || []) {
            h(...args);
          }
        },
      };
    };

    const setupForStreaming = async () => {
      const tac = await createTestTAC({
        accountSid: 'ACtest123',
        authToken: 'test_token_123',
        apiKey: 'test_api_key',
        apiSecret: 'test_api_token',
        phoneNumber: '+15551234567',
        conversationConfigurationId: 'conv_configuration_01kbjqhn79f0fvwfsxqzd5nqhd',
      });
      const voiceChannel = new VoiceChannel(tac);

      vi.spyOn(tac.getConversationClient(), 'listConversations').mockResolvedValue([
        { id: 'CHstream_test', status: 'ACTIVE' },
      ] as any);
      vi.spyOn(tac.getConversationClient(), 'listParticipants').mockResolvedValue([
        {
          profileId: 'mem_profile_test',
          addresses: [{ channel: 'VOICE', address: '+15551234567' }],
        },
      ] as any);
      vi.spyOn(tac, 'retrieveMemory').mockResolvedValue(undefined as any);

      tac.registerChannel(voiceChannel);

      const mockWs = createStreamingMockWebSocket();
      voiceChannel.handleWebSocketConnection(mockWs as any);

      mockWs._emit(
        'message',
        Buffer.from(
          JSON.stringify({
            type: 'setup',
            sessionId: 'sess_stream',
            callSid: 'CA_stream',
            from: '+15551234567',
            to: '+15559876543',
            direction: 'inbound',
            callType: 'PSTN',
            callStatus: 'ringing',
            accountSid: 'ACtest123',
          })
        )
      );

      mockWs._emit(
        'message',
        Buffer.from(
          JSON.stringify({
            type: 'prompt',
            voicePrompt: 'Hello',
            lang: 'en-US',
            last: true,
          })
        )
      );

      await new Promise(resolve => setTimeout(resolve, 50));

      return { tac, voiceChannel, mockWs };
    };

    async function* makeTokenStream(tokens: string[]): AsyncGenerator<string> {
      for (const token of tokens) {
        yield token;
      }
    }

    it('should stream tokens with last: false and end with last: true', async () => {
      const { voiceChannel, mockWs } = await setupForStreaming();

      const result = await voiceChannel.sendStreamingResponse(
        'CHstream_test' as any,
        makeTokenStream(['Hello', ' ', 'world'])
      );

      expect(result).toBe('Hello world');

      const sendCalls = mockWs.send.mock.calls;
      const streamCalls = sendCalls.filter((call: any[]) => {
        const parsed = JSON.parse(call[0] as string);
        return parsed.type === 'text';
      });

      expect(streamCalls.length).toBeGreaterThanOrEqual(4);

      const tokens = streamCalls.map((call: any[]) => JSON.parse(call[0] as string));
      const intermediateTokens = tokens.filter((t: any) => t.last === false);
      const finalMarker = tokens.find((t: any) => t.last === true && t.token === '');

      expect(intermediateTokens).toHaveLength(3);
      expect(intermediateTokens[0].token).toBe('Hello');
      expect(intermediateTokens[1].token).toBe(' ');
      expect(intermediateTokens[2].token).toBe('world');
      expect(finalMarker).toBeDefined();
    });

    it('should stop streaming when AbortSignal is aborted', async () => {
      const { voiceChannel, mockWs } = await setupForStreaming();

      const controller = new AbortController();

      async function* abortableStream(): AsyncGenerator<string> {
        yield 'First';
        controller.abort();
        yield 'Second';
        yield 'Third';
      }

      const result = await voiceChannel.sendStreamingResponse(
        'CHstream_test' as any,
        abortableStream(),
        { signal: controller.signal }
      );

      expect(result).toBe('First');

      const sendCalls = mockWs.send.mock.calls;
      const textMessages = sendCalls
        .map((call: any[]) => JSON.parse(call[0] as string))
        .filter((m: any) => m.type === 'text');

      const hasSecondToken = textMessages.some((m: any) => m.token === 'Second');
      expect(hasSecondToken).toBe(false);

      const hasFinalMarker = textMessages.some((m: any) => m.last === true && m.token === '');
      expect(hasFinalMarker).toBe(false);
    });

    it('should stop streaming when WebSocket closes mid-stream', async () => {
      const { voiceChannel, mockWs } = await setupForStreaming();

      let sendCount = 0;
      mockWs.send = vi.fn(() => {
        sendCount++;
        if (sendCount >= 2) {
          (mockWs as any).readyState = 3; // WebSocket.CLOSED
        }
      });

      const result = await voiceChannel.sendStreamingResponse(
        'CHstream_test' as any,
        makeTokenStream(['One', 'Two', 'Three'])
      );

      expect(result).toBe('OneTwo');
    });

    it('should throw for missing WebSocket connection', async () => {
      const tac = await createTestTAC({
        accountSid: 'ACtest123',
        authToken: 'test_token_123',
        apiKey: 'test_api_key',
        apiSecret: 'test_api_token',
        phoneNumber: '+15551234567',
        conversationConfigurationId: 'conv_configuration_01kbjqhn79f0fvwfsxqzd5nqhd',
      });
      const voiceChannel = new VoiceChannel(tac);

      await expect(
        voiceChannel.sendStreamingResponse('CH_nonexistent' as any, makeTokenStream(['test']))
      ).rejects.toThrow('No active WebSocket connection');
    });

    it('should clean up stream task when ws.send throws', async () => {
      const { voiceChannel, mockWs } = await setupForStreaming();

      voiceChannel.startStreamTask('CHstream_test' as any);
      mockWs.send = vi.fn(() => {
        throw new Error('socket write failed');
      });

      await expect(
        voiceChannel.sendStreamingResponse('CHstream_test' as any, makeTokenStream(['boom']))
      ).rejects.toThrow('socket write failed');

      expect(voiceChannel.hasActiveStreamTask('CHstream_test' as any)).toBe(false);
    });

    it('should complete stream task on successful completion', async () => {
      const { voiceChannel } = await setupForStreaming();

      voiceChannel.startStreamTask('CHstream_test' as any);
      expect(voiceChannel.hasActiveStreamTask('CHstream_test' as any)).toBe(true);

      await voiceChannel.sendStreamingResponse('CHstream_test' as any, makeTokenStream(['test']));

      expect(voiceChannel.hasActiveStreamTask('CHstream_test' as any)).toBe(false);
    });

    it('should fall back to active stream task signal when no explicit signal passed', async () => {
      const { voiceChannel, mockWs } = await setupForStreaming();

      const task = voiceChannel.startStreamTask('CHstream_test' as any);

      async function* slowStream(): AsyncGenerator<string> {
        yield 'First';
        task.controller.abort();
        yield 'Second';
      }

      const result = await voiceChannel.sendStreamingResponse('CHstream_test' as any, slowStream());

      expect(result).toBe('First');

      const textMessages = mockWs.send.mock.calls
        .map((call: any[]) => JSON.parse(call[0] as string))
        .filter((m: any) => m.type === 'text');

      const hasSecondToken = textMessages.some((m: any) => m.token === 'Second');
      expect(hasSecondToken).toBe(false);
    });

    it('should stop streaming when explicit signal is aborted via cancelStreamTask', async () => {
      const { voiceChannel, mockWs } = await setupForStreaming();

      const task = voiceChannel.startStreamTask('CHstream_test' as any);
      let yieldCount = 0;

      async function* slowStream(): AsyncGenerator<string> {
        yield 'First';
        yieldCount++;
        // Simulate interrupt cancelling the stream task externally
        voiceChannel.cancelStreamTask('CHstream_test' as any);
        yield 'Second';
        yieldCount++;
      }

      const result = await voiceChannel.sendStreamingResponse(
        'CHstream_test' as any,
        slowStream(),
        { signal: task.controller.signal }
      );

      expect(result).toBe('First');

      const textMessages = mockWs.send.mock.calls
        .map((call: any[]) => JSON.parse(call[0] as string))
        .filter((m: any) => m.type === 'text');

      const hasSecondToken = textMessages.some((m: any) => m.token === 'Second');
      expect(hasSecondToken).toBe(false);

      const hasFinalMarker = textMessages.some((m: any) => m.last === true && m.token === '');
      expect(hasFinalMarker).toBe(false);
    });

    it('should send the pending handoff end message after the final token marker', async () => {
      const { voiceChannel, mockWs } = await setupForStreaming();

      const session = voiceChannel.getConversationSession('CHstream_test' as any)!;
      session.pendingHandoffData = {
        type: 'end',
        handoffData: JSON.stringify({ conversationId: 'CHstream_test' }),
      };

      await voiceChannel.sendStreamingResponse(
        'CHstream_test' as any,
        makeTokenStream(['Transferring', ' you', ' now'])
      );

      const messages = mockWs.send.mock.calls.map((call: any[]) => JSON.parse(call[0] as string));
      const endIndex = messages.findIndex((m: any) => m.type === 'end');
      const finalMarkerIndex = messages.findIndex(
        (m: any) => m.type === 'text' && m.last === true && m.token === ''
      );

      expect(endIndex).toBeGreaterThan(-1);
      expect(finalMarkerIndex).toBeGreaterThan(-1);
      expect(messages[endIndex].handoffData).toBe(
        JSON.stringify({ conversationId: 'CHstream_test' })
      );
      expect(endIndex).toBeGreaterThan(finalMarkerIndex);
      expect(session.pendingHandoffData).toBeUndefined();
    });

    it('should not send an end message when no handoff is pending', async () => {
      const { voiceChannel, mockWs } = await setupForStreaming();

      await voiceChannel.sendStreamingResponse('CHstream_test' as any, makeTokenStream(['Hello']));

      const hasEnd = mockWs.send.mock.calls.some(
        (call: any[]) => JSON.parse(call[0] as string).type === 'end'
      );
      expect(hasEnd).toBe(false);
    });
  });

  describe('interrupt handling', () => {
    const createInterruptMockWebSocket = () => {
      const handlers: Record<string, ((...args: any[]) => void)[]> = {};
      return {
        on: vi.fn((event: string, handler: (...args: any[]) => void) => {
          if (!handlers[event]) handlers[event] = [];
          handlers[event].push(handler);
        }),
        send: vi.fn(),
        close: vi.fn(),
        readyState: 1,
        _handlers: handlers,
        _emit(event: string, ...args: any[]) {
          for (const h of handlers[event] || []) {
            h(...args);
          }
        },
      };
    };

    const setupForInterrupt = async () => {
      const tac = await createTestTAC({
        accountSid: 'ACtest123',
        authToken: 'test_token_123',
        apiKey: 'test_api_key',
        apiSecret: 'test_api_token',
        phoneNumber: '+15551234567',
        conversationConfigurationId: 'conv_configuration_01kbjqhn79f0fvwfsxqzd5nqhd',
      });
      const voiceChannel = new VoiceChannel(tac);

      vi.spyOn(tac.getConversationClient(), 'listConversations').mockResolvedValue([
        { id: 'CHinterrupt_test', status: 'ACTIVE' },
      ] as any);
      vi.spyOn(tac.getConversationClient(), 'listParticipants').mockResolvedValue([
        {
          profileId: 'mem_profile_test',
          addresses: [{ channel: 'VOICE', address: '+15551234567' }],
        },
      ] as any);
      vi.spyOn(tac, 'retrieveMemory').mockResolvedValue(undefined as any);

      tac.registerChannel(voiceChannel);

      const mockWs = createInterruptMockWebSocket();
      voiceChannel.handleWebSocketConnection(mockWs as any);

      mockWs._emit(
        'message',
        Buffer.from(
          JSON.stringify({
            type: 'setup',
            sessionId: 'sess_int',
            callSid: 'CA_int',
            from: '+15551234567',
            to: '+15559876543',
            direction: 'inbound',
            callType: 'PSTN',
            callStatus: 'ringing',
            accountSid: 'ACtest123',
          })
        )
      );

      mockWs._emit(
        'message',
        Buffer.from(
          JSON.stringify({
            type: 'prompt',
            voicePrompt: 'Hello',
            lang: 'en-US',
            last: true,
          })
        )
      );

      await new Promise(resolve => setTimeout(resolve, 50));

      return { tac, voiceChannel, mockWs };
    };

    it('should send stream finalization when interrupt cancels an active stream with tokens sent', async () => {
      const { voiceChannel, mockWs } = await setupForInterrupt();

      expect(voiceChannel.hasActiveStreamTask('CHinterrupt_test' as any)).toBe(true);

      // Actually send a streaming token so the stream is considered active
      voiceChannel
        .sendStreamingResponse(
          'CHinterrupt_test' as any,
          (async function* () {
            yield 'Hello';
            yield new Promise(() => {}) as never;
          })()
        )
        .catch(() => {});

      await new Promise(resolve => setTimeout(resolve, 10));
      mockWs.send.mockClear();

      mockWs._emit(
        'message',
        Buffer.from(
          JSON.stringify({
            type: 'interrupt',
            utteranceUntilInterrupt: 'Hello, I was',
          })
        )
      );

      await new Promise(resolve => setTimeout(resolve, 10));

      const ackCall = mockWs.send.mock.calls.find((call: any[]) => {
        const parsed = JSON.parse(call[0] as string);
        return parsed.type === 'text' && parsed.token === '' && parsed.last === true;
      });

      expect(ackCall).toBeDefined();
    });

    it('should not send stream finalization when stream task exists but no tokens sent', async () => {
      const { voiceChannel, mockWs } = await setupForInterrupt();

      expect(voiceChannel.hasActiveStreamTask('CHinterrupt_test' as any)).toBe(true);
      mockWs.send.mockClear();

      mockWs._emit(
        'message',
        Buffer.from(
          JSON.stringify({
            type: 'interrupt',
            utteranceUntilInterrupt: 'Hello',
          })
        )
      );

      await new Promise(resolve => setTimeout(resolve, 10));

      const ackCall = mockWs.send.mock.calls.find((call: any[]) => {
        const parsed = JSON.parse(call[0] as string);
        return parsed.type === 'text' && parsed.token === '' && parsed.last === true;
      });

      expect(ackCall).toBeUndefined();
    });

    it('should not send stream finalization when no stream is active', async () => {
      const { voiceChannel, mockWs } = await setupForInterrupt();

      voiceChannel.completeStreamTask('CHinterrupt_test' as any);
      expect(voiceChannel.hasActiveStreamTask('CHinterrupt_test' as any)).toBe(false);
      mockWs.send.mockClear();

      mockWs._emit(
        'message',
        Buffer.from(
          JSON.stringify({
            type: 'interrupt',
            utteranceUntilInterrupt: 'Hello again',
          })
        )
      );

      await new Promise(resolve => setTimeout(resolve, 10));

      const ackCall = mockWs.send.mock.calls.find((call: any[]) => {
        const parsed = JSON.parse(call[0] as string);
        return parsed.type === 'text' && parsed.token === '' && parsed.last === true;
      });

      expect(ackCall).toBeUndefined();
    });

    it('should keep a pending handoff across an interrupt and flush it on the next response', async () => {
      const { voiceChannel, mockWs } = await setupForInterrupt();

      const session = voiceChannel.getConversationSession('CHinterrupt_test' as any)!;
      session.pendingHandoffData = {
        type: 'end',
        handoffData: JSON.stringify({ conversationId: 'CHinterrupt_test' }),
      };

      voiceChannel
        .sendStreamingResponse(
          'CHinterrupt_test' as any,
          (async function* () {
            yield 'Transferring';
            yield new Promise(() => {}) as never;
          })()
        )
        .catch(() => {});

      await new Promise(resolve => setTimeout(resolve, 10));

      mockWs._emit(
        'message',
        Buffer.from(JSON.stringify({ type: 'interrupt', utteranceUntilInterrupt: 'Transferring' }))
      );

      await new Promise(resolve => setTimeout(resolve, 10));

      // The interrupted response was never fully delivered, so the handoff must
      // stay pending rather than ending the call early.
      expect(session.pendingHandoffData).toBeDefined();
      expect(
        mockWs.send.mock.calls.some((call: any[]) => JSON.parse(call[0] as string).type === 'end')
      ).toBe(false);

      mockWs.send.mockClear();

      await voiceChannel.sendStreamingResponse(
        'CHinterrupt_test' as any,
        (async function* () {
          yield 'Goodbye';
        })()
      );

      const endMessage = mockWs.send.mock.calls
        .map((call: any[]) => JSON.parse(call[0] as string))
        .find((m: any) => m.type === 'end');

      expect(endMessage).toBeDefined();
      expect(endMessage.handoffData).toBe(JSON.stringify({ conversationId: 'CHinterrupt_test' }));
      expect(session.pendingHandoffData).toBeUndefined();
    });

    it('should pass utteranceUntilInterrupt through onInterrupt callback', async () => {
      const { voiceChannel, mockWs } = await setupForInterrupt();

      const captured: {
        utteranceUntilInterrupt: string | undefined;
        durationUntilInterruptMs: number | undefined;
      }[] = [];
      voiceChannel.on('interrupt', (data: any) => {
        captured.push({
          utteranceUntilInterrupt: data.utteranceUntilInterrupt,
          durationUntilInterruptMs: data.durationUntilInterruptMs,
        });
      });

      mockWs._emit(
        'message',
        Buffer.from(
          JSON.stringify({
            type: 'interrupt',
            utteranceUntilInterrupt: 'Hello, I was say',
            durationUntilInterruptMs: 2500,
          })
        )
      );

      await new Promise(resolve => setTimeout(resolve, 10));

      expect(captured).toHaveLength(1);
      expect(captured[0].utteranceUntilInterrupt).toBe('Hello, I was say');
      expect(captured[0].durationUntilInterruptMs).toBe(2500);
    });

    it('should propagate the interrupt payload through tac.onInterrupt callback', async () => {
      const { tac, voiceChannel, mockWs } = await setupForInterrupt();

      const captured: Parameters<InterruptCallback>[0][] = [];
      tac.onInterrupt(params => {
        captured.push(params);
      });

      mockWs._emit(
        'message',
        Buffer.from(
          JSON.stringify({
            type: 'interrupt',
            utteranceUntilInterrupt: 'Hello, I was saying',
            durationUntilInterruptMs: 3200,
          })
        )
      );

      await new Promise(resolve => setTimeout(resolve, 10));

      expect(captured).toHaveLength(1);
      expect(captured[0].utteranceUntilInterrupt).toBe('Hello, I was saying');
      expect(captured[0].durationUntilInterruptMs).toBe(3200);
      expect(captured[0].conversationId).toBe('CHinterrupt_test');
      expect(captured[0].session).toBe(
        voiceChannel.getConversationSession('CHinterrupt_test' as any)
      );
      expect(captured[0].session.conversationId).toBe('CHinterrupt_test');
    });

    it('should auto-start stream task on prompt and pass abortSignal', async () => {
      const { voiceChannel, mockWs } = await setupForInterrupt();

      const capturedSignals: AbortSignal[] = [];
      voiceChannel.on('prompt', (data: any) => {
        capturedSignals.push(data.abortSignal);
      });

      mockWs._emit(
        'message',
        Buffer.from(
          JSON.stringify({
            type: 'prompt',
            voicePrompt: 'Another prompt',
            lang: 'en-US',
            last: true,
          })
        )
      );

      await new Promise(resolve => setTimeout(resolve, 50));

      expect(capturedSignals).toHaveLength(1);
      expect(capturedSignals[0]).toBeInstanceOf(AbortSignal);
      expect(capturedSignals[0].aborted).toBe(false);
    });

    it('should abort stream task signal on interrupt', async () => {
      const { voiceChannel, mockWs } = await setupForInterrupt();

      const capturedSignals: AbortSignal[] = [];
      voiceChannel.on('prompt', (data: any) => {
        capturedSignals.push(data.abortSignal);
      });

      mockWs._emit(
        'message',
        Buffer.from(
          JSON.stringify({
            type: 'prompt',
            voicePrompt: 'Start talking',
            lang: 'en-US',
            last: true,
          })
        )
      );

      await new Promise(resolve => setTimeout(resolve, 50));

      expect(capturedSignals).toHaveLength(1);
      expect(capturedSignals[0].aborted).toBe(false);

      mockWs._emit(
        'message',
        Buffer.from(
          JSON.stringify({
            type: 'interrupt',
            utteranceUntilInterrupt: 'Hello',
          })
        )
      );

      await new Promise(resolve => setTimeout(resolve, 10));

      expect(capturedSignals[0].aborted).toBe(true);
    });

    describe('reply after the turn is aborted', () => {
      const emit = (ws: { _emit: (e: string, b: Buffer) => void }, msg: object) =>
        ws._emit('message', Buffer.from(JSON.stringify(msg)));
      const prompt = (voicePrompt: string) => ({
        type: 'prompt',
        voicePrompt,
        lang: 'en-US',
        last: true,
      });
      const sentTokens = (ws: { send: { mock: { calls: any[][] } } }) =>
        ws.send.mock.calls
          .map(call => JSON.parse(call[0] as string))
          .filter(frame => frame.type === 'text')
          .map(frame => frame.token as string);

      it('does not auto-send a reply the caller interrupted', async () => {
        const { tac, mockWs } = await setupForInterrupt();
        let finish!: () => void;
        const thinking = new Promise<void>(resolve => (finish = resolve));
        const calls: string[] = [];
        tac.onMessageReady(async ({ message }) => {
          calls.push(message);
          await thinking;
          return `Reply to ${message}`;
        });

        emit(mockWs, prompt('Book a flight'));
        await vi.waitFor(() => expect(calls).toEqual(['Book a flight']));

        emit(mockWs, { type: 'interrupt', utteranceUntilInterrupt: 'Okay,' });
        emit(mockWs, prompt('Actually, cancel that'));
        finish();

        await vi.waitFor(() => expect(calls).toEqual(['Book a flight', 'Actually, cancel that']));
        await vi.waitFor(() =>
          expect(sentTokens(mockWs)).toContain('Reply to Actually, cancel that')
        );
        expect(sentTokens(mockWs)).not.toContain('Reply to Book a flight');
      });

      it('auto-sends a reply that was not interrupted', async () => {
        const { tac, mockWs } = await setupForInterrupt();
        tac.onMessageReady(({ message }) => `Reply to ${message}`);

        emit(mockWs, prompt('Book a flight'));

        await vi.waitFor(() => expect(sentTokens(mockWs)).toContain('Reply to Book a flight'));
      });

      it('does not auto-send or report an error after the caller hangs up', async () => {
        const { tac, voiceChannel, mockWs } = await setupForInterrupt();
        let finish!: () => void;
        const thinking = new Promise<void>(resolve => (finish = resolve));
        let returned = false;
        tac.onMessageReady(async ({ message }) => {
          await thinking;
          returned = true;
          return `Reply to ${message}`;
        });
        const errorSpy = vi.spyOn(tac.logger, 'error');
        const onError = vi.fn();
        voiceChannel.on('error', onError);

        emit(mockWs, prompt('Book a flight'));
        await new Promise(resolve => setTimeout(resolve, 10));
        for (const handler of mockWs._handlers['close'] ?? []) handler(1000, Buffer.from(''));
        const sendsAtHangUp = mockWs.send.mock.calls.length;
        finish();

        await vi.waitFor(() => expect(returned).toBe(true));
        await new Promise(resolve => setTimeout(resolve, 10));
        expect(mockWs.send.mock.calls.length).toBe(sendsAtHangUp);
        expect(errorSpy).not.toHaveBeenCalled();
        expect(onError).not.toHaveBeenCalled();
        assertNoResidualState(voiceChannel, 'CHinterrupt_test');
      });

      it('skips the callback when the turn is interrupted before it runs', async () => {
        const { tac, voiceChannel, mockWs } = await setupForInterrupt();
        let memoryReady!: () => void;
        const memory = new Promise<undefined>(resolve => (memoryReady = () => resolve(undefined)));
        const memorySpy = vi
          .spyOn(voiceChannel, 'retrieveMemoryInternal')
          .mockReturnValueOnce(memory);
        const calls: string[] = [];
        tac.onMessageReady(({ message }) => {
          calls.push(message);
          return `Reply to ${message}`;
        });

        emit(mockWs, prompt('Book a flight'));
        await vi.waitFor(() => expect(memorySpy).toHaveBeenCalled());
        emit(mockWs, { type: 'interrupt', utteranceUntilInterrupt: '' });
        memoryReady();
        emit(mockWs, prompt('Actually, cancel that'));

        await vi.waitFor(() =>
          expect(sentTokens(mockWs)).toContain('Reply to Actually, cancel that')
        );
        expect(calls).toEqual(['Actually, cancel that']);
      });
    });

    it('should only treat a prompt as a turn when last is true or missing', async () => {
      const { tac, mockWs } = await setupForInterrupt();

      const messages: string[] = [];
      tac.onMessageReady(async ({ message }) => {
        messages.push(message);
        return undefined;
      });

      const prompt = (voicePrompt: string, last?: boolean) =>
        mockWs._emit(
          'message',
          Buffer.from(
            JSON.stringify({
              type: 'prompt',
              voicePrompt,
              lang: 'en-US',
              ...(last !== undefined && { last }),
            })
          )
        );

      prompt('I need', false);
      prompt('I need help with', false);
      prompt('I need help with my order', true);
      prompt('Thanks');
      await new Promise(resolve => setTimeout(resolve, 50));

      expect(messages).toEqual(['I need help with my order', 'Thanks']);
    });

    it('should cancel stream task on WebSocket disconnect', async () => {
      const { voiceChannel, mockWs } = await setupForInterrupt();

      expect(voiceChannel.hasActiveStreamTask('CHinterrupt_test' as any)).toBe(true);

      mockWs._emit('close');

      await new Promise(resolve => setTimeout(resolve, 50));

      expect(voiceChannel.hasActiveStreamTask('CHinterrupt_test' as any)).toBe(false);
    });
  });

  describe('call direction', () => {
    // TAC places outbound calls through the REST API, which Twilio reports as
    // `outbound-api`; every other direction is treated as inbound.
    it.each([
      ['inbound', '+15555550100'],
      ['outbound-api', '+15555550199'],
    ])('picks the customer address for a %s call', (direction, expected) => {
      const setup = {
        type: 'setup' as const,
        sessionId: 'sess_direction',
        callSid: 'CA_direction',
        from: '+15555550100',
        to: '+15555550199',
        direction,
        callType: 'PSTN',
        callStatus: 'in-progress',
        accountSid: 'ACtest123',
      };

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect((ConversationRelayProvider as any).customerAddress(setup)).toBe(expected);
    });
  });

  describe('customer address', () => {
    const connectCall = async (direction: string, participants: unknown[]) => {
      const tac = await createTestTAC({
        accountSid: 'ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
        authToken: 'test_token',
        apiKey: 'SKxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
        apiSecret: 'test_secret',
        phoneNumber: '+15555550100',
        conversationConfigurationId: 'conv_configuration_01kbjqhn79f0fvwfsxqzd5nqhd',
      });
      const voiceChannel = new VoiceChannel(tac);
      vi.spyOn(tac.getConversationClient(), 'listConversations').mockResolvedValue([
        { id: 'CHcaller_test', status: 'ACTIVE' },
      ] as any);
      vi.spyOn(tac.getConversationClient(), 'listParticipants').mockResolvedValue(
        participants as any
      );
      tac.registerChannel(voiceChannel);

      const handlers: Record<string, ((...args: any[]) => void)[]> = {};
      const mockWs = {
        on: vi.fn((event: string, handler: (...args: any[]) => void) => {
          (handlers[event] ??= []).push(handler);
        }),
        send: vi.fn(),
        close: vi.fn(),
        readyState: 1,
      };
      const emit = (message: unknown) =>
        handlers.message?.forEach(h => h(Buffer.from(JSON.stringify(message))));

      voiceChannel.handleWebSocketConnection(mockWs as any);
      emit({
        type: 'setup',
        sessionId: 'sess_caller',
        callSid: 'CA_caller',
        from: '+15555550100',
        to: '+15555550199',
        direction,
        callType: 'PSTN',
        callStatus: 'in-progress',
        accountSid: 'ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
      });
      emit({ type: 'prompt', voicePrompt: 'Hello', last: true });
      await new Promise(resolve => setTimeout(resolve, 50));

      return voiceChannel.getConversationSession('CHcaller_test' as any);
    };

    it.each([
      ['inbound', '+15555550100'],
      ['outbound-api', '+15555550199'],
    ])(
      'falls back to the %s customer address when CO has no voice customer',
      async (direction, expected) => {
        const session = await connectCall(direction, []);
        expect(session?.authorInfo?.address).toBe(expected);
      }
    );

    it('prefers the CO voice customer address', async () => {
      const session = await connectCall('outbound-api', [
        {
          type: 'CUSTOMER',
          profileId: 'mem_profile_test',
          addresses: [{ channel: 'VOICE', address: '+15555550123' }],
        },
      ]);
      expect(session?.authorInfo?.address).toBe('+15555550123');
    });
  });

  describe('agent resolution', () => {
    const DEFAULT = '+15551234567';
    const OTHER = '+15555555550';
    const UNCONFIGURED = '+15555555551';
    const agentOn = (address: string) => ({
      id: `PA_${address}`,
      type: 'AI_AGENT',
      addresses: [{ channel: 'VOICE', address }],
    });

    const connectCall = async (
      setup: { from: string; to: string; direction?: string },
      participants: unknown[] = [agentOn(DEFAULT), agentOn(OTHER), agentOn(UNCONFIGURED)]
    ) => {
      const tac = await createTestTAC({
        accountSid: 'ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
        authToken: 'test_token',
        apiKey: 'SKxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
        apiSecret: 'test_secret',
        phoneNumber: DEFAULT,
        phoneNumbers: [DEFAULT, OTHER],
        conversationConfigurationId: 'conv_configuration_01kbjqhn79f0fvwfsxqzd5nqhd',
      });
      const voiceChannel = new VoiceChannel(tac);
      vi.spyOn(tac.getConversationClient(), 'listConversations').mockResolvedValue([
        { id: 'CHagent_test', status: 'ACTIVE' },
      ] as any);
      vi.spyOn(tac.getConversationClient(), 'listParticipants').mockResolvedValue(
        participants as any
      );
      tac.registerChannel(voiceChannel);

      const handlers: Record<string, ((...args: any[]) => void)[]> = {};
      const mockWs = {
        on: vi.fn((event: string, handler: (...args: any[]) => void) => {
          (handlers[event] ??= []).push(handler);
        }),
        send: vi.fn(),
        close: vi.fn(),
        readyState: 1,
      };
      const emit = (message: unknown) =>
        handlers.message?.forEach(h => h(Buffer.from(JSON.stringify(message))));

      voiceChannel.handleWebSocketConnection(mockWs as any);
      emit({
        type: 'setup',
        sessionId: 'sess_agent',
        callSid: 'CA_agent',
        direction: 'inbound',
        callType: 'PSTN',
        callStatus: 'in-progress',
        accountSid: 'ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
        ...setup,
      });
      emit({ type: 'prompt', voicePrompt: 'Hello', last: true });
      await new Promise(resolve => setTimeout(resolve, 50));

      return voiceChannel.getConversationSession('CHagent_test' as any);
    };

    it('resolves the agent on the dialed configured number', async () => {
      const session = await connectCall({ from: '+15559876543', to: OTHER });
      expect(session?.aiAgentInfo).toEqual({ address: OTHER, participantId: `PA_${OTHER}` });
    });

    it('uses the dialed number when the agent owns several VOICE addresses', async () => {
      const session = await connectCall({ from: '+15559876543', to: OTHER }, [
        {
          id: 'PA_multi',
          type: 'AI_AGENT',
          addresses: [
            { channel: 'VOICE', address: DEFAULT },
            { channel: 'VOICE', address: OTHER },
          ],
        },
      ]);
      expect(session?.aiAgentInfo).toEqual({ address: OTHER, participantId: 'PA_multi' });
    });

    it('resolves the agent on the caller ID for an outbound call', async () => {
      const session = await connectCall({
        from: OTHER,
        to: '+15559876543',
        direction: 'outbound-api',
      });
      expect(session?.aiAgentInfo?.address).toBe(OTHER);
    });

    it('leaves the agent unresolved for an unconfigured dialed number', async () => {
      const session = await connectCall({ from: '+15559876543', to: UNCONFIGURED });
      expect(session).toBeDefined();
      expect(session?.aiAgentInfo).toBeUndefined();
    });

    it.each(['sip:agent@example.com', 'client:agent', 'SIP:agent@example.com'])(
      'looks up the agent on the default number for %s',
      async to => {
        const session = await connectCall({ from: '+15559876543', to });
        expect(session?.aiAgentInfo?.address).toBe(DEFAULT);
      }
    );
  });

  describe('ConversationRelay attribute emission', () => {
    // Exercises the merged-VoiceTwiMLOptionsConversationRelay emit path via
    // handleIncomingCall + defaultTwimlOptions. The widened options surface
    // should emit every documented attribute.
    const getVoiceConfig = () => ({ ...getTestConfig(), voicePublicDomain: 'example.com' });

    const emit = async (defaultTwimlOptions: Record<string, unknown>): Promise<string> => {
      const tac = await createTestTAC(getVoiceConfig());
      const voiceChannel = new VoiceChannel(tac, { defaultTwimlOptions } as never);
      return voiceChannel.handleIncomingCall();
    };

    it('emits voice / language / provider attributes', async () => {
      const twiml = await emit({
        voice: 'en-US-Journey-D',
        language: 'en-US',
        transcriptionProvider: 'deepgram',
        ttsProvider: 'elevenlabs',
      });
      expect(twiml).toContain('voice="en-US-Journey-D"');
      expect(twiml).toContain('language="en-US"');
      expect(twiml).toContain('transcriptionProvider="deepgram"');
      expect(twiml).toContain('ttsProvider="elevenlabs"');
    });

    it('emits interruptible / dtmfDetection / debug', async () => {
      const twiml = await emit({
        interruptible: 'speech',
        dtmfDetection: true,
        debug: 'speaker-events',
      });
      expect(twiml).toContain('interruptible="speech"');
      expect(twiml).toContain('dtmfDetection="true"');
      expect(twiml).toContain('debug="speaker-events"');
    });

    it('normalizes a boolean interruptible to the documented enum', async () => {
      const twimlTrue = await emit({ interruptible: true });
      const twimlFalse = await emit({ interruptible: false });
      expect(twimlTrue).toContain('interruptible="any"');
      expect(twimlFalse).toContain('interruptible="none"');
    });

    it('emits <Language> children', async () => {
      const twiml = await emit({
        languages: [
          {
            code: 'es-MX',
            voice: 'es-MX-Neural2-A',
            ttsProvider: 'google',
            transcriptionProvider: 'google',
            speechModel: 'long',
          },
          { code: 'fr-FR' },
        ],
      });
      expect(twiml).toContain('<Language code="es-MX"');
      expect(twiml).toContain('voice="es-MX-Neural2-A"');
      expect(twiml).toContain('ttsProvider="google"');
      expect(twiml).toContain('speechModel="long"');
      expect(twiml).toContain('<Language code="fr-FR"/>');
    });

    it('emits welcomeGreetingInterruptible and language overrides', async () => {
      const twiml = await emit({
        welcomeGreeting: 'Hi',
        welcomeGreetingInterruptible: 'dtmf',
        ttsLanguage: 'en-US',
        transcriptionLanguage: 'fr-FR',
      });
      expect(twiml).toContain('welcomeGreetingInterruptible="dtmf"');
      expect(twiml).toContain('ttsLanguage="en-US"');
      expect(twiml).toContain('transcriptionLanguage="fr-FR"');
    });

    it('emits speechModel and elevenlabs normalization', async () => {
      const twiml = await emit({
        speechModel: 'nova-3-general',
        elevenlabsTextNormalization: 'on',
      });
      expect(twiml).toContain('speechModel="nova-3-general"');
      expect(twiml).toContain('elevenlabsTextNormalization="on"');
    });

    it('emits turn-detection attributes', async () => {
      const twiml = await emit({
        eotThreshold: 0.75,
        partialPrompts: true,
        deepgramSmartFormat: false,
        speechTimeout: 1500,
      });
      expect(twiml).toContain('eotThreshold="0.75"');
      expect(twiml).toContain('partialPrompts="true"');
      expect(twiml).toContain('deepgramSmartFormat="false"');
      expect(twiml).toContain('speechTimeout="1500"');
    });

    it('emits interruptSensitivity / reportInputDuringAgentSpeech', async () => {
      const twiml = await emit({
        interruptSensitivity: 'medium',
        reportInputDuringAgentSpeech: 'speech',
      });
      expect(twiml).toContain('interruptSensitivity="medium"');
      expect(twiml).toContain('reportInputDuringAgentSpeech="speech"');
    });

    it('emits ignoreBackchannel / preemptible', async () => {
      const twiml = await emit({ ignoreBackchannel: true, preemptible: true });
      expect(twiml).toContain('ignoreBackchannel="true"');
      expect(twiml).toContain('preemptible="true"');
    });

    it('emits hints / events / intelligenceService', async () => {
      const twiml = await emit({
        hints: 'TwiML,ConversationRelay',
        events: 'speaker-events tokens-played',
        intelligenceService: 'GAaabbcc',
      });
      expect(twiml).toContain('hints="TwiML,ConversationRelay"');
      expect(twiml).toContain('events="speaker-events tokens-played"');
      expect(twiml).toContain('intelligenceService="GAaabbcc"');
    });

    it('accepts the literal "auto" speechTimeout', async () => {
      const twiml = await emit({ speechTimeout: 'auto' });
      expect(twiml).toContain('speechTimeout="auto"');
    });

    it('omits unset attributes from output', async () => {
      const twiml = await emit({});
      for (const attr of [
        'voice=',
        'transcriptionProvider=',
        'ttsProvider=',
        'interruptible=',
        'dtmfDetection=',
        'debug=',
        'welcomeGreetingInterruptible=',
        'ttsLanguage=',
        'transcriptionLanguage=',
        'speechModel=',
        'elevenlabsTextNormalization=',
        'eotThreshold=',
        'partialPrompts=',
        'deepgramSmartFormat=',
        'speechTimeout=',
        'interruptSensitivity=',
        'reportInputDuringAgentSpeech=',
        'ignoreBackchannel=',
        'preemptible=',
        'hints=',
        'events=',
        'intelligenceService=',
        '<Language',
      ]) {
        expect(twiml).not.toContain(attr);
      }
    });

    it('emits extra attributes as-is', async () => {
      const twiml = await emit({ extra: { futureFeature: 'on', anotherAttr: true } });
      expect(twiml).toContain('futureFeature="on"');
      expect(twiml).toContain('anotherAttr="true"');
    });
  });

  describe('webhook processing', () => {
    const CONFIGURATION_ID = getTestConfig().conversationConfigurationId;

    it("keeps a live call's session when its conversation is closed", async () => {
      const tac = await createTestTAC(getTestConfig());
      const voiceChannel = new VoiceChannel(tac);

      // Simulate a voice conversation started (normally happens via WebSocket)
      (voiceChannel as any).startConversation('CHtest123456789', undefined);

      expect(voiceChannel.isConversationActive('CHtest123456789' as any)).toBe(true);

      // Process CONVERSATION_UPDATED webhook with CLOSED status
      await voiceChannel.processWebhook({
        eventType: 'CONVERSATION_UPDATED',
        data: {
          id: 'CHtest123456789',
          status: 'CLOSED',
          configurationId: CONFIGURATION_ID,
        },
      });

      // The call is still live, so the session stays for its own teardown.
      expect(voiceChannel.isConversationActive('CHtest123456789' as any)).toBe(true);
    });

    it('invalidates cached memory on INACTIVE for "once" mode, then re-fetches', async () => {
      const tac = await createTestTAC(getTestConfig());
      const voiceChannel = new VoiceChannel(tac, { memoryMode: 'once' });
      const spy = vi.spyOn(tac, 'retrieveMemory').mockResolvedValue({ v: 1 } as never);

      // Simulate a voice conversation started (normally happens via WebSocket)
      (voiceChannel as any).startConversation('CHtest123456789', undefined);
      const session = voiceChannel.getConversationSession('CHtest123456789' as any);

      // Prime the cache the way the first inbound prompt would.
      await (voiceChannel as any).retrieveMemoryIfEnabled(session);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(session?.cachedMemory).toBeDefined();

      // Conversation goes INACTIVE -> cache cleared.
      await voiceChannel.processWebhook({
        eventType: 'CONVERSATION_UPDATED',
        data: { id: 'CHtest123456789', status: 'INACTIVE', configurationId: CONFIGURATION_ID },
      });
      expect(session?.cachedMemory).toBeUndefined();

      // Next retrieval re-fetches fresh memory.
      await (voiceChannel as any).retrieveMemoryIfEnabled(session);
      expect(spy).toHaveBeenCalledTimes(2);
    });

    it('does not invalidate cached memory on non-INACTIVE status updates', async () => {
      const tac = await createTestTAC(getTestConfig());
      const voiceChannel = new VoiceChannel(tac, { memoryMode: 'once' });
      vi.spyOn(tac, 'retrieveMemory').mockResolvedValue({ v: 1 } as never);

      (voiceChannel as any).startConversation('CHtest123456789', undefined);
      const session = voiceChannel.getConversationSession('CHtest123456789' as any);

      await (voiceChannel as any).retrieveMemoryIfEnabled(session);
      const cachedBefore = session?.cachedMemory;
      expect(cachedBefore).toBeDefined();

      await voiceChannel.processWebhook({
        eventType: 'CONVERSATION_UPDATED',
        data: { id: 'CHtest123456789', status: 'ACTIVE', configurationId: CONFIGURATION_ID },
      });

      expect(session?.cachedMemory).toBe(cachedBefore);
    });

    it('should trigger onConversationEnded callback when closed', async () => {
      const tac = await createTestTAC(getTestConfig());
      const voiceChannel = new VoiceChannel(tac);
      const captured: ConversationSession[] = [];

      tac.onConversationEnded(({ session }) => {
        captured.push(session);
      });
      tac.registerChannel(voiceChannel);

      // Start conversation
      (voiceChannel as any).startConversation('CHtest123456789', undefined);

      // Close conversation
      await voiceChannel.processWebhook({
        eventType: 'CONVERSATION_UPDATED',
        data: { id: 'CHtest123456789', status: 'CLOSED', configurationId: CONFIGURATION_ID },
      });

      expect(captured).toHaveLength(1);
      expect(captured[0].conversationId).toBe('CHtest123456789');
      expect(captured[0].channel).toBe('voice');
    });

    it('should handle duplicate webhooks via idempotency token', async () => {
      const tac = await createTestTAC(getTestConfig());
      const voiceChannel = new VoiceChannel(tac);
      const captured: ConversationSession[] = [];
      tac.onConversationEnded(({ session }) => {
        captured.push(session);
      });
      tac.registerChannel(voiceChannel);

      // Start conversation
      (voiceChannel as any).startConversation('CHtest123456789', undefined);

      const idempotencyToken = 'idempotency-token-123';

      // First webhook should process
      await voiceChannel.processWebhook(
        {
          eventType: 'CONVERSATION_UPDATED',
          data: { id: 'CHtest123456789', status: 'CLOSED', configurationId: CONFIGURATION_ID },
        },
        idempotencyToken
      );

      expect(captured).toHaveLength(1);

      // Duplicate webhook should be ignored (same idempotency token)
      await voiceChannel.processWebhook(
        {
          eventType: 'CONVERSATION_UPDATED',
          data: { id: 'CHtest123456789', status: 'CLOSED', configurationId: CONFIGURATION_ID },
        },
        idempotencyToken
      );

      // The duplicate was ignored, so the hook didn't fire again.
      expect(captured).toHaveLength(1);
    });

    it('should ignore webhook for unknown conversation', async () => {
      const tac = await createTestTAC(getTestConfig());
      const voiceChannel = new VoiceChannel(tac);

      // No error should be thrown for unknown conversation
      await voiceChannel.processWebhook({
        eventType: 'CONVERSATION_UPDATED',
        data: { id: 'CHunknown', status: 'CLOSED' },
      });
    });

    it('should ignore unhandled event types', async () => {
      const tac = await createTestTAC(getTestConfig());
      const voiceChannel = new VoiceChannel(tac);

      // Start conversation
      (voiceChannel as any).startConversation('CHtest123456789', undefined);

      // Process unhandled event type (should not throw)
      await voiceChannel.processWebhook({
        eventType: 'UNKNOWN_EVENT_TYPE',
        data: { id: 'CHtest123456789' },
      });

      // Conversation should still be active
      expect(voiceChannel.isConversationActive('CHtest123456789' as any)).toBe(true);
    });
  });
});
