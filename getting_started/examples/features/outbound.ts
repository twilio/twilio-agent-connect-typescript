/**
 * Feature: Outbound Conversations (SMS, RCS, WhatsApp, and Voice)
 *
 * Demonstrates agent-initiated (outbound) conversations using TAC. Sends an SMS,
 * RCS message, WhatsApp message, or places a voice call, then handles the full
 * conversation loop with the OpenAI Agents SDK.
 *
 * Usage (from the repository root):
 *   npm run example -- getting_started/examples/features/outbound.ts --to +16505551234 --channel sms --message "Hello!"
 *   npm run example -- getting_started/examples/features/outbound.ts --to rcs:+16505551234 --channel rcs --message "Hello!"
 *   npm run example -- getting_started/examples/features/outbound.ts --to whatsapp:+16505551234 --channel whatsapp --message "Hello!"
 *   npm run example -- getting_started/examples/features/outbound.ts --to +16505551234 --channel voice
 *   npm run example -- getting_started/examples/features/outbound.ts --to +16505551234 --channel voice --welcome-greeting "Hi there!"
 *
 *   # Send from a non-default sender (must be in TWILIO_PHONE_NUMBERS /
 *   # TWILIO_RCS_SENDER_IDS / TWILIO_WHATSAPP_NUMBERS)
 *   npm run example -- getting_started/examples/features/outbound.ts --to +16505551234 --channel sms --message "Hello!" --from +14440000000
 *   npm run example -- getting_started/examples/features/outbound.ts --to +16505551234 --channel voice --from +14440000000
 *
 * Requires `OPENAI_API_KEY` in addition to the usual TAC env vars.
 * For voice calls, `TWILIO_VOICE_PUBLIC_DOMAIN` must also be set (e.g. via ngrok);
 * the TwiML and WebSocket URL ride on the call request, so the number needs no
 * voice webhook. Replies to SMS, RCS and WhatsApp arrive through the
 * Conversation Orchestrator webhook (`https://<domain>/webhook`).
 * For RCS, `TWILIO_RCS_SENDER_ID` or `TWILIO_RCS_SENDER_IDS` must be set.
 * For WhatsApp, `TWILIO_WHATSAPP_NUMBER` or `TWILIO_WHATSAPP_NUMBERS` must be set.
 *
 * Replies use Conversation Memory: messaging channels recall it on every
 * message, voice once per call.
 *
 * On voice, the call opens with the channel's default greeting ("Hi! How can I
 * help?"); `--welcome-greeting` overrides it for this call.
 */

import { parseArgs } from 'node:util';
import { config } from 'dotenv';
import { Agent, AgentInputItem, run, setTracingDisabled } from '@openai/agents';
import {
  TAC,
  TACConfig,
  VoiceChannel,
  SMSChannel,
  RCSChannel,
  WhatsAppChannel,
  MessagingChannel,
  ConversationId,
  ChannelType,
  ProfileId,
  TACMemoryResponse,
  ConversationSession,
  TACServer,
  MemoryPromptBuilder,
} from 'twilio-agent-connect';

// ---------------------------------------------------------------------------
// CLI argument parsing
// ---------------------------------------------------------------------------

const { values: args } = parseArgs({
  options: {
    to: { type: 'string' },
    channel: { type: 'string' },
    message: { type: 'string' },
    'welcome-greeting': { type: 'string' },
    // Optional sender to send from; must be one of the channel's configured
    // senders. Omitted → the channel's default sender.
    from: { type: 'string' },
  },
  strict: true,
});

const to = args.to;
const CHANNELS = ['sms', 'rcs', 'whatsapp', 'voice'] as const;
const channelArg = args.channel;
const message = args.message;
const welcomeGreeting = args['welcome-greeting'];
const from = args.from;

if (!to || !channelArg) {
  const cmd = 'npm run example -- getting_started/examples/features/outbound.ts';
  console.error('Usage:');
  console.error(`  ${cmd} --to <address> --channel sms --message "Hello!"`);
  console.error(`  ${cmd} --to <address> --channel rcs --message "Hello!"`);
  console.error(`  ${cmd} --to <address> --channel whatsapp --message "Hello!"`);
  console.error(`  ${cmd} --to <address> --channel voice [--welcome-greeting "Hi!"]`);
  process.exit(1);
}

if (!(CHANNELS as readonly string[]).includes(channelArg)) {
  console.error(`Invalid channel "${channelArg}". Must be "sms", "rcs", "whatsapp", or "voice".`);
  process.exit(1);
}
const channel = channelArg as (typeof CHANNELS)[number];

if (channel === 'whatsapp' && !to.startsWith('whatsapp:')) {
  console.error(
    'Invalid WhatsApp destination. --to must include the "whatsapp:" prefix, e.g. "whatsapp:+16505551234".'
  );
  process.exit(1);
}

if (channel === 'rcs' && !to.startsWith('rcs:')) {
  console.error(
    'Invalid RCS destination. --to must include the "rcs:" prefix, e.g. "rcs:+16505551234".'
  );
  process.exit(1);
}

