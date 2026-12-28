/**
 * Feature: Knowledge Base Search
 *
 * Demonstrates TAC's knowledge tool letting an LLM agent answer questions by
 * searching a Twilio Knowledge Base. Works on voice and SMS.
 *
 * Requires `TWILIO_KNOWLEDGE_BASE_ID` in addition to the usual TAC env vars —
 * see `.env.example`. The knowledge base must be ACTIVE.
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
  KnowledgeClient,
  createKnowledgeSearchToolAsync,
} from 'twilio-agent-connect';

config({ path: new URL('../.env', import.meta.url) });
setTracingDisabled(true);

const knowledgeBaseIdFromEnv = process.env.TWILIO_KNOWLEDGE_BASE_ID;
if (!knowledgeBaseIdFromEnv) {
  throw new Error(
    'TWILIO_KNOWLEDGE_BASE_ID is required to run the knowledge example. ' +
      'Set it in your .env (see .env.example).'
  );
}
const knowledgeBaseId: string = knowledgeBaseIdFromEnv;

const tac = await TAC.create({ config: TACConfig.fromEnv() });

// TAC creates the knowledge client only with Conversation Orchestrator configured.
const clientOrNull = tac.getKnowledgeClient();
if (!clientOrNull) {
  throw new Error(
    'The knowledge example needs TWILIO_CONVERSATION_CONFIGURATION_ID. ' +
      'Set it in your .env (see .env.example).'
  );
}
const knowledgeClient: KnowledgeClient = clientOrNull;

const voiceChannel = new VoiceChannel(tac);
const smsChannel = new SMSChannel(tac);

const SYSTEM_INSTRUCTIONS =
  'You are a customer service agent speaking with a user over voice or SMS. ' +
  'Keep responses short and conversational — a sentence or two. ' +
  'Do not use markdown, asterisks, bullets, or emojis; your words will be ' +
  'spoken aloud or sent as plain text. ' +
  'When the user asks a question, search the knowledge base before answering. ' +
  "If it has nothing relevant, say you don't know rather than guessing.";

const conversationHistory: Record<string, AgentInputItem[]> = {};

// The tool is the same for every conversation, so build it once, on first use.
let knowledgeTool: Promise<Tool> | undefined;

function getKnowledgeTool(): Promise<Tool> {
  // Without name and description, the tool takes them from the knowledge base
  // (one API call). Pass both to skip that call.
  knowledgeTool ??= createKnowledgeSearchToolAsync(knowledgeClient, knowledgeBaseId, {
    topK: 3,
  })
    .then(tool => tool.toOpenAIAgentsSDKTool() as Promise<Tool>)
    .catch(error => {
      // Don't cache the failure: try again on the next message.
      knowledgeTool = undefined;
      throw error;
    });
  return knowledgeTool;
}

async function handleMessageReady(params: {
  conversationId: ConversationId;
  profileId: ProfileId | undefined;
  message: string;
  author: string;
  memory: TACMemoryResponse | undefined;
  session: ConversationSession;
  channel: ChannelType;
}): Promise<string | undefined> {
  const { conversationId, message } = params;
  const convId = conversationId as string;

  const agent = new Agent({
    name: 'Customer Service Agent',
    instructions: SYSTEM_INSTRUCTIONS,
    model: 'gpt-5.4-mini',
    tools: [await getKnowledgeTool()],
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
