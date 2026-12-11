/**
 * Feature: Handoff to Human Agent
 *
 * Demonstrates TAC's handoff tool routing a conversation to a human agent via
 * a Twilio Studio Flow (for example, one that routes to Flex). Works on voice
 * and SMS.
 *
 * Usage (from the repository root):
 *   npm run example -- getting_started/examples/features/handoff.ts
 *
 * Requires `OPENAI_API_KEY` and `TWILIO_STUDIO_HANDOFF_FLOW_SID` in addition to
 * the usual TAC env vars — see `.env.example`.
 */

import { config } from 'dotenv';
import { Agent, AgentInputItem, Tool, run, setTracingDisabled } from '@openai/agents';
import {
  TAC,
  TACConfig,
  VoiceChannel,
  SMSChannel,
  ConversationSession,
  ConversationId,
  ChannelType,
  ProfileId,
  TACServer,
  TACMemoryResponse,
  createStudioHandoffTool,
} from 'twilio-agent-connect';

config({ path: new URL('../.env', import.meta.url) });
setTracingDisabled(true);

const tac = await TAC.create({ config: TACConfig.fromEnv() });

// Verify the handoff-specific env var is set.
if (!tac.getConfig().studioHandoffFlowSid) {
  throw new Error(
    'TWILIO_STUDIO_HANDOFF_FLOW_SID is required to run the handoff example. ' +
      'Set it in your .env (see .env.example).'
  );
}
const voiceChannel = new VoiceChannel(tac);
const smsChannel = new SMSChannel(tac);

const SYSTEM_INSTRUCTIONS =
  'You are a customer service agent speaking with a user over voice or SMS. ' +
  'Keep responses short and conversational — a sentence or two. ' +
  'Do not use markdown, asterisks, bullets, or emojis; your words will be ' +
  'spoken aloud or sent as plain text. ' +
  'If the user asks to speak with a human, or if you cannot resolve their issue, ' +
  'use the handoff tool to transfer them to a human agent.';

// Example app-defined routing metadata attached to every handoff. Keys and
// values are arbitrary — pick whatever your downstream system expects. For
// Flex, these surface as TaskRouter task attributes.
const HANDOFF_ATTRIBUTES = {
  department: 'support',
  priority: 'normal',
};

const conversationHistory: Record<string, AgentInputItem[]> = {};

async function handleMessageReady(params: {
  conversationId: ConversationId;
  profileId: ProfileId | undefined;
  message: string;
  author: string;
  memory: TACMemoryResponse | undefined;
  session: ConversationSession;
  channel: ChannelType;
}): Promise<string | undefined> {
  const { conversationId, message, session } = params;
  const convId = conversationId as string;

  const handoffTool = createStudioHandoffTool(tac, session, {
    attributes: HANDOFF_ATTRIBUTES,
  });

  const agent = new Agent({
    name: 'Customer Service Agent',
    instructions: SYSTEM_INSTRUCTIONS,
    model: 'gpt-5.4-mini',
    tools: [(await handoffTool.toOpenAIAgentsSDKTool()) as Tool],
  });

  const history = conversationHistory[convId] ?? [];
  const agentInput: AgentInputItem[] = [...history, { role: 'user', content: message }];

  const result = await run(agent, agentInput);

  conversationHistory[convId] = result.history;
  return result.finalOutput;
}

tac.onMessageReady(handleMessageReady);

const server = new TACServer(tac, { voiceChannel, messagingChannels: [smsChannel] });

server
  .start()
  .then(() => {
    console.log('Server started successfully');
  })
  .catch(error => {
    console.error('Failed to start server:', error);
    process.exit(1);
  });
