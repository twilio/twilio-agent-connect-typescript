/**
 * Feature: Voice streaming with the OpenAI Agents SDK
 *
 * Streaming reduces latency by sending LLM tokens to the caller as they
 * arrive, instead of waiting for the full reply:
 * - Streaming: the caller hears the first words in ~0.5-0.7s (first-token latency).
 * - Non-streaming: the caller waits ~1.0-1.5s for the full reply.
 *
 * The handler returns nothing and calls `voiceChannel.sendStreamingResponse()`
 * with an async generator. When the caller interrupts, TAC aborts the turn's
 * `abortSignal`, which stops the LLM stream, and `onInterrupt` trims the
 * assistant's last turn in the history to what the caller actually heard.
 *
 * Memory is fetched once per call (`memoryMode: 'once'`) and folded into each
 * turn's instructions, keeping /Recall off the per-turn path.
 *
 * Requires `OPENAI_API_KEY` in addition to the usual TAC env vars (including
 * `TWILIO_VOICE_PUBLIC_DOMAIN`).
 *
 * Usage (from the repository root):
 *   npm run example -- getting_started/examples/features/voice-streaming.ts
 */

import { config } from 'dotenv';
import { Agent, run, setTracingDisabled } from '@openai/agents';
import type { AgentInputItem } from '@openai/agents';
import { TAC, TACConfig, VoiceChannel, TACServer, MemoryPromptBuilder } from 'twilio-agent-connect';

config({ path: new URL('../.env', import.meta.url) });
setTracingDisabled(true);

const SYSTEM_INSTRUCTIONS =
  'You are a voice assistant speaking with a user over the phone. ' +
  'Keep responses short and conversational — a sentence or two. ' +
  'Do not use markdown, asterisks, bullets, or emojis; your words will be ' +
  'spoken aloud.';

const tac = await TAC.create({ config: TACConfig.fromEnv() });
const voiceChannel = new VoiceChannel(tac, { memoryMode: 'once' });

const conversationHistory: Record<string, AgentInputItem[]> = {};

tac.onMessageReady(async ({ conversationId, message, memory, session, abortSignal }) => {
  const convId = conversationId as string;
  const history = (conversationHistory[convId] ??= []);

  history.push({ type: 'message', role: 'user', content: message });

  if (abortSignal?.aborted) return;

  // Inject retrieved memory and profile into this turn's instructions.
  const agent = new Agent({
    name: 'Voice Assistant',
    instructions: MemoryPromptBuilder.compose(SYSTEM_INSTRUCTIONS, memory, session),
    model: 'gpt-5.4-mini',
  });

  try {
    const streamedResult = await run(agent, history, {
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

    if (!abortSignal?.aborted) {
      history.push({
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: fullResponse }],
      });
    }
  } catch (error) {
    // An interrupted turn rejects with an abort error: nothing to report.
    if (abortSignal?.aborted) return;
    throw error;
  }
});

tac.onInterrupt(({ conversationId, utteranceUntilInterrupt }) => {
  const history = conversationHistory[conversationId as string];
  if (!history || utteranceUntilInterrupt === undefined) return;

  for (let i = history.length - 1; i >= 0; i--) {
    const item = history[i];
    if (item?.type === 'message' && item.role === 'assistant') {
      history[i] = {
        type: 'message',
        role: 'assistant',
        status: 'incomplete',
        content: [{ type: 'output_text', text: utteranceUntilInterrupt }],
      };
      history.splice(i + 1);
      break;
    }
  }
});

const server = new TACServer(tac, { voiceChannel });

await server.start();