if ((channel === 'sms' || channel === 'rcs' || channel === 'whatsapp') && !message) {
  console.error(`--message is required for ${channel.toUpperCase()} channel.`);
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Environment & clients
// ---------------------------------------------------------------------------

config({ path: new URL('../.env', import.meta.url) });
setTracingDisabled(true);

const tac = await TAC.create({ config: TACConfig.fromEnv() });
const smsChannel = new SMSChannel(tac, { memoryMode: 'always' });
const voiceChannel = new VoiceChannel(tac, {
  memoryMode: 'once',
  // Channel-wide TwiML applied to every call (inbound + outbound).
  defaultTwimlOptions: {
    voice: 'en-US-Journey-D',
    welcomeGreeting: 'Hi! How can I help?',
  },
});

// Only construct RCS channel if rcsSenderId is configured
const rcsChannel = tac.getConfig().rcsSenderId
  ? new RCSChannel(tac, { memoryMode: 'always' })
  : undefined;
// Only construct WhatsApp channel if whatsappNumber is configured
const whatsappChannel = tac.getConfig().whatsappNumber
  ? new WhatsAppChannel(tac, { memoryMode: 'always' })
  : undefined;

const messagingChannels: MessagingChannel[] = [smsChannel];
if (rcsChannel) {
  messagingChannels.push(rcsChannel);
}
if (whatsappChannel) {
  messagingChannels.push(whatsappChannel);
}

// ---------------------------------------------------------------------------
// Conversation state
// ---------------------------------------------------------------------------

const conversationHistory: Record<string, AgentInputItem[]> = {};

const SYSTEM_INSTRUCTIONS =
  'You are a friendly, helpful AI assistant. You initiated this outbound ' +
  'conversation by reaching out to the customer. When the customer first ' +
  "speaks (e.g., 'hello?'), introduce yourself and explain why you are " +
  "calling -- for example: 'Hi! This is an AI assistant calling on behalf " +
  "of Acme Corp about your recent order.' Be conversational and helpful. " +
  'You do not have the ability to transfer calls or connect to human agents. ' +
  'Only offer capabilities you actually have.';

// ---------------------------------------------------------------------------
// Message handler — called when the customer replies
// ---------------------------------------------------------------------------

async function handleMessageReady(params: {
  conversationId: ConversationId;
  profileId: ProfileId | undefined;
  message: string;
  author: string;
  memory: TACMemoryResponse | undefined;
  session: ConversationSession;
  channel: ChannelType;
}): Promise<string | undefined> {
  const convId = params.conversationId as string;

  const instructions = MemoryPromptBuilder.compose(
    SYSTEM_INSTRUCTIONS,
    params.memory,
    params.session
  );

  const agent = new Agent({
    name: 'Outbound Agent',
    instructions,
    model: 'gpt-5.4-mini',
  });

  const history = conversationHistory[convId] ?? [];
  const agentInput: AgentInputItem[] = [...history, { role: 'user', content: params.message }];

  const result = await run(agent, agentInput);

  conversationHistory[convId] = result.history;

  return result.finalOutput;
}

tac.onMessageReady(handleMessageReady);

// ---------------------------------------------------------------------------
// Server startup & outbound initiation
// ---------------------------------------------------------------------------

const server = new TACServer(tac, { voiceChannel, messagingChannels });

server
  .start()
  .then(async () => {
    console.log('\n========================================');
    console.log(`  Outbound ${channel.toUpperCase()} conversation`);
    console.log('========================================\n');

    if (channel === 'sms') {
      const result = await smsChannel.initiateOutboundConversation({
        to,
        message: message!,
        from,
      });
      console.log(`SMS sent to ${to} (conversation: ${result.conversationId})`);
      console.log(`[${result.conversationId}] Agent: ${message}`);
      console.log('\nWaiting for replies... (Ctrl+C to exit)\n');
    } else if (channel === 'rcs') {
      if (!rcsChannel) {
        console.error('RCS requires TWILIO_RCS_SENDER_ID or TWILIO_RCS_SENDER_IDS to be set.');
        process.exit(1);
      }
      const result = await rcsChannel.initiateOutboundConversation({
        to,
        message: message!,
        from,
      });
      console.log(`RCS sent to ${to} (conversation: ${result.conversationId})`);
      console.log(`[${result.conversationId}] Agent: ${message}`);
      console.log('\nWaiting for replies... (Ctrl+C to exit)\n');
    } else if (channel === 'whatsapp') {
      if (!whatsappChannel) {
        console.error(
          'TWILIO_WHATSAPP_NUMBER or TWILIO_WHATSAPP_NUMBERS is required for WhatsApp channel. Set it in your .env file (e.g., whatsapp:+15551234567)'
        );
        process.exit(1);
      }
      const result = await whatsappChannel.initiateOutboundConversation({
        to,
        message: message!,
        from,
      });
      console.log(`WhatsApp message sent to ${to} (conversation: ${result.conversationId})`);
      console.log(`[${result.conversationId}] Agent: ${message}`);
      console.log('\nWaiting for replies... (Ctrl+C to exit)\n');
    } else if (channel === 'voice') {
      const result = await voiceChannel.initiateOutboundConversation({
        to,
        from,
        ...(welcomeGreeting ? { twimlOptions: { welcomeGreeting } } : {}),
      });
      console.log(`Call placed to ${to}`);
      console.log(`Call SID: ${result.callSid}`);
      console.log('\nConversation in progress... (Ctrl+C to exit)\n');
    }
  })
  .catch(error => {
    console.error('Failed to start:', error);
    process.exit(1);
  });
