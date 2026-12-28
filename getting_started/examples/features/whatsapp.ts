/**
 * Feature: WhatsApp Channel
 *
 * Demonstrates WhatsApp text messaging with TAC memory injection, using the
 * OpenAI Agents SDK. Memory is retrieved for every inbound message
 * (`memoryMode: 'always'`).
 *
 * Requires `OPENAI_API_KEY` and `TWILIO_WHATSAPP_NUMBER` (or
 * `TWILIO_WHATSAPP_NUMBERS`) in addition to the usual TAC env vars — see
 * `.env.example`.
 *
 * Usage (from the repository root):
 *   npm run example -- getting_started/examples/features/whatsapp.ts
 *
 * Then send messages to your Twilio WhatsApp number from your phone.
 */

import { config } from 'dotenv';
import { Agent, AgentInputItem, run, setTracingDisabled } from '@openai/agents';
import {
  TAC,
  TACConfig,
  WhatsAppChannel,
  ConversationId,
  ProfileId,
  TACServer,
  TACMemoryResponse,
  ConversationSession,
  ChannelType,
  MemoryPromptBuilder,
} from 'twilio-agent-connect';

config({ path: new URL('../.env', import.meta.url) });
setTracingDisabled(true);

const tac = await TAC.create({ config: TACConfig.fromEnv() });

const whatsappChannel = new WhatsAppChannel(tac, { memoryMode: 'always' });

const conversationHistory: Record<string, AgentInputItem[]> = {};

const SYSTEM_INSTRUCTIONS =
  'You are a friendly, helpful AI customer service agent. ' +
  'Keep responses conversational and concise. ' +
  'Do not use markdown formatting.';

async function handleMessageReady(params: {
  conversationId: ConversationId;
  profileId: ProfileId | undefined;
  message: string;
  author: string;
  memory: TACMemoryResponse | undefined;
  session: ConversationSession;
  channel: ChannelType;
}): Promise<string | undefined> {
  const { conversationId, message, memory, session } = params;
  const convId = conversationId as string;

  const instructions = MemoryPromptBuilder.compose(SYSTEM_INSTRUCTIONS, memory, session);

  const agent = new Agent({
    name: 'WhatsApp Customer Service Agent',
    instructions,
    model: 'gpt-5.4-mini',
  });

  const history = conversationHistory[convId] ?? [];
  const agentInput: AgentInputItem[] = [...history, { role: 'user', content: message }];

  const result = await run(agent, agentInput);

  conversationHistory[convId] = result.history;
  return result.finalOutput;
}

tac.onMessageReady(handleMessageReady);

const server = new TACServer(tac, { messagingChannels: [whatsappChannel] });

await server.start();
