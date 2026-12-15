/**
 * Feature: ConversationRelay-only mode — pure ConversationRelay without
 * Conversation Orchestrator.
 *
 * When `TWILIO_CONVERSATION_CONFIGURATION_ID` is unset, TAC runs in
 * ConversationRelay-only (voice-only) mode:
 * - VoiceChannel works with ConversationRelay only (no CO conversation, no
 *   Memory), and the call SID is the conversation ID.
 * - Messaging channels (SMS, Chat, ...) throw at construction.
 * - `tac.retrieveMemory()` returns an empty response.
 *
 * Use this when you want TAC's voice plumbing (TwiML, WebSocket, callbacks)
 * but bring your own memory and state layer. Replies stream to the caller
 * token by token.
 *
 * Requires `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_API_KEY`,
 * `TWILIO_API_SECRET`, `TWILIO_PHONE_NUMBER`, `TWILIO_VOICE_PUBLIC_DOMAIN` and
 * `OPENAI_API_KEY`, and `TWILIO_CONVERSATION_CONFIGURATION_ID` must NOT be set.
 *
 * Usage (from the repository root). If your `.env` sets a Conversation
 * Configuration for the other examples, blank it for this run: a variable set
 * in the shell, even to an empty value, wins over `.env`.
 *   TWILIO_CONVERSATION_CONFIGURATION_ID= npm run example -- getting_started/examples/features/relay-only.ts
 */

import { config } from 'dotenv';
import { Agent, run, setTracingDisabled } from '@openai/agents';
import type { AgentInputItem } from '@openai/agents';
import { TAC, TACConfig, VoiceChannel, TACServer } from 'twilio-agent-connect';

config({ path: new URL('../.env', import.meta.url) });
setTracingDisabled(true);

const agent = new Agent({
  name: 'relay-only-agent',
  instructions:
    'You are a voice assistant speaking with a user over the phone. ' +
    'Keep responses short and conversational — a sentence or two. ' +
    'Do not use markdown, asterisks, bullets, or emojis; your words will be ' +
    'spoken aloud.',
  model: 'gpt-5.4-mini',
});

const tac = await TAC.create({ config: TACConfig.fromEnv() });

if (tac.isOrchestratorEnabled()) {
  throw new Error(
    'This example expects ConversationRelay-only mode — unset TWILIO_CONVERSATION_CONFIGURATION_ID ' +
      '(run it with TWILIO_CONVERSATION_CONFIGURATION_ID= to blank the value in .env).'
  );
}

const voiceChannel = new VoiceChannel(tac);

const conversationHistory: Record<string, AgentInputItem[]> = {};
// Where the current turn's reply goes in the history. An interrupt during
// generation arrives before the reply is added, so onInterrupt writes here
// rather than searching for the last assistant item.
const replyIndex: Record<string, number> = {};

tac.onMessageReady(async ({ conversationId, message, abortSignal }) => {
  const convId = conversationId as string;

  if (!conversationHistory[convId]) {
    conversationHistory[convId] = [];
  }

  conversationHistory[convId].push({
    type: 'message',
    role: 'user',
    content: message,
  });
  replyIndex[convId] = conversationHistory[convId].length;

  if (abortSignal?.aborted) return;

  const streamedResult = await run(agent, conversationHistory[convId], {
    stream: true,
    ...(abortSignal && { signal: abortSignal }),
  });

  async function* tokenStream(): AsyncGenerator<string> {
    for await (const chunk of streamedResult.toTextStream()) {
      yield chunk;
    }
  }

  const fullResponse = await voiceChannel.sendStreamingResponse(
    conversationId,
    tokenStream(),
    abortSignal !== undefined ? { signal: abortSignal } : undefined
  );

  await streamedResult.completed;

  // Skip if an interrupt already recorded what the caller heard of this reply.
  if (!abortSignal?.aborted && conversationHistory[convId].length === replyIndex[convId]) {
    conversationHistory[convId].push({
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: fullResponse }],
    });
  }
});

tac.onInterrupt(({ conversationId, utteranceUntilInterrupt }) => {
  const convId = conversationId as string;
  const history = conversationHistory[convId];
  const index = replyIndex[convId];
  if (!history || index === undefined || utteranceUntilInterrupt === undefined) return;

  // Keep only what the caller heard of this turn's reply, whether or not the
  // reply was added yet; earlier turns and the caller's question stay.
  history.splice(index);
  if (utteranceUntilInterrupt) {
    history.push({
      type: 'message',
      role: 'assistant',
      status: 'incomplete',
      content: [{ type: 'output_text', text: utteranceUntilInterrupt }],
    });
  }
});

tac.onConversationEnded(({ session }) => {
  const convId = session.conversationId;
  delete conversationHistory[convId];
  delete replyIndex[convId];
  console.log(`Conversation ${convId} ended, history cleaned up`);
});

const server = new TACServer(tac, { voiceChannel });

await server.start();
