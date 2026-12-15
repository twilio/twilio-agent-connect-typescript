# Multi-Tenant Example

One `TACServer` answers webhooks for several Twilio accounts. Each account gets its own TAC, with its own credentials, channels and callbacks. The TAC is built the first time a request for that account arrives, then cached.

## What This Example Shows

1. `createTACInstanceCache()` with a resolver that looks up an account's config, and a `configureTACInstance` hook that registers that account's channels and callbacks
2. `new TACServer({ getTAC })`, which puts the server in multi-tenant mode
3. `warm()` to build every known account at startup
4. A different voice greeting and reply prefix per account

## How Requests Are Routed

- The server reads the Account SID from the `accountSid` query parameter on URLs TAC mints (the ConversationRelay WebSocket, `<Connect action>` and call-event callbacks), or from the request body (`AccountSid` on form posts, `accountId` on Conversation Orchestrator and Conversation Intelligence webhooks).
- It checks the Twilio signature with **that account's** auth token.
- An unknown account gets the same `403` as a bad signature, so callers cannot probe which accounts exist. A missing or malformed Account SID gets `400`. A config lookup that throws gets `503`.

## Limitations

- Multi-tenant voice supports ConversationRelay only. Media Streams `<Stream>` URLs cannot carry a query string, so the WebSocket cannot name its account.
- The voice WebSocket, action and call-event paths are set on the server (`voiceWebsocketPath`, `voiceActionPath`, `voiceCallEventPath`), and every tenant must use them.

## Setup

### 1. Install Dependencies

From the repository root:

```bash
npm install
```

### 2. Configure Tenants

```bash
cp getting_started/examples/features/multi-tenant/tenants.example.json \
   getting_started/examples/features/multi-tenant/tenants.json
# Edit tenants.json with each account's credentials
```

`tenants.json` is gitignored. Each key is an Account SID; `config` is a `TACConfig` without `accountSid`. Leave out `conversationConfigurationId` for a voice-only tenant. To read tenants from another file, set `TENANTS_FILE` to its path. In production, look tenants up in your database or secrets store instead.

Set the shared public domain in `getting_started/examples/.env`:

```bash
TWILIO_VOICE_PUBLIC_DOMAIN=your-domain.ngrok.app
```

### 3. Run

From the repository root:

```bash
npm run example -- getting_started/examples/features/multi-tenant/app.ts
```

### 4. Point Each Account at the Server

For every tenant's phone number, set the voice webhook to `https://your-domain.ngrok.app/twiml`. For orchestrated tenants, point the Conversation Configuration's webhook at `https://your-domain.ngrok.app/webhook`.

Call each number: each account answers with its own greeting.
