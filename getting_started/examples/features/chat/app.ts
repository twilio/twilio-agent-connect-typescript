/**
 * Chat Server for Twilio Agent Connect
 *
 * Example demonstrating ChatChannel with the Twilio Conversations JS SDK.
 * Messages flow through Twilio's infrastructure:
 *
 *     Browser (Conversations JS SDK) -> Twilio Conversations ->
 *     Conversation Orchestrator -> webhook -> server -> AI ->
 *     Conversation Orchestrator Send API -> Twilio Conversations ->
 *     Browser (Conversations JS SDK)
 *
 * See README.md in this directory for setup and usage instructions.
 */

import { config } from 'dotenv';
import fastifyStatic from '@fastify/static';
import type { FastifyRequest, FastifyReply } from 'fastify';
import { fileURLToPath } from 'node:url';
import OpenAI from 'openai';
import Twilio from 'twilio';
import {
  TAC,
  TACConfig,
  TACServer,
  ChatChannel,
  MemoryPromptBuilder,
  type ConversationSession,
  type TACMemoryResponse,
} from 'twilio-agent-connect';

config({ path: new URL('../../.env', import.meta.url) });

const CHAT_IDENTITY = 'ai-agent';

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

const tac = await TAC.create({ config: TACConfig.fromEnv() });

// Example-level setup check (not required by the SDK): the V1 Chat backend
// behind this example needs a classic Conversations service — with Chat enabled
// on it — attached to the CO configuration.
const configurationId = process.env.TWILIO_CONVERSATION_CONFIGURATION_ID!;
const auth = Buffer.from(`${process.env.TWILIO_API_KEY}:${process.env.TWILIO_API_SECRET}`).toString(
  'base64'
);
const response = await fetch(
  `https://conversations.twilio.com/v2/ControlPlane/Configurations/${configurationId}`,
  { headers: { Authorization: `Basic ${auth}` } }
);
if (!response.ok) {
  throw new Error(`Fetching configuration '${configurationId}' failed with ${response.status}`);
}
const coConfig = (await response.json()) as {
  conversationsV1Bridge?: { serviceId?: string } | null;
};
if (!coConfig.conversationsV1Bridge?.serviceId) {
  console.error(
    `Configuration '${configurationId}' has no classic Conversations service attached. ` +
      'Attach one (with Chat enabled) via Console → Conversation Orchestrator → ' +
      'Conversation Configuration → Channel traffic → "+ Add messaging & chat traffic".'
  );
  process.exit(1);
}

const chatChannel = new ChatChannel(tac, { agentAddress: CHAT_IDENTITY });

const conversationHistory: Record<string, OpenAI.Chat.ChatCompletionMessageParam[]> = {};

const SYSTEM_PROMPT =
  "You're an assistant chatting with a user through a web chat interface. " +
  'Keep responses short and conversational. Do not use markdown, asterisks, ' +
  'bullets, or emojis — the chat UI renders messages as plain text, so markdown ' +
  'syntax will appear as literal punctuation.';

async function handleMessageReady({
  message,
  memory,
  session,
}: {
  message: string;
  memory: TACMemoryResponse | undefined;
  session: ConversationSession;
}): Promise<void> {
  const convId = session.conversationId;

  try {
    const history = (conversationHistory[convId] ??= []);
    history.push({ role: 'user', content: message });

    // Fold the retrieved memory and profile into this turn's system message.
    const system = MemoryPromptBuilder.compose(SYSTEM_PROMPT, memory, session);
    const completion = await openai.chat.completions.create({
      model: 'gpt-5.4-mini',
      messages: [{ role: 'system', content: system }, ...history],
    });

    const reply = completion.choices[0]?.message.content;
    if (reply) {
      history.push({ role: 'assistant', content: reply });
      // Hand back the session the callback received — no extra API call.
      await chatChannel.sendResponse(session, reply);
    }
  } catch (error) {
    // Log only the message: a failed send wraps the HTTP error, request body included, as `cause`.
    const reason = error instanceof Error ? error.message : String(error);
    console.error(`Error processing message for conversation ${convId}: ${reason}`);
  }
}

tac.onMessageReady(handleMessageReady);

tac.onConversationEnded(({ session }) => {
  console.log(`Chat conversation ${session.conversationId} ended`);
  delete conversationHistory[session.conversationId];
});

const server = new TACServer(tac, { messagingChannels: [chatChannel] });

// Layer the chat UI routes onto the same Fastify instance TAC provides.
await server.fastify.register(fastifyStatic, {
  root: fileURLToPath(new URL('public', import.meta.url)),
  prefix: '/',
});

server.fastify.post('/token', async (request: FastifyRequest, reply: FastifyReply) => {
  const { identity } = request.body as { identity: string };
  if (!identity) {
    await reply.code(400).send({ error: 'Identity is required' });
    return;
  }

  const accountSid = process.env.TWILIO_ACCOUNT_SID;
  const apiKey = process.env.TWILIO_API_KEY;
  const apiSecret = process.env.TWILIO_API_SECRET;
  const serviceSid = process.env.TWILIO_CONVERSATIONS_SERVICE_SID;
  if (!accountSid || !apiKey || !apiSecret || !serviceSid) {
    await reply.code(500).send({ error: 'Missing Twilio credentials' });
    return;
  }

  const token = new Twilio.jwt.AccessToken(accountSid, apiKey, apiSecret, { identity, ttl: 3600 });
  token.addGrant(new Twilio.jwt.AccessToken.ChatGrant({ serviceSid }));
  await reply.send({ token: token.toJwt() });
});

await server.start();
