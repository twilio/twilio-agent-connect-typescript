import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  SMSChannel,
  WhatsAppChannel,
  RCSChannel,
  TAC,
  TACConfig,
  ConversationClient,
} from '@twilio/tac-core';
import type { ConversationParticipant, ConversationSession } from '@twilio/tac-core';
import MockAdapter from 'axios-mock-adapter';
import type axios from 'axios';

/**
 * Inbound SMS and WhatsApp through the Conversations v1 bridge.
 *
 * The bridge sends the first inbound message with no recipients, so the agent
 * address the customer texted has to come from the v1 conversation's
 * participants (`messaging_binding.proxy_address`). Later messages name the
 * agent participant as a recipient; TAC must reuse that participant rather
 * than add a second AI_AGENT.
 */
describe('Bridged inbound agent address', () => {
  const AGENT_A = '+15550000001';
  const AGENT_B = '+15550000002';
  const CUSTOMER = '+15550000100';
  const CONFIG_ID = 'conv_configuration_01kbjqhn79f0fvwfsxqzd5nqhd';
  const SERVICE_ID = 'IS00000000000000000000000000000000';
  const V1_CONVERSATION = 'CH00000000000000000000000000000000';
  const CONV_ID = 'conv_conversation_00000000000000000000000000';
  const V1_PARTICIPANTS_URL = `/v1/Services/${SERVICE_ID}/Conversations/${V1_CONVERSATION}/Participants`;
  const PARTICIPANTS_URL = `/v2/Conversations/${CONV_ID}/Participants`;

  const config = (): TACConfig =>
    new TACConfig({
      accountSid: 'ACtest',
      authToken: 't',
      apiKey: 'SK',
      apiSecret: 's',
      phoneNumbers: [AGENT_A, AGENT_B],
      whatsappNumbers: [`whatsapp:${AGENT_A}`, `whatsapp:${AGENT_B}`],
      rcsSenderIds: ['rcs:agent_a', 'rcs:agent_b'],
      conversationConfigurationId: CONFIG_ID,
    });

  const participant = (
    id: string,
    type: ConversationParticipant['type'],
    address: string,
    channel: 'SMS' | 'WHATSAPP' | 'RCS' = 'SMS'
  ): ConversationParticipant => ({
    id,
    accountId: 'ACtest',
    conversationId: CONV_ID,
    type,
    addresses: [{ channel, address }],
  });

  const customer = (): ConversationParticipant => participant('PA_cust', 'CUSTOMER', CUSTOMER);

  const v1Participants = (proxyAddress: string, customerAddress: string = CUSTOMER) => ({
    participants: [
      { sid: 'MB_agent', identity: proxyAddress, messaging_binding: null },
      {
        sid: 'MB_cust',
        identity: null,
        messaging_binding: { type: 'sms', address: customerAddress, proxy_address: proxyAddress },
      },
    ],
    meta: { next_page_url: null },
  });

  const inbound = (options: {
    channelId?: string;
    recipients?: Array<{ address: string; participantId: string }>;
    channel?: 'SMS' | 'WHATSAPP' | 'RCS';
    author?: string;
  }) => ({
    eventType: 'COMMUNICATION_CREATED',
    data: {
      id: 'comms_1',
      conversationId: CONV_ID,
      ...(options.channelId ? { channelId: options.channelId } : {}),
      content: { type: 'TEXT', text: 'hello' },
      author: {
        address: options.author ?? CUSTOMER,
        channel: options.channel ?? 'SMS',
        participantId: 'PA_cust',
      },
      recipients: (options.recipients ?? []).map(r => ({
        channel: options.channel ?? 'SMS',
        ...r,
      })),
    },
  });

  let tac: TAC;
  let channel: SMSChannel;
  let http: MockAdapter;
  let sessions: ConversationSession[];
  let errors: Array<{ error: Error; context?: Record<string, unknown> }>;

  const createTac = async (bridgeServiceId?: string): Promise<void> => {
    vi.spyOn(ConversationClient.prototype, 'getConfiguration').mockResolvedValue({
      id: CONFIG_ID,
      description: 'test config',
      conversationGroupingType: 'GROUP_BY_PARTICIPANT_ADDRESSES',
      memoryStoreId: 'mem_service_01kbjqhhdpft0tbp21jt4ktbxg',
      ...(bridgeServiceId ? { conversationsV1Bridge: { serviceId: bridgeServiceId } } : {}),
    });
    tac = await TAC.create({ config: config() });
    channel = new SMSChannel(tac);
    http = new MockAdapter(
      (tac.getConversationClient() as unknown as { axiosInstance: typeof axios }).axiosInstance
    );
    sessions = [];
    errors = [];
    channel.on('messageReceived', data => sessions.push(data.session));
    channel.on('error', data => errors.push(data));
  };

  const posts = () => http.history.post!.filter(r => r.url === PARTICIPANTS_URL);
  const puts = () => http.history.put!;
  const v1Gets = () => http.history.get!.filter(r => r.url?.startsWith('/v1/'));

  beforeEach(async () => {
    await createTac(SERVICE_ID);
  });

  afterEach(() => {
    http.restore();
    vi.restoreAllMocks();
  });

  it('reads conversationsV1Bridge.serviceId from the configuration', () => {
    expect(tac.getConversationsV1BridgeServiceId()).toBe(SERVICE_ID);
  });

  it('adds the agent at the v1 proxy address on a bridged first message with no recipients', async () => {
    http.onGet(PARTICIPANTS_URL).reply(200, { participants: [customer()] });
    http.onGet(V1_PARTICIPANTS_URL).reply(200, v1Participants(AGENT_B));
    http.onPost(PARTICIPANTS_URL).reply(201, participant('PA_agent', 'AI_AGENT', AGENT_B));

    await channel.processWebhook(inbound({ channelId: V1_CONVERSATION }));

    expect(v1Gets()).toHaveLength(1);
    expect(posts()).toHaveLength(1);
    expect(JSON.parse(posts()[0]!.data as string).addresses).toEqual([
      { channel: 'SMS', address: AGENT_B },
    ]);
    expect(sessions[0]?.aiAgentInfo).toEqual({ address: AGENT_B, participantId: 'PA_agent' });
  });

  it('falls back to the default number when the v1 lookup fails', async () => {
    http.onGet(PARTICIPANTS_URL).reply(200, { participants: [customer()] });
    http.onGet(V1_PARTICIPANTS_URL).reply(403, { message: 'forbidden' });
    http.onPost(PARTICIPANTS_URL).reply(201, participant('PA_agent', 'AI_AGENT', AGENT_A));

    await channel.processWebhook(inbound({ channelId: V1_CONVERSATION }));

    expect(JSON.parse(posts()[0]!.data as string).addresses).toEqual([
      { channel: 'SMS', address: AGENT_A },
    ]);
    expect(sessions[0]?.aiAgentInfo?.address).toBe(AGENT_A);
  });

  it('drops the message when the v1 proxy address is not a configured number', async () => {
    http.onGet(PARTICIPANTS_URL).reply(200, { participants: [customer()] });
    http.onGet(V1_PARTICIPANTS_URL).reply(200, v1Participants('+15550000999'));

    await channel.processWebhook(inbound({ channelId: V1_CONVERSATION }));

    expect(sessions).toHaveLength(0);
    expect(posts()).toHaveLength(0);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.error.name).toBe('UnconfiguredAgentAddressError');
    expect(errors[0]!.context).toMatchObject({ dropped_inbound: true, channel: 'SMS' });
    expect(errors[0]!.context?.recipients).toHaveLength(1);
    expect(JSON.stringify(errors[0]!.context)).not.toContain('+15550000999');
  });

  it('falls back when no v1 participant holds the author address', async () => {
    http.onGet(PARTICIPANTS_URL).reply(200, { participants: [customer()] });
    http.onGet(V1_PARTICIPANTS_URL).reply(200, v1Participants(AGENT_B, '+15550000199'));
    http.onPost(PARTICIPANTS_URL).reply(201, participant('PA_agent', 'AI_AGENT', AGENT_A));

    await channel.processWebhook(inbound({ channelId: V1_CONVERSATION }));

    expect(errors).toHaveLength(0);
    expect(sessions[0]?.aiAgentInfo?.address).toBe(AGENT_A);
  });

  it('after a failed lookup, corrects the agent on the next message instead of adding a second one', async () => {
    const agentAtA = participant('PA_agent', 'AI_AGENT', AGENT_A);
    http.onGet(PARTICIPANTS_URL).reply(200, { participants: [customer(), agentAtA] });
    http
      .onPut(`${PARTICIPANTS_URL}/PA_agent`)
      .reply(200, participant('PA_agent', 'AI_AGENT', AGENT_B));

    await channel.processWebhook(
      inbound({
        channelId: V1_CONVERSATION,
        recipients: [{ address: AGENT_B, participantId: 'PA_agent' }],
      })
    );

    expect(posts()).toHaveLength(0);
    expect(v1Gets()).toHaveLength(0);
    expect(puts()).toHaveLength(1);
    expect(JSON.parse(puts()[0]!.data as string)).toMatchObject({
      type: 'AI_AGENT',
      addresses: [{ channel: 'SMS', address: AGENT_B }],
    });
    expect(sessions[0]?.aiAgentInfo).toEqual({ address: AGENT_B, participantId: 'PA_agent' });
  });

  it('does not move an AI_AGENT recipient on a conversation that is not bridged', async () => {
    const agentAtA = participant('PA_agent', 'AI_AGENT', AGENT_A);
    http.onGet(PARTICIPANTS_URL).reply(200, { participants: [customer(), agentAtA] });
    http.onPost(PARTICIPANTS_URL).reply(201, participant('PA_agent2', 'AI_AGENT', AGENT_B));

    await channel.processWebhook(
      inbound({ recipients: [{ address: AGENT_B, participantId: 'PA_agent' }] })
    );

    expect(puts()).toHaveLength(0);
    expect(posts()).toHaveLength(1);
    expect(sessions[0]?.aiAgentInfo).toEqual({ address: AGENT_B, participantId: 'PA_agent2' });
  });

  it('does not move an AI_AGENT recipient when the configuration has no bridge', async () => {
    await createTac(undefined);
    const agentAtA = participant('PA_agent', 'AI_AGENT', AGENT_A);
    http.onGet(PARTICIPANTS_URL).reply(200, { participants: [customer(), agentAtA] });
    http.onPost(PARTICIPANTS_URL).reply(201, participant('PA_agent2', 'AI_AGENT', AGENT_B));

    await channel.processWebhook(
      inbound({
        channelId: V1_CONVERSATION,
        recipients: [{ address: AGENT_B, participantId: 'PA_agent' }],
      })
    );

    expect(puts()).toHaveLength(0);
    expect(posts()).toHaveLength(1);
  });

  it('still answers from the reused agent when correcting its address fails', async () => {
    const agentAtA = participant('PA_agent', 'AI_AGENT', AGENT_A);
    http.onGet(PARTICIPANTS_URL).reply(200, { participants: [customer(), agentAtA] });
    http.onPut(`${PARTICIPANTS_URL}/PA_agent`).reply(409, {});

    await channel.processWebhook(
      inbound({
        channelId: V1_CONVERSATION,
        recipients: [{ address: AGENT_B, participantId: 'PA_agent' }],
      })
    );

    expect(posts()).toHaveLength(0);
    expect(sessions[0]?.aiAgentInfo).toEqual({ address: AGENT_B, participantId: 'PA_agent' });
  });

  describe('non-bridged path is unchanged', () => {
    it('does not call the v1 API when the recipient is present and owned', async () => {
      const agentAtB = participant('PA_agent', 'AI_AGENT', AGENT_B);
      http.onGet(PARTICIPANTS_URL).reply(200, { participants: [customer(), agentAtB] });

      await channel.processWebhook(
        inbound({
          channelId: V1_CONVERSATION,
          recipients: [{ address: AGENT_B, participantId: 'PA_agent' }],
        })
      );

      expect(v1Gets()).toHaveLength(0);
      expect(posts()).toHaveLength(0);
      expect(puts()).toHaveLength(0);
      expect(sessions[0]?.aiAgentInfo).toEqual({ address: AGENT_B, participantId: 'PA_agent' });
    });

    it('does not call the v1 API when channelId is not a v1 conversation', async () => {
      http.onGet(PARTICIPANTS_URL).reply(200, { participants: [customer()] });
      http.onPost(PARTICIPANTS_URL).reply(201, participant('PA_agent', 'AI_AGENT', AGENT_A));

      await channel.processWebhook(inbound({}));

      expect(v1Gets()).toHaveLength(0);
      expect(sessions[0]?.aiAgentInfo?.address).toBe(AGENT_A);
    });

    it('does not call the v1 API when the configuration has no bridge', async () => {
      await createTac(undefined);
      http.onGet(PARTICIPANTS_URL).reply(200, { participants: [customer()] });
      http.onPost(PARTICIPANTS_URL).reply(201, participant('PA_agent', 'AI_AGENT', AGENT_A));

      await channel.processWebhook(inbound({ channelId: V1_CONVERSATION }));

      expect(v1Gets()).toHaveLength(0);
      expect(sessions[0]?.aiAgentInfo?.address).toBe(AGENT_A);
    });

    it('adds a new agent when the recipient participant is not an agent', async () => {
      const agentAtA = participant('PA_agent', 'AI_AGENT', AGENT_A);
      http.onGet(PARTICIPANTS_URL).reply(200, { participants: [customer(), agentAtA] });
      http.onPost(PARTICIPANTS_URL).reply(201, participant('PA_agent2', 'AI_AGENT', AGENT_B));

      await channel.processWebhook(
        inbound({
          channelId: V1_CONVERSATION,
          recipients: [{ address: AGENT_B, participantId: 'PA_cust' }],
        })
      );

      expect(puts()).toHaveLength(0);
      expect(posts()).toHaveLength(1);
      expect(sessions[0]?.aiAgentInfo).toEqual({ address: AGENT_B, participantId: 'PA_agent2' });
    });
  });

  describe('other channels', () => {
    const WA_B = `whatsapp:${AGENT_B}`;
    const WA_CUSTOMER = `whatsapp:${CUSTOMER}`;

    it('WhatsApp: adds the agent at the v1 proxy address on a bridged first message', async () => {
      const wa = new WhatsAppChannel(tac);
      const waSessions: ConversationSession[] = [];
      wa.on('messageReceived', data => waSessions.push(data.session));
      http.onGet(PARTICIPANTS_URL).reply(200, {
        participants: [participant('PA_cust', 'CUSTOMER', WA_CUSTOMER, 'WHATSAPP')],
      });
      http.onGet(V1_PARTICIPANTS_URL).reply(200, v1Participants(WA_B, WA_CUSTOMER));
      http
        .onPost(PARTICIPANTS_URL)
        .reply(201, participant('PA_agent', 'AI_AGENT', WA_B, 'WHATSAPP'));

      await wa.processWebhook(
        inbound({ channelId: V1_CONVERSATION, channel: 'WHATSAPP', author: WA_CUSTOMER })
      );

      expect(v1Gets()).toHaveLength(1);
      expect(JSON.parse(posts()[0]!.data as string).addresses).toEqual([
        { channel: 'WHATSAPP', address: WA_B },
      ]);
      expect(waSessions[0]?.aiAgentInfo).toEqual({ address: WA_B, participantId: 'PA_agent' });
    });

    it('WhatsApp: drops the message when the v1 proxy address is not configured', async () => {
      const wa = new WhatsAppChannel(tac);
      const waErrors: Array<{ error: Error; context?: Record<string, unknown> }> = [];
      wa.on('error', data => waErrors.push(data));
      http.onGet(PARTICIPANTS_URL).reply(200, {
        participants: [participant('PA_cust', 'CUSTOMER', WA_CUSTOMER, 'WHATSAPP')],
      });
      http
        .onGet(V1_PARTICIPANTS_URL)
        .reply(200, v1Participants('whatsapp:+15550000999', WA_CUSTOMER));

      await wa.processWebhook(
        inbound({ channelId: V1_CONVERSATION, channel: 'WHATSAPP', author: WA_CUSTOMER })
      );

      expect(posts()).toHaveLength(0);
      expect(waErrors[0]?.error.name).toBe('UnconfiguredAgentAddressError');
    });

    it('RCS: never calls the v1 API and falls back to the default sender', async () => {
      const rcs = new RCSChannel(tac);
      const rcsSessions: ConversationSession[] = [];
      rcs.on('messageReceived', data => rcsSessions.push(data.session));
      http.onGet(PARTICIPANTS_URL).reply(200, {
        participants: [participant('PA_cust', 'CUSTOMER', 'rcs:+15550000100', 'RCS')],
      });
      http
        .onPost(PARTICIPANTS_URL)
        .reply(201, participant('PA_agent', 'AI_AGENT', 'rcs:agent_a', 'RCS'));

      await rcs.processWebhook(
        inbound({ channelId: V1_CONVERSATION, channel: 'RCS', author: 'rcs:+15550000100' })
      );

      expect(v1Gets()).toHaveLength(0);
      expect(rcsSessions[0]?.aiAgentInfo?.address).toBe('rcs:agent_a');
    });
  });
});
