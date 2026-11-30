import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  SMSChannel,
  RCSChannel,
  ChatChannel,
  VoiceChannel,
  TAC,
  ConversationClient,
  CallOptionsSchema,
  conversationMetadata,
  VoiceTwiMLOptionsSchema,
  VoiceTwiMLOptionsConversationRelaySchema,
} from '@twilio/tac-core';
import type { CallOptions } from '@twilio/tac-core';
import MockAdapter from 'axios-mock-adapter';
import { createTestTAC } from './helpers/tac';

const mockCallCreate = vi.fn();

vi.mock('twilio', () => ({
  default: () => ({
    calls: { create: mockCallCreate },
  }),
}));

describe('Outbound Conversations', () => {
  const getTestConfig = () => ({
    accountSid: 'ACtest123456789',
    authToken: 'test_token_123',
    apiKey: 'test_api_key',
    apiSecret: 'test_api_secret',
    phoneNumber: '+15551234567',
    conversationConfigurationId: 'conv_configuration_01kbjqhn79f0fvwfsxqzd5nqhd',
  });

  /** Mock createConversation (with inline participants) + listParticipants + createAction */
  const mockSmsOutbound = (
    adapter: MockAdapter,
    convId: string,
    opts?: {
      toAddress?: string;
      fromAddress?: string;
      customerParticipantId?: string;
      agentParticipantId?: string;
    }
  ) => {
    const to = opts?.toAddress ?? '+15559876543';
    const from = opts?.fromAddress ?? '+15551234567';
    const custId = opts?.customerParticipantId ?? 'PAcust';
    const agentId = opts?.agentParticipantId ?? 'PAagent';

    adapter.onPost(/\/v2\/Conversations$/).reply(200, {
      id: convId,
      accountId: 'ACtest123456789',
      status: 'ACTIVE',
    });

    adapter.onGet(/\/Participants$/).reply(200, {
      participants: [
        {
          id: custId,
          conversationId: convId,
          accountId: 'ACtest123456789',
          type: 'CUSTOMER',
          addresses: [{ channel: 'SMS', address: to }],
        },
        {
          id: agentId,
          conversationId: convId,
          accountId: 'ACtest123456789',
          type: 'AI_AGENT',
          addresses: [{ channel: 'SMS', address: from }],
        },
      ],
    });

    adapter.onPost(/\/Actions$/).reply(202, {
      id: `ACT_${convId}`,
      type: 'SEND_MESSAGE',
      status: 'PENDING',
      conversationId: convId,
      createdAt: '2024-01-01T00:00:00Z',
    });
  };

  /**
   * Fail the voice pre-create for tests that don't cover it, so the call takes the
   * `conversationConfiguration` fallback. Spies on the prototype because some tests
   * build their TAC inside the test; a per-instance spy in a test still wins.
   */
  const failVoicePreCreate = () =>
    vi
      .spyOn(ConversationClient.prototype, 'createOrReuseConversation')
      .mockRejectedValue(new Error('pre-create not mocked in this test'));

  beforeEach(() => {
    mockCallCreate.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('SMSChannel.initiateOutboundConversation', () => {
    let tac: TAC;
    let channel: SMSChannel;
    let mockAdapter: MockAdapter;

    beforeEach(async () => {
      tac = await createTestTAC(getTestConfig());
      channel = new SMSChannel(tac);
      mockAdapter = new MockAdapter((tac.getConversationClient() as any).axiosInstance);
    });

    afterEach(() => {
      mockAdapter?.restore();
    });

    it('should create conversation with inline participants and send via Actions API', async () => {
      mockSmsOutbound(mockAdapter, 'CHoutbound123');

      const result = await channel.initiateOutboundConversation({
        to: '+15559876543',
        message: 'Hello from the agent!',
      });

      expect(result.conversationId).toBe('CHoutbound123');
      expect(result.session.channel).toBe('sms');
      expect(result.session.metadata?.direction).toBe('outbound');
      expect(result.session.authorInfo?.address).toBe('+15559876543');
    });

    it('returns a session ready to reply with, without storing it', async () => {
      // The channel stores nothing — the caller holds the session and hands it
      // back to sendResponse, which then needs no lookup.
      mockSmsOutbound(mockAdapter, 'CHoutbound456');
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);

      const result = await channel.initiateOutboundConversation({
        to: '+15559876543',
        message: 'Hi there',
      });

      expect(result.session.conversationId).toBe('CHoutbound456');
      expect(result.session.authorInfo?.participantId).toBe('PAcust');
      expect(result.session.aiAgentInfo?.participantId).toBe('PAagent');
      expect(channel.getConversationSession('CHoutbound456')).toBeUndefined();
      expect(channel.isConversationActive('CHoutbound456')).toBe(false);

      const listsBefore = mockAdapter.history.get.length;
      await channel.sendResponse(result.session, 'Follow-up');
      expect(mockAdapter.history.get.length).toBe(listsBefore);
    });

    it('should include custom metadata in session', async () => {
      mockSmsOutbound(mockAdapter, 'CHoutbound789');

      const result = await channel.initiateOutboundConversation({
        to: '+15559876543',
        message: 'Hi',
        metadata: { campaign: 'welcome', source: 'crm' },
      });

      expect(result.session.metadata?.campaign).toBe('welcome');
      expect(result.session.metadata?.source).toBe('crm');
      expect(result.session.metadata?.direction).toBe('outbound');
    });

    it('should throw on createConversation failure', async () => {
      mockAdapter.onPost(/\/v2\/Conversations$/).reply(400, { error: 'Bad Request' });

      await expect(
        channel.initiateOutboundConversation({
          to: '+15559876543',
          message: 'Hello',
        })
      ).rejects.toThrow();
    });

    it('should stash aiAgentInfo on the session after outbound initiation', async () => {
      // The outbound path now populates session.aiAgentInfo alongside
      // authorInfo so subsequent sendResponse calls can skip reconcile.
      mockSmsOutbound(mockAdapter, 'CHoutbound_aiinfo', { agentParticipantId: 'PAagent_ai' });

      const result = await channel.initiateOutboundConversation({
        to: '+15559876543',
        message: 'Hello',
      });

      expect(result.session.aiAgentInfo?.address).toBe('+15551234567');
      expect(result.session.aiAgentInfo?.participantId).toBe('PAagent_ai');
    });

    it('should validate options', async () => {
      await expect(
        channel.initiateOutboundConversation({ to: '', message: 'Hello' })
      ).rejects.toThrow();

      await expect(
        channel.initiateOutboundConversation({ to: '+15559876543', message: '' })
      ).rejects.toThrow();
    });

    it('should pass participants in createConversation request body', async () => {
      let capturedBody: unknown;
      mockAdapter.onPost(/\/v2\/Conversations$/).reply(config => {
        capturedBody = typeof config.data === 'string' ? JSON.parse(config.data) : config.data;
        return [
          200,
          {
            id: 'CHinline1',
            accountId: 'ACtest123456789',
            status: 'ACTIVE',
          },
        ];
      });

      mockAdapter.onGet(/\/Participants$/).reply(200, {
        participants: [
          {
            id: 'PAcust_inline',
            conversationId: 'CHinline1',
            accountId: 'ACtest123456789',
            type: 'CUSTOMER',
            addresses: [{ channel: 'SMS', address: '+15559876543' }],
          },
          {
            id: 'PAagent_inline',
            conversationId: 'CHinline1',
            accountId: 'ACtest123456789',
            type: 'AI_AGENT',
            addresses: [{ channel: 'SMS', address: '+15551234567' }],
          },
        ],
      });

      mockAdapter.onPost(/\/Actions$/).reply(202, {
        id: 'ACTinline',
        type: 'SEND_MESSAGE',
        status: 'PENDING',
        conversationId: 'CHinline1',
        createdAt: '2024-01-01T00:00:00Z',
      });

      await channel.initiateOutboundConversation({
        to: '+15559876543',
        message: 'Test inline participants',
      });

      expect(capturedBody).toMatchObject({
        participants: [
          { type: 'CUSTOMER', addresses: [{ channel: 'SMS', address: '+15559876543' }] },
          { type: 'AI_AGENT', addresses: [{ channel: 'SMS', address: '+15551234567' }] },
        ],
      });
    });

    it('should reuse existing conversation on 409 (group-by dedup)', async () => {
      // createConversation returns 409 with X-Conflicting-Resource-Id header
      mockAdapter.onPost(/\/v2\/Conversations$/).replyOnce(
        409,
        {
          code: 400,
          message:
            'Address mapping already exists on conversation conv_conversation_01kpzdadp0eh0a6sg7rhe8vdpf.',
          more_info: 'https://www.twilio.com/docs/errors/400',
          status: 409,
        },
        { 'x-conflicting-resource-id': 'conv_conversation_01kpzdadp0eh0a6sg7rhe8vdpf' }
      );

      // listParticipants on the reused conversation
      mockAdapter
        .onGet(/\/conv_conversation_01kpzdadp0eh0a6sg7rhe8vdpf\/Participants$/)
        .replyOnce(200, {
          participants: [
            {
              id: 'PAcust_reuse',
              conversationId: 'conv_conversation_01kpzdadp0eh0a6sg7rhe8vdpf',
              accountId: 'ACtest123456789',
              type: 'CUSTOMER',
              addresses: [{ channel: 'SMS', address: '+15559876543' }],
            },
            {
              id: 'PAagent_reuse',
              conversationId: 'conv_conversation_01kpzdadp0eh0a6sg7rhe8vdpf',
              accountId: 'ACtest123456789',
              type: 'AI_AGENT',
              addresses: [{ channel: 'SMS', address: '+15551234567' }],
            },
          ],
        });

      mockAdapter.onPost(/\/Actions$/).replyOnce(202, {
        id: 'ACT_reuse',
        type: 'SEND_MESSAGE',
        status: 'PENDING',
        conversationId: 'conv_conversation_01kpzdadp0eh0a6sg7rhe8vdpf',
        createdAt: '2024-01-01T00:00:00Z',
      });

      const result = await channel.initiateOutboundConversation({
        to: '+15559876543',
        message: 'Hello again',
      });

      expect(result.conversationId).toBe('conv_conversation_01kpzdadp0eh0a6sg7rhe8vdpf');
      expect(result.session.metadata?.direction).toBe('outbound');
    });
  });

  describe('SMSChannel outbound conversation metadata', () => {
    let tac: TAC;
    let channel: SMSChannel;
    let mockAdapter: MockAdapter;

    const REUSED_ID = 'conv_conversation_01kpzdadp0eh0a6sg7rhe8vdpf';

    const bodyOf = (data: unknown): Record<string, unknown> =>
      (typeof data === 'string' ? JSON.parse(data) : data) as Record<string, unknown>;

    /** createConversation 409s onto REUSED_ID; participants and send succeed. */
    const mockReuse = () => {
      mockAdapter
        .onPost(/\/v2\/Conversations$/)
        .replyOnce(
          409,
          { code: 400, message: 'Address mapping already exists', status: 409 },
          { 'x-conflicting-resource-id': REUSED_ID }
        );
      mockAdapter.onGet(new RegExp(`/${REUSED_ID}/Participants$`)).reply(200, {
        participants: [
          {
            id: 'PAcust_reuse',
            conversationId: REUSED_ID,
            accountId: 'ACtest123456789',
            type: 'CUSTOMER',
            addresses: [{ channel: 'SMS', address: '+15559876543' }],
          },
          {
            id: 'PAagent_reuse',
            conversationId: REUSED_ID,
            accountId: 'ACtest123456789',
            type: 'AI_AGENT',
            addresses: [{ channel: 'SMS', address: '+15551234567' }],
          },
        ],
      });
      mockAdapter.onPost(/\/Actions$/).reply(202, {
        id: 'ACT_reuse',
        type: 'SEND_MESSAGE',
        status: 'PENDING',
        conversationId: REUSED_ID,
        createdAt: '2024-01-01T00:00:00Z',
      });
    };

    beforeEach(async () => {
      tac = await createTestTAC(getTestConfig());
      channel = new SMSChannel(tac);
      mockAdapter = new MockAdapter((tac.getConversationClient() as any).axiosInstance);
    });

    afterEach(() => {
      mockAdapter?.restore();
    });

    it('stores fitting metadata on the conversation at creation', async () => {
      mockSmsOutbound(mockAdapter, 'CHmeta1');

      const result = await channel.initiateOutboundConversation({
        to: '+15559876543',
        message: 'Hi',
        metadata: { appointment_id: 'apt-42', 'bad key': 'x', count: 3 },
      });

      const createBody = bodyOf(mockAdapter.history.post[0]!.data);
      expect(createBody.metadata).toEqual({ appointment_id: 'apt-42' });
      // The rest stay on the session only.
      expect(result.session.metadata?.['bad key']).toBe('x');
      expect(result.session.metadata?.count).toBe(3);
    });

    it('warns about metadata that cannot be stored', async () => {
      mockSmsOutbound(mockAdapter, 'CHmeta2');
      const warn = vi.spyOn((channel as any).logger, 'warn');

      await channel.initiateOutboundConversation({
        to: '+15559876543',
        message: 'Hi',
        metadata: { 'bad key': 'x' },
      });

      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ skipped_keys: ['bad key'] }),
        expect.stringContaining('not stored on the conversation')
      );
    });

    it('omits metadata from the create request when none is given', async () => {
      mockSmsOutbound(mockAdapter, 'CHmeta3');

      await channel.initiateOutboundConversation({ to: '+15559876543', message: 'Hi' });

      expect(bodyOf(mockAdapter.history.post[0]!.data)).not.toHaveProperty('metadata');
    });

    it('answers conversationMetadata() from what it wrote, with no lookup', async () => {
      mockSmsOutbound(mockAdapter, 'CHmeta4');

      const result = await channel.initiateOutboundConversation({
        to: '+15559876543',
        message: 'Hi',
        metadata: { appointment_id: 'apt-42' },
      });

      const getsBefore = mockAdapter.history.get.length;
      expect(await conversationMetadata(result.session)).toEqual({ appointment_id: 'apt-42' });
      expect(mockAdapter.history.get.length).toBe(getsBefore);
    });

    it('merges metadata into a reused conversation with a PATCH', async () => {
      mockReuse();
      mockAdapter.onPatch(new RegExp(`/v2/Conversations/${REUSED_ID}$`)).reply(200, {
        id: REUSED_ID,
        accountId: 'ACtest123456789',
        status: 'ACTIVE',
        metadata: { earlier: 'kept', appointment_id: 'apt-42' },
      });

      const result = await channel.initiateOutboundConversation({
        to: '+15559876543',
        message: 'Hi again',
        metadata: { appointment_id: 'apt-42' },
      });

      expect(mockAdapter.history.patch).toHaveLength(1);
      expect(bodyOf(mockAdapter.history.patch[0]!.data)).toEqual({
        metadata: { appointment_id: 'apt-42' },
      });
      // CO's merged result, including keys set earlier.
      expect(await conversationMetadata(result.session)).toEqual({
        earlier: 'kept',
        appointment_id: 'apt-42',
      });
    });

    it('still sends when the PATCH fails, reading metadata from CO on demand', async () => {
      mockReuse();
      mockAdapter.onPatch(new RegExp(`/v2/Conversations/${REUSED_ID}$`)).reply(400, {});
      mockAdapter.onGet(new RegExp(`/v2/Conversations/${REUSED_ID}$`)).reply(200, {
        id: REUSED_ID,
        accountId: 'ACtest123456789',
        status: 'ACTIVE',
        metadata: { earlier: 'kept' },
      });

      const result = await channel.initiateOutboundConversation({
        to: '+15559876543',
        message: 'Hi again',
        metadata: { appointment_id: 'apt-42' },
      });

      expect(result.conversationId).toBe(REUSED_ID);
      expect(mockAdapter.history.post.filter(r => /Actions$/.test(r.url ?? ''))).toHaveLength(1);
      expect(await conversationMetadata(result.session)).toEqual({ earlier: 'kept' });
    });

    it('does not PATCH a reused conversation when there is no metadata to merge', async () => {
      mockReuse();

      await channel.initiateOutboundConversation({ to: '+15559876543', message: 'Hi again' });

      expect(mockAdapter.history.patch).toHaveLength(0);
    });

    it('names the metadata as a possible cause when CO rejects the create', async () => {
      mockAdapter.onPost(/\/v2\/Conversations$/).reply(400, { error: 'Bad Request' });
      const warn = vi.spyOn((channel as any).logger, 'warn');

      await expect(
        channel.initiateOutboundConversation({
          to: '+15559876543',
          message: 'Hi',
          metadata: { appointment_id: 'apt-42' },
        })
      ).rejects.toThrow();

      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ status: 400, metadata_keys: ['appointment_id'] }),
        expect.stringContaining('may be the cause')
      );
    });
  });

  describe('SMSChannel own-message detection', () => {
    let tac: TAC;
    let channel: SMSChannel;
    let mockAdapter: MockAdapter;

    const participant = (id: string, type: string, address: string) => ({
      id,
      conversationId: 'CHtest',
      accountId: 'ACtest123456789',
      type,
      addresses: [{ channel: 'SMS', address }],
    });

    const isOwnMessage = (
      authorParticipantId: string | undefined,
      participants: unknown[]
    ): boolean => (channel as any).isOwnMessage(authorParticipantId, participants, 'CHtest');

    beforeEach(async () => {
      tac = await createTestTAC(getTestConfig());
      channel = new SMSChannel(tac);
      mockAdapter = new MockAdapter((tac.getConversationClient() as any).axiosInstance);
    });

    afterEach(() => {
      mockAdapter?.restore();
    });

    it('short-circuits on the default agent address before any API call', async () => {
      const received = vi.fn();
      channel.on('messageReceived', received);

      await channel.processWebhook({
        eventType: 'COMMUNICATION_CREATED',
        data: {
          id: 'comms_communication_01own',
          conversationId: 'CHtest',
          content: { type: 'TEXT', text: 'echo' },
          author: { address: '+15551234567', channel: 'SMS', participantId: 'PAme' },
        },
      });

      expect(received).not.toHaveBeenCalled();
      expect(mockAdapter.history.get).toHaveLength(0);
    });

    it('treats an agent-typed participant at another address as us', () => {
      expect(
        isOwnMessage('PAagent_custom', [participant('PAagent_custom', 'AI_AGENT', '+15550009999')])
      ).toBe(true);
    });

    it('does not treat a customer as us', () => {
      expect(isOwnMessage('PAcust', [participant('PAcust', 'CUSTOMER', '+15559876543')])).toBe(
        false
      );
    });

    it('does not treat an unknown author as us', () => {
      expect(isOwnMessage('PAmissing', [])).toBe(false);
      expect(isOwnMessage(undefined, [])).toBe(false);
    });
  });

  describe('SMSChannel.sendResponse after outbound', () => {
    let tac: TAC;
    let channel: SMSChannel;
    let mockAdapter: MockAdapter;

    beforeEach(async () => {
      tac = await createTestTAC(getTestConfig());
      channel = new SMSChannel(tac);
      mockAdapter = new MockAdapter((tac.getConversationClient() as any).axiosInstance);
    });

    afterEach(() => {
      mockAdapter?.restore();
    });

    it('should send response using Actions API after outbound initiation', async () => {
      // Set up mocks for initiateOutboundConversation
      mockAdapter.onPost(/\/v2\/Conversations$/).reply(200, {
        id: 'CHsr001',
        accountId: 'ACtest123456789',
        status: 'ACTIVE',
      });

      // listParticipants is called by both initiateOutboundConversation and sendResponse
      mockAdapter.onGet(/\/CHsr001\/Participants$/).reply(200, {
        participants: [
          {
            id: 'PAsr_cust1',
            conversationId: 'CHsr001',
            accountId: 'ACtest123456789',
            type: 'CUSTOMER',
            addresses: [{ channel: 'SMS', address: '+15559876543' }],
          },
          {
            id: 'PAsr_agent1',
            conversationId: 'CHsr001',
            accountId: 'ACtest123456789',
            type: 'AI_AGENT',
            addresses: [{ channel: 'SMS', address: '+15551234567' }],
          },
        ],
      });

      // First Actions POST: initial message from initiateOutboundConversation
      mockAdapter.onPost(/\/CHsr001\/Actions$/).replyOnce(202, {
        id: 'ACTsr_init',
        type: 'SEND_MESSAGE',
        status: 'PENDING',
        conversationId: 'CHsr001',
        createdAt: '2024-01-01T00:00:00Z',
      });

      await channel.initiateOutboundConversation({
        to: '+15559876543',
        message: 'First message',
      });

      // Second Actions POST: sendResponse
      let capturedBody: unknown;
      mockAdapter.onPost(/\/CHsr001\/Actions$/).reply(config => {
        capturedBody = typeof config.data === 'string' ? JSON.parse(config.data) : config.data;
        return [
          202,
          {
            id: 'ACTsr_reply',
            type: 'SEND_MESSAGE',
            status: 'PENDING',
            conversationId: 'CHsr001',
            createdAt: '2024-01-01T00:00:00Z',
          },
        ];
      });

      await channel.sendResponse('CHsr001', 'Follow-up message');

      expect(capturedBody).toMatchObject({
        type: 'SEND_MESSAGE',
        payload: {
          from: { channel: 'SMS', participantId: 'PAsr_agent1' },
          to: [{ channel: 'SMS', participantId: 'PAsr_cust1' }],
          content: { text: 'Follow-up message' },
        },
      });
    });
  });

  describe('ChatChannel.initiateOutboundConversation', () => {
    let tac: TAC;
    let channel: ChatChannel;
    let mockAdapter: MockAdapter;

    beforeEach(async () => {
      tac = await createTestTAC(getTestConfig());
      channel = new ChatChannel(tac);
      mockAdapter = new MockAdapter((tac.getConversationClient() as any).axiosInstance);
    });

    afterEach(() => {
      mockAdapter?.restore();
    });

    it('should create conversation with inline participants and send via Actions API', async () => {
      mockAdapter.onPost(/\/v2\/Conversations$/).reply(200, {
        id: 'CHchat123',
        accountId: 'ACtest123456789',
        status: 'ACTIVE',
      });

      mockAdapter.onGet(/\/Participants$/).reply(200, {
        participants: [
          {
            id: 'PAchatcust1',
            conversationId: 'CHchat123',
            accountId: 'ACtest123456789',
            type: 'CUSTOMER',
            addresses: [
              { channel: 'CHAT', address: 'customer@example.com', channelId: 'CHSIDabc' },
            ],
          },
          {
            id: 'PAchatagent1',
            conversationId: 'CHchat123',
            accountId: 'ACtest123456789',
            type: 'AI_AGENT',
            addresses: [{ channel: 'CHAT', address: 'ai-assistant', channelId: 'CHSIDabc' }],
          },
        ],
      });

      mockAdapter.onPost(/\/Actions$/).reply(202, {
        id: 'ACTchat1',
        type: 'SEND_MESSAGE',
        status: 'PENDING',
        conversationId: 'CHchat123',
        createdAt: '2024-01-01T00:00:00Z',
      });

      const result = await channel.initiateOutboundConversation({
        to: 'customer@example.com',
        channelId: 'CHSIDabc',
        message: 'Welcome to our chat!',
      });

      expect(result.conversationId).toBe('CHchat123');
      expect(result.session.channel).toBe('chat');
      expect(result.session.metadata?.direction).toBe('outbound');
      expect(result.session.metadata?.channelId).toBe('CHSIDabc');
    });

    it('should reuse existing conversation on 409 (group-by dedup)', async () => {
      mockAdapter.onPost(/\/v2\/Conversations$/).replyOnce(
        409,
        {
          code: 400,
          message:
            'Address mapping already exists on conversation conv_conversation_01kpzdadp0eh0a6sg7rhe8vdpf.',
          more_info: 'https://www.twilio.com/docs/errors/400',
          status: 409,
        },
        { 'x-conflicting-resource-id': 'conv_conversation_01kpzdadp0eh0a6sg7rhe8vdpf' }
      );

      mockAdapter
        .onGet(/\/conv_conversation_01kpzdadp0eh0a6sg7rhe8vdpf\/Participants$/)
        .replyOnce(200, {
          participants: [
            {
              id: 'PAchatcust_reuse',
              conversationId: 'conv_conversation_01kpzdadp0eh0a6sg7rhe8vdpf',
              accountId: 'ACtest123456789',
              type: 'CUSTOMER',
              addresses: [
                { channel: 'CHAT', address: 'customer@example.com', channelId: 'CHSIDabc' },
              ],
            },
            {
              id: 'PAchatagent_reuse',
              conversationId: 'conv_conversation_01kpzdadp0eh0a6sg7rhe8vdpf',
              accountId: 'ACtest123456789',
              type: 'AI_AGENT',
              addresses: [{ channel: 'CHAT', address: 'ai-assistant', channelId: 'CHSIDabc' }],
            },
          ],
        });

      mockAdapter.onPost(/\/Actions$/).replyOnce(202, {
        id: 'ACT_chat_reuse',
        type: 'SEND_MESSAGE',
        status: 'PENDING',
        conversationId: 'conv_conversation_01kpzdadp0eh0a6sg7rhe8vdpf',
        createdAt: '2024-01-01T00:00:00Z',
      });

      const result = await channel.initiateOutboundConversation({
        to: 'customer@example.com',
        channelId: 'CHSIDabc',
        message: 'Hello again via chat',
      });

      expect(result.conversationId).toBe('conv_conversation_01kpzdadp0eh0a6sg7rhe8vdpf');
      expect(result.session.metadata?.direction).toBe('outbound');
      expect(result.session.metadata?.channelId).toBe('CHSIDabc');
    });

    it('should validate channelId is required', async () => {
      await expect(
        channel.initiateOutboundConversation({
          to: 'customer@example.com',
          channelId: '',
          message: 'Hello',
        })
      ).rejects.toThrow();
    });
  });

  describe('VoiceChannel lazy init customer identification', () => {
    const createMockWebSocket = () => {
      const handlers: Record<string, ((...args: unknown[]) => void)[]> = {};
      return {
        on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
          if (!handlers[event]) handlers[event] = [];
          handlers[event].push(handler);
        }),
        send: vi.fn(),
        close: vi.fn(),
        readyState: 1,
        _handlers: handlers,
        _emit(event: string, ...args: unknown[]) {
          for (const h of handlers[event] || []) h(...args);
        },
      };
    };

    it('should use CUSTOMER participant address for authorInfo on outbound calls', async () => {
      const tac = await createTestTAC(getTestConfig());
      const channel = new VoiceChannel(tac);
      const mockAdapter = new MockAdapter((tac.getConversationClient() as any).axiosInstance);

      // Mock listConversations and listParticipants for lazy init
      mockAdapter.onGet(/\/v2\/Conversations$/).reply(200, {
        conversations: [{ id: 'CHoutbound_lazy1', accountId: 'ACtest123456789', status: 'ACTIVE' }],
      });
      mockAdapter.onGet(/\/Participants/).reply(200, {
        participants: [
          {
            id: 'PAcust1',
            conversationId: 'CHoutbound_lazy1',
            accountId: 'ACtest123456789',
            type: 'CUSTOMER',
            profileId: 'PFcust1',
            addresses: [{ channel: 'VOICE', address: '+15559876543' }],
          },
        ],
      });

      const mockWs = createMockWebSocket();
      channel.handleWebSocketConnection(mockWs as never);

      // Send setup message (outbound call — 'from' is the Twilio number)
      mockWs._emit(
        'message',
        Buffer.from(
          JSON.stringify({
            type: 'setup',
            sessionId: 'sess_outbound',
            callSid: 'CA_outbound_lazy',
            from: '+15551234567',
            to: '+15559876543',
            direction: 'outbound-api',
            callType: 'PSTN',
            callStatus: 'ringing',
            accountSid: 'ACtest123456789',
          })
        )
      );

      // Send prompt to trigger lazy init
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

      // Wait for async lazy init to complete
      await vi.waitFor(() => {
        expect(channel.isConversationActive('CHoutbound_lazy1')).toBe(true);
      });

      const session = channel.getConversationSession('CHoutbound_lazy1');
      expect(session).toBeDefined();
      expect(session!.authorInfo?.address).toBe('+15559876543');

      mockAdapter.restore();
    });

    describe('pre-created conversation on setup', () => {
      const setupMessage = (
        customParameters?: Record<string, string>,
        call: { from: string; to: string; direction: string } = {
          from: '+15559876543',
          to: '+15551234567',
          direction: 'inbound',
        }
      ): Buffer =>
        Buffer.from(
          JSON.stringify({
            type: 'setup',
            sessionId: 'sess_pre',
            callSid: 'CA_pre',
            ...call,
            callType: 'PSTN',
            callStatus: 'ringing',
            accountSid: 'ACtest123456789',
            ...(customParameters ? { customParameters } : {}),
          })
        );
      const promptMessage = Buffer.from(
        JSON.stringify({ type: 'prompt', voicePrompt: 'Hello', lang: 'en-US', last: true })
      );
      const listCalls = (adapter: MockAdapter): number =>
        adapter.history.get.filter(r => /\/v2\/Conversations$/.test(r.url ?? '')).length;

      it('registers the session from tacConversationId without polling', async () => {
        const tac = await createTestTAC(getTestConfig());
        const channel = new VoiceChannel(tac);
        const adapter = new MockAdapter((tac.getConversationClient() as any).axiosInstance);
        adapter.onGet(/\/Participants/).reply(200, {
          participants: [
            {
              id: 'PAcust',
              conversationId: 'conv_pre',
              accountId: 'ACtest123456789',
              type: 'CUSTOMER',
              profileId: 'PFcust',
              addresses: [{ channel: 'VOICE', address: '+15559876543' }],
            },
          ],
        });
        const ws = createMockWebSocket();
        channel.handleWebSocketConnection(ws as never);

        ws._emit('message', setupMessage({ tacConversationId: 'conv_pre' }));
        ws._emit('message', promptMessage);

        await vi.waitFor(() => expect(channel.isConversationActive('conv_pre')).toBe(true));
        expect(listCalls(adapter)).toBe(0);
        adapter.restore();
      });

      it('takes the VOICE customer when the conversation is grouped across channels', async () => {
        const tac = await createTestTAC(getTestConfig());
        const channel = new VoiceChannel(tac);
        const adapter = new MockAdapter((tac.getConversationClient() as any).axiosInstance);
        const customer = (id: string, address: string, channelName: string): object => ({
          id,
          conversationId: 'conv_pre',
          accountId: 'ACtest123456789',
          type: 'CUSTOMER',
          profileId: 'PFcust',
          addresses: [{ channel: channelName, address }],
        });
        adapter.onGet(/\/Participants/).reply(200, {
          participants: [
            customer('PAsms', '+15550001111', 'SMS'),
            customer('PAvoice', '+15559876543', 'VOICE'),
          ],
        });
        const ws = createMockWebSocket();
        channel.handleWebSocketConnection(ws as never);

        ws._emit('message', setupMessage({ tacConversationId: 'conv_pre' }));
        ws._emit('message', promptMessage);

        await vi.waitFor(() => expect(channel.isConversationActive('conv_pre')).toBe(true));
        expect(channel.getConversationSession('conv_pre')!.authorInfo?.address).toBe(
          '+15559876543'
        );
        adapter.restore();
      });

      it('retries a failed registration with the pre-created id, without polling', async () => {
        const tac = await createTestTAC(getTestConfig());
        const channel = new VoiceChannel(tac);
        const adapter = new MockAdapter((tac.getConversationClient() as any).axiosInstance);
        adapter
          .onGet(/\/Participants/)
          .replyOnce(404, { message: 'not found' })
          .onGet(/\/Participants/)
          .reply(200, {
            participants: [
              {
                id: 'PAcust',
                conversationId: 'conv_pre',
                accountId: 'ACtest123456789',
                type: 'CUSTOMER',
                profileId: 'PFcust',
                addresses: [{ channel: 'VOICE', address: '+15559876543' }],
              },
            ],
          });
        const ws = createMockWebSocket();
        channel.handleWebSocketConnection(ws as never);

        ws._emit('message', setupMessage({ tacConversationId: 'conv_pre' }));
        ws._emit('message', promptMessage);
        await vi.waitFor(() =>
          expect(adapter.history.get.filter(r => /\/Participants/.test(r.url ?? ''))).toHaveLength(
            1
          )
        );
        ws._emit('message', promptMessage);

        await vi.waitFor(() => expect(channel.isConversationActive('conv_pre')).toBe(true));
        expect(listCalls(adapter)).toBe(0);
        adapter.restore();
      });

      it('uses the callee as the caller on an outbound call reusing a text-only conversation', async () => {
        const tac = await createTestTAC(getTestConfig());
        const channel = new VoiceChannel(tac);
        const adapter = new MockAdapter((tac.getConversationClient() as any).axiosInstance);
        adapter.onGet(/\/Participants/).reply(200, {
          participants: [
            {
              id: 'PAsms',
              conversationId: 'conv_pre',
              accountId: 'ACtest123456789',
              type: 'CUSTOMER',
              profileId: 'PFcust',
              addresses: [{ channel: 'SMS', address: '+15559876543' }],
            },
          ],
        });
        const ws = createMockWebSocket();
        channel.handleWebSocketConnection(ws as never);

        ws._emit(
          'message',
          setupMessage(
            { tacConversationId: 'conv_pre' },
            { from: '+15551234567', to: '+15559876543', direction: 'outbound-api' }
          )
        );
        ws._emit('message', promptMessage);

        await vi.waitFor(() => expect(channel.isConversationActive('conv_pre')).toBe(true));
        expect(channel.getConversationSession('conv_pre')!.authorInfo?.address).toBe(
          '+15559876543'
        );
        adapter.restore();
      });

      it('does not register a session when the conversation does not exist', async () => {
        const tac = await createTestTAC(getTestConfig());
        const channel = new VoiceChannel(tac);
        const adapter = new MockAdapter((tac.getConversationClient() as any).axiosInstance);
        adapter.onGet(/\/Participants/).reply(404, { message: 'not found' });
        const ws = createMockWebSocket();
        channel.handleWebSocketConnection(ws as never);

        ws._emit('message', setupMessage({ tacConversationId: 'conv_missing' }));
        ws._emit('message', promptMessage);

        await vi.waitFor(() =>
          expect(adapter.history.get.some(r => /\/Participants/.test(r.url ?? ''))).toBe(true)
        );
        expect(channel.isConversationActive('conv_missing')).toBe(false);
        adapter.restore();
      });
    });

    it('should fall back to from for authorInfo on inbound calls', async () => {
      const tac = await createTestTAC(getTestConfig());
      const channel = new VoiceChannel(tac);
      const mockAdapter = new MockAdapter((tac.getConversationClient() as any).axiosInstance);

      // Mock listConversations and listParticipants for lazy init
      mockAdapter.onGet(/\/v2\/Conversations$/).reply(200, {
        conversations: [{ id: 'CHinbound_lazy1', accountId: 'ACtest123456789', status: 'ACTIVE' }],
      });
      mockAdapter.onGet(/\/Participants/).reply(200, {
        participants: [
          {
            id: 'PAcust2',
            conversationId: 'CHinbound_lazy1',
            accountId: 'ACtest123456789',
            type: 'CUSTOMER',
            profileId: 'PFcust2',
            addresses: [{ channel: 'VOICE', address: '+15559876543' }],
          },
        ],
      });

      const mockWs = createMockWebSocket();
      channel.handleWebSocketConnection(mockWs as never);

      // Send setup message (inbound call — 'from' is the customer)
      mockWs._emit(
        'message',
        Buffer.from(
          JSON.stringify({
            type: 'setup',
            sessionId: 'sess_inbound',
            callSid: 'CA_inbound_lazy',
            from: '+15559876543',
            to: '+15551234567',
            direction: 'inbound',
            callType: 'PSTN',
            callStatus: 'ringing',
            accountSid: 'ACtest123456789',
          })
        )
      );

      // Send prompt to trigger lazy init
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

      // Wait for async lazy init to complete
      await vi.waitFor(() => {
        expect(channel.isConversationActive('CHinbound_lazy1')).toBe(true);
      });

      const session = channel.getConversationSession('CHinbound_lazy1');
      expect(session).toBeDefined();
      expect(session!.authorInfo?.address).toBe('+15559876543');

      mockAdapter.restore();
    });
  });

  describe('VoiceChannel.initiateOutboundConversation', () => {
    // Voice outbound derives the WebSocket URL from voicePublicDomain unless
    // overridden per-call via websocketUrl.
    const getVoiceConfig = () => ({ ...getTestConfig(), voicePublicDomain: 'example.com' });
    let tac: TAC;
    let channel: VoiceChannel;

    beforeEach(async () => {
      failVoicePreCreate();
      tac = await createTestTAC(getVoiceConfig());
      channel = new VoiceChannel(tac);
    });

    it('should place call with TwiML containing conversationConfiguration', async () => {
      mockCallCreate.mockResolvedValue({ sid: 'CA123outbound' });

      const result = await channel.initiateOutboundConversation({
        to: '+15559876543',
        websocketUrl: 'wss://example.com/ws',
        twimlOptions: { welcomeGreeting: 'Hello, this is a call from our AI assistant.' },
      });

      expect(result.callSid).toBe('CA123outbound');

      // Verify Twilio call was created
      expect(mockCallCreate).toHaveBeenCalledWith({
        to: '+15559876543',
        from: '+15551234567',
        twiml: expect.stringContaining('ConversationRelay'),
      });

      // Verify TwiML contains conversationConfiguration
      const twiml = mockCallCreate.mock.calls[0]![0].twiml as string;
      expect(twiml).toContain('conversationConfiguration');
    });

    it('pre-creates the conversation and routes the call to it by id', async () => {
      mockCallCreate.mockResolvedValue({ sid: 'CApre' });
      const create = vi
        .spyOn(tac.getConversationClient()!, 'createOrReuseConversation')
        .mockResolvedValue({ conversation: { id: 'conv_conversation_out' }, reused: false } as any);

      await channel.initiateOutboundConversation({ to: '+15559876543' });

      expect(create).toHaveBeenCalledWith(
        [
          { type: 'CUSTOMER', addresses: [{ channel: 'VOICE', address: '+15559876543' }] },
          { type: 'AI_AGENT', addresses: [{ channel: 'VOICE', address: '+15551234567' }] },
        ],
        undefined,
        { signal: expect.any(AbortSignal) }
      );
      const twiml = mockCallCreate.mock.calls[0]![0].twiml as string;
      expect(twiml).toContain('conversationId="conv_conversation_out"');
      expect(twiml).not.toContain('conversationConfiguration=');
    });

    it('routes to an explicit twimlOptions.conversationId without pre-creating', async () => {
      mockCallCreate.mockResolvedValue({ sid: 'CAexplicit' });
      const create = vi.spyOn(tac.getConversationClient()!, 'createOrReuseConversation');

      await channel.initiateOutboundConversation({
        to: '+15559876543',
        twimlOptions: { conversationId: 'conv_conversation_mine' },
      });

      expect(create).not.toHaveBeenCalled();
      const twiml = mockCallCreate.mock.calls[0]![0].twiml as string;
      expect(twiml).toContain('conversationId="conv_conversation_mine"');
      expect(twiml).not.toContain('conversationConfiguration=');
    });

    it('keeps channel-default customParameters alongside tacConversationId', async () => {
      mockCallCreate.mockResolvedValue({ sid: 'CAparams' });
      vi.spyOn(tac.getConversationClient()!, 'createOrReuseConversation').mockResolvedValue({
        conversation: { id: 'conv_conversation_out' },
        reused: false,
      } as any);
      const defaultsChannel = new VoiceChannel(tac, {
        defaultTwimlOptions: { customParameters: { tenant: 'acme' } },
      });

      await defaultsChannel.initiateOutboundConversation({ to: '+15559876543' });

      const twiml = mockCallCreate.mock.calls[0]![0].twiml as string;
      expect(twiml).toContain('name="tenant" value="acme"');
      expect(twiml).toContain('name="tacConversationId" value="conv_conversation_out"');
    });

    it('still places the call with the configuration when the pre-create fails', async () => {
      mockCallCreate.mockResolvedValue({ sid: 'CAfallback' });
      vi.spyOn(tac.getConversationClient()!, 'createOrReuseConversation').mockRejectedValue(
        new Error('boom')
      );

      await channel.initiateOutboundConversation({ to: '+15559876543' });

      const twiml = mockCallCreate.mock.calls[0]![0].twiml as string;
      expect(twiml).toContain('conversationConfiguration=');
      expect(twiml).not.toContain('conversationId=');
    });

    it('should derive the WebSocket URL from voicePublicDomain when not passed', async () => {
      mockCallCreate.mockResolvedValue({ sid: 'CAderived' });

      await channel.initiateOutboundConversation({ to: '+15559876543' });

      const twiml = mockCallCreate.mock.calls[0]![0].twiml as string;
      expect(twiml).toContain('url="wss://example.com/ws"');
    });

    it('should use twimlOptions.websocketUrl when top-level websocketUrl is absent', async () => {
      mockCallCreate.mockResolvedValue({ sid: 'CAtwimlurl' });

      await channel.initiateOutboundConversation({
        to: '+15559876543',
        twimlOptions: { websocketUrl: 'wss://example.com/ws?agent_session_id=CA1' },
      });

      const twiml = mockCallCreate.mock.calls[0]![0].twiml as string;
      expect(twiml).toContain('url="wss://example.com/ws?agent_session_id=CA1"');
    });

    it('should let top-level websocketUrl win over twimlOptions.websocketUrl', async () => {
      mockCallCreate.mockResolvedValue({ sid: 'CAtoplevel' });

      await channel.initiateOutboundConversation({
        to: '+15559876543',
        websocketUrl: 'wss://top-level.example.com/ws',
        twimlOptions: { websocketUrl: 'wss://twiml-opts.example.com/ws' },
      });

      const twiml = mockCallCreate.mock.calls[0]![0].twiml as string;
      expect(twiml).toContain('url="wss://top-level.example.com/ws"');
      expect(twiml).not.toContain('twiml-opts.example.com');
    });

    it('should apply VoiceChannelConfig.defaultTwimlOptions to outbound TwiML', async () => {
      mockCallCreate.mockResolvedValue({ sid: 'CAchan' });
      const chan = new VoiceChannel(tac, {
        defaultTwimlOptions: { voice: 'en-US-Journey-D', interruptible: 'speech' },
      });

      await chan.initiateOutboundConversation({
        to: '+15559876543',
        websocketUrl: 'wss://example.com/ws',
      });

      const twiml = mockCallCreate.mock.calls[0]![0].twiml as string;
      expect(twiml).toContain('voice="en-US-Journey-D"');
      expect(twiml).toContain('interruptible="speech"');
    });

    it('should let per-call twimlOptions win over channel defaults', async () => {
      mockCallCreate.mockResolvedValue({ sid: 'CApercall' });
      const chan = new VoiceChannel(tac, {
        defaultTwimlOptions: { voice: 'en-US-Journey-D' },
      });

      await chan.initiateOutboundConversation({
        to: '+15559876543',
        websocketUrl: 'wss://example.com/ws',
        twimlOptions: { voice: 'es-MX-Neural2-A' },
      });

      const twiml = mockCallCreate.mock.calls[0]![0].twiml as string;
      expect(twiml).toContain('voice="es-MX-Neural2-A"');
      expect(twiml).not.toContain('en-US-Journey-D');
    });

    it('should use the Studio handoff URL for action when no override', async () => {
      mockCallCreate.mockResolvedValue({ sid: 'CAstudio' });
      const flowSid = 'FW' + 'a'.repeat(32);
      const studioTac = await createTestTAC({ ...getVoiceConfig(), studioHandoffFlowSid: flowSid });
      const chan = new VoiceChannel(studioTac);

      await chan.initiateOutboundConversation({
        to: '+15559876543',
        websocketUrl: 'wss://example.com/ws',
      });

      const twiml = mockCallCreate.mock.calls[0]![0].twiml as string;
      expect(twiml).toContain(`Flows/${flowSid}`);
    });

    it('should throw when calls.create fails', async () => {
      mockCallCreate.mockRejectedValue(new Error('Call placement failed'));

      await expect(
        channel.initiateOutboundConversation({
          to: '+15559876543',
          websocketUrl: 'wss://example.com/ws',
        })
      ).rejects.toThrow('Call placement failed');
    });

    it('should validate required options', async () => {
      await expect(
        channel.initiateOutboundConversation({
          to: '',
          websocketUrl: 'wss://example.com/ws',
        })
      ).rejects.toThrow();
    });

    it('should reject removed flat fields like welcomeGreeting', async () => {
      await expect(
        channel.initiateOutboundConversation({
          to: '+15559876543',
          // @ts-expect-error removed flat field — must go on twimlOptions now
          welcomeGreeting: 'Hi!',
        })
      ).rejects.toThrow();
    });

    it('places the call from a configured `from` when provided', async () => {
      const multiTac = await createTestTAC({
        ...getVoiceConfig(),
        phoneNumbers: ['+15551234567', '+14440000000'],
      });
      const multiChannel = new VoiceChannel(multiTac);
      mockCallCreate.mockResolvedValue({ sid: 'CAfrom' });

      await multiChannel.initiateOutboundConversation({ to: '+15559876543', from: '+14440000000' });

      expect(mockCallCreate.mock.calls[0]![0].from).toBe('+14440000000');
    });

    it('defaults the caller ID to config.phoneNumber when `from` is omitted', async () => {
      mockCallCreate.mockResolvedValue({ sid: 'CAdefault' });

      await channel.initiateOutboundConversation({ to: '+15559876543' });

      expect(mockCallCreate.mock.calls[0]![0].from).toBe('+15551234567');
    });

    it('rejects a `from` that is not a configured voice sender', async () => {
      await expect(
        channel.initiateOutboundConversation({ to: '+15559876543', from: '+19998887777' })
      ).rejects.toThrow(/is not a configured voice sender/);
    });
  });

  // =============================================================================
  // Calls API passthrough (callOptions) + call-event callback auto-wiring
  // =============================================================================

  describe('VoiceChannel callOptions', () => {
    const getVoiceConfig = () => ({ ...getTestConfig(), voicePublicDomain: 'example.com' });

    beforeEach(() => {
      failVoicePreCreate();
    });

    /** Place a call and return the arguments handed to calls.create. */
    const placeCall = async (
      channel: VoiceChannel,
      options: Parameters<VoiceChannel['initiateOutboundConversation']>[0]
    ): Promise<Record<string, unknown>> => {
      mockCallCreate.mockResolvedValue({ sid: 'CAxyz' });
      await channel.initiateOutboundConversation(options);
      return mockCallCreate.mock.calls[0]![0] as Record<string, unknown>;
    };

    const noopHandler = () => Promise.resolve();

    it('forwards typed callOptions to calls.create', async () => {
      // No voicePublicDomain → no auto-wiring in the way.
      const channel = new VoiceChannel(await createTestTAC(getTestConfig()));

      const params = await placeCall(channel, {
        to: '+15559876543',
        websocketUrl: 'wss://example.com/ws',
        callOptions: { machineDetection: 'Enable', asyncAmd: true, timeout: 20 },
      });

      expect(params.machineDetection).toBe('Enable');
      expect(params.timeout).toBe(20);
    });

    it('forwards Calls API params TAC does not type explicitly', async () => {
      const channel = new VoiceChannel(await createTestTAC(getTestConfig()));

      const params = await placeCall(channel, {
        to: '+15559876543',
        websocketUrl: 'wss://example.com/ws',
        callOptions: { sipAuthUsername: 'alice', byoc: 'BYxxx' },
      });

      expect(params.sipAuthUsername).toBe('alice');
      expect(params.byoc).toBe('BYxxx');
    });

    it('rejects params the Twilio SDK does not accept', () => {
      // The Node SDK builds its request body from an explicit whitelist, so a
      // typo would otherwise be silently dropped rather than erroring.
      expect(() =>
        // @ts-expect-error typo'd machineDetection
        CallOptionsSchema.parse({ machineDetecton: 'Enable' })
      ).toThrow(/does not accept/);
    });

    it('accepts every real calls.create param', () => {
      // The pinned param list is checked against the SDK type at typecheck time
      // by _CallsCreateDriftGuards; this pins the runtime half.
      expect(() =>
        CallOptionsSchema.parse({
          callerId: '+15551234567',
          sendDigits: '1234',
          trim: 'trim-silence',
          timeLimit: 3600,
          callReason: 'support',
          recordingChannels: 'dual',
        })
      ).not.toThrow();
    });

    it('serializes asyncAmd as a string and record as a boolean', async () => {
      // Twilio's SDK types asyncAmd as a string, unlike record.
      const channel = new VoiceChannel(await createTestTAC(getTestConfig()));

      const params = await placeCall(channel, {
        to: '+15559876543',
        websocketUrl: 'wss://example.com/ws',
        callOptions: { machineDetection: 'Enable', asyncAmd: true, record: true },
      });

      expect(params.asyncAmd).toBe('true');
      expect(params.record).toBe(true);
    });

    it.each(['to', 'from', 'twiml', 'url', 'applicationSid'])(
      'rejects the TAC-owned param %s',
      reserved => {
        expect(() => CallOptionsSchema.parse({ [reserved]: 'x' })).toThrow(/TAC-owned/);
      }
    );

    it.each([
      [{ asyncAmd: true }, 'detection never runs'],
      [{ machineDetection: 'Enable' }, 'AnsweredBy goes nowhere inline TwiML can read'],
    ])('rejects %o because AMD needs both flags', amdOptions => {
      expect(() => CallOptionsSchema.parse(amdOptions)).toThrow(/requires both/);
    });

    it.each(['false', 'FALSE', ' false '])(
      'treats the string asyncAmd=%s as off, not as a truthy string',
      asyncAmd => {
        // Twilio's API types asyncAmd as a string, and Boolean('false') is true —
        // a truthiness test would wave this through and deliver no AMD event.
        expect(() => CallOptionsSchema.parse({ machineDetection: 'Enable', asyncAmd })).toThrow(
          /requires both/
        );
      }
    );

    it('accepts the string asyncAmd=true alongside machineDetection', () => {
      expect(() =>
        CallOptionsSchema.parse({ machineDetection: 'Enable', asyncAmd: 'true' })
      ).not.toThrow();
    });

    it('advertises no callback URL when no handler is registered', async () => {
      // Otherwise TAC would point Twilio at a 404 (error 11200) on every call.
      const channel = new VoiceChannel(await createTestTAC(getVoiceConfig()));

      const params = await placeCall(channel, {
        to: '+15559876543',
        websocketUrl: 'wss://example.com/ws',
      });

      expect(params.statusCallback).toBeUndefined();
      expect(params.asyncAmdStatusCallback).toBeUndefined();
      expect(params.recordingStatusCallback).toBeUndefined();
    });

    it('wires only the callback whose handler is registered', async () => {
      const channel = new VoiceChannel(await createTestTAC(getVoiceConfig()));
      channel.onAmd(noopHandler);

      const params = await placeCall(channel, {
        to: '+15559876543',
        websocketUrl: 'wss://example.com/ws',
        callOptions: { machineDetection: 'Enable', asyncAmd: true },
      });

      expect(params.asyncAmdStatusCallback).toBe('https://example.com/twilio/call-events/amd');
      expect(params.statusCallback).toBeUndefined();
      expect(params.recordingStatusCallback).toBeUndefined();
    });

    it('wires all three callbacks when all handlers are registered', async () => {
      const channel = new VoiceChannel(await createTestTAC(getVoiceConfig()));
      channel.onCallStatus(noopHandler);
      channel.onAmd(noopHandler);
      channel.onRecording(noopHandler);

      const params = await placeCall(channel, {
        to: '+15559876543',
        websocketUrl: 'wss://example.com/ws',
        callOptions: { machineDetection: 'Enable', asyncAmd: true, record: true },
      });

      expect(params.statusCallback).toBe('https://example.com/twilio/call-events/status');
      expect(params.asyncAmdStatusCallback).toBe('https://example.com/twilio/call-events/amd');
      expect(params.recordingStatusCallback).toBe(
        'https://example.com/twilio/call-events/recording'
      );
    });

    it('lets an explicit callback URL win over auto-wiring', async () => {
      const channel = new VoiceChannel(await createTestTAC(getVoiceConfig()));
      channel.onCallStatus(noopHandler);

      const params = await placeCall(channel, {
        to: '+15559876543',
        websocketUrl: 'wss://example.com/ws',
        callOptions: { statusCallback: 'https://other.example/cb' },
      });

      expect(params.statusCallback).toBe('https://other.example/cb');
    });

    it('advertises no callback URL without a public domain', async () => {
      const channel = new VoiceChannel(await createTestTAC(getTestConfig()));
      channel.onCallStatus(noopHandler);

      const params = await placeCall(channel, {
        to: '+15559876543',
        websocketUrl: 'wss://example.com/ws',
      });

      expect(params.statusCallback).toBeUndefined();
    });

    it('normalizes a trailing slash on voiceCallEventPath', async () => {
      const channel = new VoiceChannel(
        await createTestTAC({ ...getVoiceConfig(), voiceCallEventPath: '/hooks/calls/' })
      );
      channel.onCallStatus(noopHandler);

      const params = await placeCall(channel, {
        to: '+15559876543',
        websocketUrl: 'wss://example.com/ws',
      });

      expect(params.statusCallback).toBe('https://example.com/hooks/calls/status');
    });
  });

  // Channel-wide CallOptions layer, mirroring defaultTwimlOptions. This is how a
  // custom server or non-default routes supply their own callback URLs.
  describe('VoiceChannel defaultCallOptions', () => {
    const getVoiceConfig = () => ({ ...getTestConfig(), voicePublicDomain: 'example.com' });

    beforeEach(() => {
      failVoicePreCreate();
    });

    const makeChannel = async (defaultCallOptions: CallOptions): Promise<VoiceChannel> =>
      new VoiceChannel(await createTestTAC(getVoiceConfig()), { defaultCallOptions });

    const place = async (
      channel: VoiceChannel,
      callOptions?: CallOptions
    ): Promise<Record<string, unknown>> => {
      mockCallCreate.mockResolvedValue({ sid: 'CAxyz' });
      await channel.initiateOutboundConversation({
        to: '+15559876543',
        websocketUrl: 'wss://example.com/ws',
        ...(callOptions ? { callOptions } : {}),
      });
      return mockCallCreate.mock.calls[0]![0] as Record<string, unknown>;
    };

    it('applies to every call', async () => {
      const params = await place(await makeChannel({ timeout: 45 }));
      expect(params.timeout).toBe(45);
    });

    it('lets a configured URL beat the derived default', async () => {
      // The custom-server case: TAC isn't serving /twilio/call-events/amd.
      const channel = await makeChannel({
        machineDetection: 'Enable',
        asyncAmd: true,
        asyncAmdStatusCallback: 'https://my-express-app.com/amd-hook',
      });
      channel.onAmd(() => Promise.resolve());

      const params = await place(channel);
      expect(params.asyncAmdStatusCallback).toBe('https://my-express-app.com/amd-hook');
    });

    it('lets per-call options beat channel-wide ones', async () => {
      const params = await place(await makeChannel({ timeout: 45 }), { timeout: 10 });
      expect(params.timeout).toBe(10);
    });

    it('falls through for fields the per-call layer leaves unset', async () => {
      // Per-field merge: setting timeout doesn't drop the channel's record flag.
      const params = await place(await makeChannel({ record: true, timeout: 45 }), { timeout: 10 });
      expect(params.timeout).toBe(10);
      expect(params.record).toBe(true);
    });

    it('validates channel-wide options even with no per-call layer', async () => {
      // VoiceChannelConfig is a plain interface, so defaultCallOptions gets no
      // runtime validation until it's used to place a call.
      await expect(place(await makeChannel({ machineDetection: 'Enable' }))).rejects.toThrow(
        /requires both/
      );
    });

    it('lets a call disable AMD by clearing both flags', async () => {
      const params = await place(
        await makeChannel({ machineDetection: 'Enable', asyncAmd: true }),
        {
          machineDetection: undefined,
          asyncAmd: undefined,
        }
      );
      expect(params.machineDetection).toBeUndefined();
      expect(params.asyncAmd).toBeUndefined();
    });

    it('revalidates the merged result', async () => {
      // Clearing only one flag leaves the other from the channel default — an
      // invalid combination reachable only by layering.
      await expect(
        place(await makeChannel({ machineDetection: 'Enable', asyncAmd: true }), {
          machineDetection: undefined,
        })
      ).rejects.toThrow(/requires both/);
    });

    it('merges untyped params too', async () => {
      const params = await place(await makeChannel({ byoc: 'BYdefault' }), {
        sipAuthUsername: 'alice',
      });
      expect(params.byoc).toBe('BYdefault');
      expect(params.sipAuthUsername).toBe('alice');
    });
  });

  // =============================================================================
  // RCS outbound
  // =============================================================================

  describe('RCSChannel.initiateOutboundConversation', () => {
    const getRcsConfig = () => ({
      ...getTestConfig(),
      rcsSenderId: 'rcs:my_agent',
    });

    const mockRcsOutbound = (
      adapter: MockAdapter,
      convId: string,
      opts?: {
        toAddress?: string;
        fromAddress?: string;
        customerParticipantId?: string;
        agentParticipantId?: string;
      }
    ) => {
      const to = opts?.toAddress ?? 'rcs:+15559876543';
      const from = opts?.fromAddress ?? 'rcs:my_agent';
      const custId = opts?.customerParticipantId ?? 'PArcs_cust';
      const agentId = opts?.agentParticipantId ?? 'PArcs_agent';

      adapter.onPost(/\/v2\/Conversations$/).reply(200, {
        id: convId,
        accountId: 'ACtest123456789',
        status: 'ACTIVE',
      });

      adapter.onGet(/\/Participants$/).reply(200, {
        participants: [
          {
            id: custId,
            conversationId: convId,
            accountId: 'ACtest123456789',
            type: 'CUSTOMER',
            addresses: [{ channel: 'RCS', address: to }],
          },
          {
            id: agentId,
            conversationId: convId,
            accountId: 'ACtest123456789',
            type: 'AI_AGENT',
            addresses: [{ channel: 'RCS', address: from }],
          },
        ],
      });

      adapter.onPost(/\/Actions$/).reply(202, {
        id: `ACT_${convId}`,
        type: 'SEND_MESSAGE',
        status: 'PENDING',
        conversationId: convId,
        createdAt: '2024-01-01T00:00:00Z',
      });
    };

    let tac: TAC;
    let channel: RCSChannel;
    let mockAdapter: MockAdapter;

    beforeEach(async () => {
      tac = await createTestTAC(getRcsConfig());
      channel = new RCSChannel(tac);
      mockAdapter = new MockAdapter((tac.getConversationClient() as any).axiosInstance);
    });

    afterEach(() => {
      mockAdapter?.restore();
    });

    it('should create conversation and send initial RCS message', async () => {
      mockRcsOutbound(mockAdapter, 'CHrcs_out');

      const result = await channel.initiateOutboundConversation({
        to: 'rcs:+15559876543',
        message: 'Hello from RCS!',
      });

      expect(result.conversationId).toBe('CHrcs_out');
      expect(result.session.channel).toBe('rcs');
      expect(result.session.metadata?.direction).toBe('outbound');
      expect(result.session.authorInfo?.address).toBe('rcs:+15559876543');
      expect(result.session.aiAgentInfo?.address).toBe('rcs:my_agent');
      expect(result.session.aiAgentInfo?.participantId).toBe('PArcs_agent');
    });

    it('should pass RCS participants in createConversation body', async () => {
      let capturedBody: unknown;
      mockAdapter.onPost(/\/v2\/Conversations$/).reply(config => {
        capturedBody = typeof config.data === 'string' ? JSON.parse(config.data) : config.data;
        return [200, { id: 'CHrcs_inline', accountId: 'ACtest123456789', status: 'ACTIVE' }];
      });

      mockAdapter.onGet(/\/Participants$/).reply(200, {
        participants: [
          {
            id: 'PArcs_cust_inline',
            conversationId: 'CHrcs_inline',
            accountId: 'ACtest123456789',
            type: 'CUSTOMER',
            addresses: [{ channel: 'RCS', address: 'rcs:+15559876543' }],
          },
          {
            id: 'PArcs_agent_inline',
            conversationId: 'CHrcs_inline',
            accountId: 'ACtest123456789',
            type: 'AI_AGENT',
            addresses: [{ channel: 'RCS', address: 'rcs:my_agent' }],
          },
        ],
      });

      mockAdapter.onPost(/\/Actions$/).reply(202, {
        id: 'ACT_rcs_inline',
        type: 'SEND_MESSAGE',
        status: 'PENDING',
        conversationId: 'CHrcs_inline',
        createdAt: '2024-01-01T00:00:00Z',
      });

      await channel.initiateOutboundConversation({
        to: 'rcs:+15559876543',
        message: 'Test RCS participants',
      });

      expect(capturedBody).toMatchObject({
        participants: [
          { type: 'CUSTOMER', addresses: [{ channel: 'RCS', address: 'rcs:+15559876543' }] },
          { type: 'AI_AGENT', addresses: [{ channel: 'RCS', address: 'rcs:my_agent' }] },
        ],
      });
    });

    it('should throw if rcsSenderId is not configured', async () => {
      // Construct a TAC without rcsSenderId
      const { rcsSenderId: _omitted, ...configWithoutSender } = getRcsConfig();
      const tacWithoutSender = await createTestTAC(configWithoutSender);

      // Instantiating RCSChannel itself throws — which is what we want users to see
      expect(() => new RCSChannel(tacWithoutSender)).toThrow(/rcsSenderId\(s\) is required/);
    });
  });
});

describe('VoiceTwiMLOptions provider-agnostic base', () => {
  it('accepts a base VoiceTwiMLOptions where a provider-specific one is expected', () => {
    const parsed = VoiceTwiMLOptionsSchema.parse({ websocketUrl: 'wss://example.test/ws' });
    expect(parsed.websocketUrl).toBe('wss://example.test/ws');
  });

  it('keeps ConversationRelay-only fields on the ConversationRelay subtype', () => {
    const parsed = VoiceTwiMLOptionsConversationRelaySchema.parse({
      welcomeGreeting: 'Hi there',
      websocketUrl: 'wss://example.test/ws',
    });
    expect(parsed.welcomeGreeting).toBe('Hi there');
  });
});
