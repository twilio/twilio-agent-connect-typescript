# Getting Started with Twilio Agent Connect (TAC)

This guide will walk you through setting up and running your first TAC application in TypeScript.

## Prerequisites

1. **Node.js 22.13.0+** installed
2. **Twilio account** with a phone number that has both **Voice** and **Messaging** capabilities enabled. Messaging requires [A2P 10DLC registration](https://www.twilio.com/docs/messaging/compliance/a2p-10dlc) for US long-code numbers before the number can send SMS.
3. **API key** for the SDK you're using (e.g., OpenAI API key)
4. **ngrok** or similar tunneling tool for local development

## Step 1: Set Up Twilio Services

You need to create a Twilio Conversation Configuration and Memory Store before using TAC.

**Option 1: Use the Setup Wizard**

Run the interactive wizard to automatically create services:

```bash
npm run setup
# Open http://localhost:8080 and follow the wizard
```

The wizard will:

- Create a Twilio Conversation Configuration and Memory Store
- Create a test Profile so you can verify the setup works
- Generate the `.env` values you need

See [`twilio-setup/`](twilio-setup/) for details.

**Option 2: Manual Setup**

Create services manually through the [Twilio Console](https://1console.twilio.com/). For a complete walkthrough — including which credentials to gather, how to configure SMS and Voice webhooks, and step-by-step Console navigation — see the [TAC Quickstart](https://www.twilio.com/docs/conversations/agent-connect/quickstart).

## Step 2: Choose an Example

TAC includes examples for different integration approaches, in the same layout as the [Python SDK](https://github.com/twilio/twilio-agent-connect-python). They share the root `package.json`, so one `npm install` covers them, and they run against the SDK source with no build step.

### [`overview.ts`](examples/overview.ts) - Framework-Agnostic Pattern

Learn the core pattern for manually extracting and injecting TAC memory into **any** agent framework:
- Works with OpenAI, AWS Bedrock, Azure AI, GCP Vertex AI, custom agents
- Full control over memory formatting and injection
- Uses TAC's official `MemoryPromptBuilder` utility
- **Start here** to understand how TAC memory works

### [`partners/`](examples/partners/) - Partner SDK Examples

Production-ready examples integrating TAC with partner SDKs:
- **[`openai-chat-completions.ts`](examples/partners/openai-chat-completions.ts)**: OpenAI Chat Completions API with memory injected into the system prompt via `MemoryPromptBuilder`
- **[`openai-realtime.ts`](examples/partners/openai-realtime.ts)**: Speech-to-speech voice calls bridging Twilio Media Streams to the OpenAI Realtime API
- **[`openai-gpt-live.ts`](examples/partners/openai-gpt-live.ts)**: Speech-to-speech voice calls bridging Twilio Media Streams to OpenAI GPT-Live

### [`features/`](examples/features/) - Feature Examples

- **[`voice-streaming.ts`](examples/features/voice-streaming.ts)**: Stream LLM responses token-by-token for ~40-50% faster time-to-first-audio
- **[`handoff.ts`](examples/features/handoff.ts)**: Hand the conversation off to a human agent via a Twilio Studio Flow (works on voice and SMS)
- **[`knowledge.ts`](examples/features/knowledge.ts)**: Answer questions by searching a Twilio Knowledge Base with the knowledge tool (works on voice and SMS)
- **[`rcs.ts`](examples/features/rcs.ts)**: RCS (Rich Communication Services) channel with automatic memory retrieval
- **[`whatsapp.ts`](examples/features/whatsapp.ts)**: WhatsApp channel with automatic memory retrieval
- **[`outbound.ts`](examples/features/outbound.ts)**: Agent-initiated outbound conversations via SMS, RCS, WhatsApp, or Voice channels
- **[`voice-dtmf.ts`](examples/features/voice-dtmf.ts)**: Keypad input over ConversationRelay — collect an account number digit by digit and hand it to the agent as context
- **[`voice-call-events.ts`](examples/features/voice-call-events.ts)**: Answering machine detection, recording, and call disposition on outbound calls — hang up on voicemail, track which calls went unreached
- **[`voice-twiml-customization.ts`](examples/features/voice-twiml-customization.ts)**: Customize ConversationRelay TwiML attributes, channel-wide and per call
- **[`chat/`](examples/features/chat/)**: Twilio Conversations (Chat) channel example
- **[`relay-only.ts`](examples/features/relay-only.ts)**: ConversationRelay-only mode — get started with voice using just ConversationRelay
- **[`multi-tenant/`](examples/features/multi-tenant/)**: One server answering webhooks for several Twilio accounts, one TAC per account

## Step 3: Run an Example

### Install Dependencies

From the repository root:

```bash
npm install
```

This installs the SDK and the dependencies of every example.

### Configure Environment Variables

```bash
cd getting_started/examples
cp .env.example .env
# Edit .env with your credentials
```

See the **Environment Variables** section below for details.

### Start ngrok First

Start ngrok before the server so you have a public URL to put in `.env`:

```bash
ngrok http 8000
# Copy the ngrok URL (e.g., https://abc123.ngrok.app)
```

Update `TWILIO_VOICE_PUBLIC_DOMAIN` in your `.env` file with your ngrok domain (e.g., `abc123.ngrok.app`, without the `https://` prefix). If you start the server first and then change the URL, you'll need to restart the server for it to pick up the new value.

### Run the Server

Examples run from the repository root, with no build or separate install:

```bash
npm run example -- getting_started/examples/overview.ts
npm run example -- getting_started/examples/partners/openai-chat-completions.ts
npm run example -- getting_started/examples/partners/openai-realtime.ts
npm run example -- getting_started/examples/partners/openai-gpt-live.ts
npm run example -- getting_started/examples/features/voice-streaming.ts
npm run example -- getting_started/examples/features/handoff.ts
npm run example -- getting_started/examples/features/knowledge.ts
TWILIO_CONVERSATION_CONFIGURATION_ID= npm run example -- getting_started/examples/features/relay-only.ts
npm run example -- getting_started/examples/features/multi-tenant/app.ts
```

`relay-only.ts` needs no Conversation Configuration: a variable set in the shell, even to an empty value, wins over `.env`.

`npm run example` is `tsx` with [`examples/tsconfig.json`](examples/tsconfig.json), which maps `twilio-agent-connect` to the SDK source, so SDK changes show up on the next run.

The server will start on `http://localhost:8000`.

### Configure Twilio Webhooks

Point Twilio at your ngrok URL (replace `abc123.ngrok.app` with yours).

**SMS:**

1. In the [Console](https://1console.twilio.com/), go to **Products & services** > **Conversation Orchestrator** > **Conversation Configurations**.
2. Select your conversation configuration.
3. In the **Overview** tab, click **Edit**.
4. Set **Webhook > Callback method** to `https://abc123.ngrok.app/webhook` with HTTP method `POST`.
5. Click **Save changes**.

**Voice:**

1. In the [Console](https://1console.twilio.com/), go to **Products & services** > **Numbers & senders**.
2. Select your Twilio phone number.
3. Under **Voice configuration**, set the webhook URL to `https://abc123.ngrok.app/twiml` with HTTP method `POST`.

Then text or call your Twilio number.

## Environment Variables

See [`examples/.env.example`](examples/.env.example) for all available configuration options. Key variables:

### Required

- `TWILIO_ACCOUNT_SID`: Twilio account SID
- `TWILIO_AUTH_TOKEN`: Twilio auth token
- `TWILIO_API_KEY`: Twilio API key SID (starts with `SK`)
- `TWILIO_API_SECRET`: Twilio API key secret

### Required for Voice and SMS Channels, and for Studio handoff from Chat

- `TWILIO_PHONE_NUMBER`: Your Twilio phone number (or set `TWILIO_PHONE_NUMBERS` instead)
- `TWILIO_PHONE_NUMBERS`: For multiple phone numbers, set this comma-separated list (e.g. `+15551234567,+14440000000`) instead of `TWILIO_PHONE_NUMBER`. The first number is the default sender for outbound

### Required for Orchestrator Mode (omit for ConversationRelay-only)

- `TWILIO_CONVERSATION_CONFIGURATION_ID`: Conversation Configuration ID. Omit it to run in ConversationRelay-only mode, as the [`features/relay-only.ts`](examples/features/relay-only.ts) example does.

### Optional (Voice Channel)

- `TWILIO_VOICE_PUBLIC_DOMAIN`: Public host for voice routes (required for voice, e.g., `abc123.ngrok.app`). May include a port and/or base path (e.g., `example.ngrok.app:8080` or `example.com/server1`). Schemes like `https://` and trailing slashes are stripped automatically.
- `TWILIO_INSTANCE_PUBLIC_DOMAIN`: This process's own public hostname, only when running voice on more than one replica; leave unset for a single instance

### Optional (OpenAI Examples)

- `OPENAI_API_KEY`: Your OpenAI API key (only needed to run the OpenAI examples)

### Optional (Channel-Specific)

- `TWILIO_WHATSAPP_NUMBER`: WhatsApp-enabled phone number in format `whatsapp:+1234567890` (required for [`features/whatsapp.ts`](examples/features/whatsapp.ts), or set `TWILIO_WHATSAPP_NUMBERS` instead)
- `TWILIO_WHATSAPP_NUMBERS`: For multiple WhatsApp numbers, set this comma-separated list (same `whatsapp:+1234567890` format) instead of `TWILIO_WHATSAPP_NUMBER`. The first number is the default sender for outbound
- `TWILIO_RCS_SENDER_ID`: RCS Sender ID, e.g., `rcs:your_sender_id` (required for [`features/rcs.ts`](examples/features/rcs.ts) and RCS outbound, or set `TWILIO_RCS_SENDER_IDS` instead)
- `TWILIO_RCS_SENDER_IDS`: For multiple RCS senders, set this comma-separated list instead of `TWILIO_RCS_SENDER_ID`. The first sender is the default sender for outbound
- `TWILIO_CONVERSATIONS_SERVICE_SID`: Conversations Service SID, starts with `IS` (required for [`features/chat/`](examples/features/chat/))
- `TWILIO_STUDIO_HANDOFF_FLOW_SID`: Studio Flow SID used by `createStudioHandoffTool` to route conversations to a human agent, e.g., via Flex (required for [`features/handoff.ts`](examples/features/handoff.ts))
- `TWILIO_KNOWLEDGE_BASE_ID`: Knowledge Base ID, starts with `know_knowledgebase_`, searched by `createKnowledgeSearchToolAsync`; the knowledge base must be ACTIVE (required for [`features/knowledge.ts`](examples/features/knowledge.ts))

### Optional (Region)

- `TWILIO_REGION`: Twilio region subdomain for API routing

## Next Steps

- Start with `examples/overview.ts` to learn the core memory injection pattern
- Try the partner SDK examples, such as `examples/partners/openai-chat-completions.ts`, for production-ready integrations
- Customize the agent's behavior by modifying the message handler in `examples/partners/openai-chat-completions.ts`
- Add tool calling to enable agent actions beyond text responses
- Explore the main [README](../README.md) for advanced features
- Review [CLAUDE.md](../CLAUDE.md) for architecture and development guidelines

## AWS and Microsoft connectors

Building AI agents on AWS or Microsoft? Connect them to Twilio's voice, messaging, and conversation context with these dedicated packages:

- **[TAC for AWS](https://github.com/twilio/twilio-agent-connect-aws)** — `StrandsConnector`, `BedrockConnector`, `BedrockAgentCoreConnector` for AWS Strands, Bedrock Agents, and Bedrock AgentCore
- **[TAC for Microsoft](https://github.com/twilio/twilio-agent-connect-microsoft)** — `AgentFrameworkConnector` and `VoiceLiveConnector` for Microsoft Agent Framework, Azure AI Foundry (including Voice Live), and Azure OpenAI
