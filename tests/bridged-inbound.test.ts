import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SMSChannel, TAC, TACConfig, ConversationClient } from '@twilio/tac-core';
import type { ConversationParticipant, ConversationSession } from '@twilio/tac-core';
import MockAdapter from 'axios-mock-adapter';
import type axios from 'axios';

/**
 * Inbound SMS through the Conversations v1 bridge.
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
      conversationConfigurationId: CONFIG_ID,
    });

  const participant = (
    id: string,
    type: ConversationParticipant['type'],
    address: string
  ): ConversationParticipant => ({
    id,
    accountId: 'ACtest',
    conversationId: CONV_ID,
    type,
    addresses: [{ channel: 'SMS', address }],
  });

  const customer = (): ConversationParticipant => participant('PA_cust', 'CUSTOMER', CUSTOMER);

  const v1Participants = (proxyAddress: string) => ({
    participants: [
      { sid: 'MB_agent', identity: proxyAddress, messaging_binding: null },
      {
        sid: 'MB_cust',
        identity: null,
        messaging_binding: { type: 'sms', address: CUSTOMER, proxy_address: proxyAddress },
      },
    ],
    meta: { next_page_url: null },
  });

  const inbound = (options: {
    channelId?: string;
    recipients?: Array<{ address: string; participantId: string }>;
  }) => ({
    eventType: 'COMMUNICATION_CREATED',
    data: {
      id: 'comms_1',
      conversationId: CONV_ID,
      ...(options.channelId ? { channelId: options.channelId } : {}),
      content: { type: 'TEXT', text: 'hello' },
      author: { address: CUSTOMER, channel: 'SMS', participantId: 'PA_cust' },
      recipients: (options.recipients ?? []).map(r => ({ channel: 'SMS', ...r })),
    },
  });

  let tac: TAC;
  let channel: SMSChannel;
  let http: MockAdapter;
  let sessions: ConversationSession[];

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
    channel.on('messageReceived', data => sessions.push(data.session));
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

  it('ignores a v1 proxy address that is not a configured number', async () => {
    http.onGet(PARTICIPANTS_URL).reply(200, { participants: [customer()] });
    http.onGet(V1_PARTICIPANTS_URL).reply(200, v1Participants('+15550000999'));
    http.onPost(PARTICIPANTS_URL).reply(201, participant('PA_agent', 'AI_AGENT', AGENT_A));

    await channel.processWebhook(inbound({ channelId: V1_CONVERSATION }));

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

  it('reuses an AI_AGENT recipient at a different address without a bridge configured', async () => {
    await createTac(undefined);
    const agentAtA = participant('PA_agent', 'AI_AGENT', AGENT_A);
    http.onGet(PARTICIPANTS_URL).reply(200, { participants: [customer(), agentAtA] });
    http
      .onPut(`${PARTICIPANTS_URL}/PA_agent`)
      .reply(200, participant('PA_agent', 'AI_AGENT', AGENT_B));

    await channel.processWebhook(
      inbound({ recipients: [{ address: AGENT_B, participantId: 'PA_agent' }] })
    );

    expect(posts()).toHaveLength(0);
    expect(puts()).toHaveLength(1);
    expect(sessions[0]?.aiAgentInfo).toEqual({ address: AGENT_B, participantId: 'PA_agent' });
  });

  it('still answers from the reused agent when correcting its address fails', async () => {
    const agentAtA = participant('PA_agent', 'AI_AGENT', AGENT_A);
    http.onGet(PARTICIPANTS_URL).reply(200, { participants: [customer(), agentAtA] });
    http.onPut(`${PARTICIPANTS_URL}/PA_agent`).reply(409, {});

    await channel.processWebhook(
      inbound({ recipients: [{ address: AGENT_B, participantId: 'PA_agent' }] })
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
        inbound({ recipients: [{ address: AGENT_B, participantId: 'PA_cust' }] })
      );

      expect(puts()).toHaveLength(0);
      expect(posts()).toHaveLength(1);
      expect(sessions[0]?.aiAgentInfo).toEqual({ address: AGENT_B, participantId: 'PA_agent2' });
    });
  });
});
