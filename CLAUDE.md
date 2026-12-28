# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

Keep it accurate: when a change alters anything described here (behavior, commands, layout, CI), update this file in the same PR.

If a PR, including later pushes to it, conflicts with anything in this file, the PR must also update this file to match before it merges.

## Project Overview

Twilio Agent Connect (TAC) is a TypeScript SDK, published to npm as `twilio-agent-connect`. It is middleware, not an agent runtime: it gives LLM applications channel abstractions (SMS, RCS, WhatsApp, Chat, Voice), tool integration, Conversation Memory / Conversation Orchestrator / Knowledge APIs, and a Fastify server.

**Key Architecture**: This SDK is kept at feature parity with the reference [Python SDK](https://github.com/twilio/twilio-agent-connect-python). Behavior changes should land in both.

## Development Commands

```bash
npm run build          # Bundle src/index.ts into dist/ (tsup)
npm run clean          # Remove build output
npm run test           # Run tests once (vitest --run)
npm run test:watch     # Run tests in watch mode
npm run test:coverage  # Run tests with v8 coverage
npm run e2e            # Live end-to-end suite against real Twilio (not in CI; see e2e/README.md)
npm run lint           # ESLint check
npm run lint:fix       # ESLint with auto-fix
npm run format         # Prettier format
npm run format:check   # Prettier check only
npm run typecheck      # tsc --noEmit (root, then getting_started/twilio-setup and getting_started/examples)
npm run docs           # Generate the API reference site (TypeDoc) into docs/
npm run docs:watch     # Regenerate the docs on change
npm run setup          # Start the Twilio setup wizard
npm run example:overview   # Also example:getting-started, example:chat, example:multi-tenant
npm run example -- getting_started/examples/<features|partners>/<file>.ts  # Run a single-file example
```

ESLint covers `packages/*/src`, `src`, `getting_started/twilio-setup/src`, `getting_started/examples/{overview.ts,features,partners}`, `e2e/` and `.claude/skills/e2e/`; Prettier covers those plus all of `getting_started/`; neither runs on `tests/`. The root `tsconfig.json` excludes `getting_started/`.

Examples follow the Python SDK's layout: `getting_started/examples/overview.ts` plus `features/` and `partners/`, with no `package.json` of their own (`features/chat/` and `features/multi-tenant/` are folders, for their web page and tenants file). Their dependencies are root `devDependencies`, and `getting_started/examples/tsconfig.json` maps `twilio-agent-connect` to `src/index.ts`, so `npm run example -- <path>` (`tsx --tsconfig getting_started/examples/tsconfig.json`) runs them against the SDK source with no build.

## Package Structure

`packages/*` are not separate npm packages: they are path aliases (`@twilio/tac-core`, `@twilio/tac-tools`, `@twilio/tac-server`) bundled by tsup into the single `twilio-agent-connect` package.

```
packages/
├── core/src/
│   ├── lib/             # TAC class, TACConfig + fromEnv, logger (PII scrubbing), analytics (Segment),
│   │                    #   operator-result-processor (Conversation Intelligence), conversation-session-helpers
│   ├── types/           # Zod schemas and types (config, conversation, memory, crelay, cintel, ...)
│   ├── clients/         # BaseClient + ConversationClient, MemoryClient, KnowledgeClient
│   ├── channels/        # BaseChannel, MessagingChannel, SMS, RCS, WhatsApp, Chat
│   │   └── voice/       # VoiceChannel plus conversation-relay/ and media-streams/ (openai-realtime, gpt-live, shared)
│   ├── adapters/        # MemoryPromptBuilder, AdapterOptions
│   └── util/            # ExpiringMap, log redaction, outbound sender, handoff URLs, conversation metadata
├── tools/src/           # TACTool, defineTool() (lib/builder.ts) and built-in memory, messaging, handoff, knowledge tools
└── server/src/lib/      # TACServer (Fastify)

src/index.ts             # Root re-export of all three packages (the single build entry)
tests/                   # Flat Vitest suite (*.test.ts) plus tests/helpers/ (tac, voice-invariants)
e2e/                     # Live end-to-end suite (*.e2e.ts, own vitest.config.ts): runs examples against real Twilio
getting_started/         # Examples (examples/overview.ts, examples/features/*, examples/partners/*) and the twilio-setup/ wizard
docs/                    # TypeDoc output (gitignored, published to gh-pages by CI)
```

## Code Conventions

- **Node 22.13+**: `engines.node` is `>=22.13.0`. ESM only (`"type": "module"`), with extensionless relative imports (`moduleResolution: bundler`).
- **TypeScript strict mode** with `noUnusedLocals`, `noUnusedParameters`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitReturns`, `noImplicitOverride`.
- **ESLint**: `typescript-eslint` `recommendedTypeChecked`; unused args prefixed `_` are allowed; explicit return types and `any` warn; `prefer-const` errors.
- **Prettier**: single quotes, trailing commas (es5), 100 char width, no parens on single arrow params.
- **Zod 4** for config and API response validation (`z.infer<typeof Schema>`). Tool parameters are plain JSON Schema.
- **Naming**: PascalCase classes, camelCase functions/variables.
- **Logging**: Pino with child loggers tagged `{ component }`. `TWILIO_LOG_LEVEL` sets the level. Loggers mask phone numbers and emails (`scrubLogMethod` in `lib/logger.ts`): `createLogger()`, an app logger passed as `TACOptions.logger` (wrapped by `withScrubbing()`) and TACServer's default Fastify logger, which is a `createLogger()`. `createLogger()`'s `req` serializer also drops the query string from request URLs. An app-supplied Fastify `logger` or `fastifyInstance` is not masked unless built with `loggerInstance: createLogger()`. Never log message text, transcripts or Recall queries, and mask addresses with `maskAddress()`. Log a caught error with `errorLogFields(err)` (`util/error-log-fields.ts`) rather than a raw `{ err }`: an axios error logs only its message, code and status, never its request config or credentials. The server routes do; older code still logs `{ err }` directly, so switch it when you touch it.

## Dependencies

- **Runtime**: twilio, fastify, @fastify/websocket, @fastify/formbody, fastify-graceful-shutdown, ws, axios, axios-retry, zod, pino, dotenv, @segment/analytics-node
- **Optional peer**: `@openai/agents`, needed only for `toOpenAIAgentsSDKTool()`
- **Dev**: typescript, tsup, tsx, vitest, @vitest/coverage-v8, axios-mock-adapter, eslint, typescript-eslint, prettier, typedoc (+ Material theme and versions plugin), pino-pretty, rimraf
- **Examples** (dev only, for `getting_started/examples/features/` and `partners/`): `openai`, `@openai/agents`

## Key Architecture Concepts

- **TAC class** (`packages/core/src/lib/tac.ts`): Central orchestrator managing config, channels, callbacks, and API clients. `ConversationClient`, `MemoryClient` and `KnowledgeClient` are created only in orchestrated mode; the Conversation Intelligence processor only when `cintelConfigurationId` is set.
- **Channel abstraction** (`packages/core/src/channels/base.ts`): `BaseChannel` abstract base class extended by messaging channels (`SMSChannel`, `RCSChannel`, `WhatsAppChannel`, `ChatChannel`) via the shared `MessagingChannel` and by `VoiceChannel` (WebSocket). `RCSChannel` uses the RCS Sender ID configured on `TACConfig` (`TWILIO_RCS_SENDER_ID`); `WhatsAppChannel` uses `TWILIO_WHATSAPP_NUMBER`.
- **Voice providers**: ConversationRelay (default, `channels/voice/conversation-relay/`) or Media Streams (`channels/voice/media-streams/`: OpenAI Realtime, GPT Live).
- **Voice channel initialization**: ConversationRelay only creates the Conversation Orchestrator conversation on the first communication, so in orchestrated mode TAC pre-creates it (`ConversationRelayProvider.preCreateConversation()`) before returning inbound TwiML or placing an outbound call. The TwiML carries `conversationId` plus a `tacConversationId` parameter and omits `conversationConfiguration` (with both set, ConversationRelay ignores the id). If pre-creation fails or is skipped, `setup` falls back to polling by `callSid`. In voice-only mode (no `conversationConfigurationId`), `callSid` is the conversation ID, with no polling.
- **Voice conversation lifecycle**: A call's session lives on the instance holding its WebSocket and is released on every disconnect path (`releaseSession()`, idempotent), firing `voiceChannel.onCallEnded(...)` with the live session — the only hook guaranteed it (transcript, metadata). In orchestrated mode `onConversationEnded` is left to Conversation Orchestrator's `CONVERSATION_UPDATED`/`CLOSED` webhook, which gets a session rebuilt from CO participants (identity only) on whichever instance receives it; a CLOSED for a call still live on that instance fires from a detached snapshot and leaves the session for teardown, so `onCallEnded` still fires. In voice-only mode there is no such webhook, so teardown ends the conversation directly.
- **Voice call events** (`packages/core/src/channels/voice/channel.ts`): The Calls-API callbacks — status/disposition, async AMD, recording — are a second, independently-arriving traffic class, served one route per kind under `TACConfig.voiceCallEventPath` and dispatched to the optional `onCallStatus` / `onAmd` / `onRecording` handlers. A callback URL is put on an outbound call **only when its handler is registered**, so TAC never points Twilio at a 404 (error 11200). These events carry only the `CallSid`: `getConversationSessionByCallSid()` finds a session only on the instance holding the call, while `resolveConversationSessionByCallSid()` (orchestrated mode) falls back to an identity-only session rebuilt from Conversation Orchestrator. `endCall()` needs no session: the Twilio-side hangup succeeds from any instance.
- **Voice DTMF** (`packages/core/src/channels/voice/conversation-relay/provider.ts`): ConversationRelay sends a `dtmf` WebSocket message per keypress when `dtmfDetection` is on; `channel.on('dtmf', ...)` (or the typed `voiceChannel.onDtmf(...)`) receives them one digit at a time (accumulating multi-digit entries is the handler's job). A keypress initializes the conversation the same way a prompt does, since a caller can press a digit without ever speaking and the handler needs a session and WebSocket to respond on; if that initialization fails the digit is still delivered, with `conversationId` undefined. DTMF alone does not cancel in-flight streaming — Twilio sends a separate `interrupt` for that when `interruptible` includes `dtmf`.
- **Callback pattern**: Simple callbacks (`onMessageReady`, `onInterrupt`, `onConversationEnded`) instead of EventEmitter
- **Callback responses**: `onMessageReady` callbacks return `string` (auto-sent), `void`/`null` (manual `channel.sendResponse()`). On voice, once the turn's `abortSignal` is aborted (caller interrupted or hung up), TAC skips the callback if it hasn't started and doesn't auto-send its string
- **Tool system** (`packages/tools/src/lib/builder.ts`): `defineTool()` with JSON Schema; converts to OpenAI (`toOpenAIFormat`), Anthropic (`toAnthropicFormat`) and OpenAI Agents SDK (`toOpenAIAgentsSDKTool`) formats
- **Config via Zod**: the schema is in `packages/core/src/types/config.ts`; the `TACConfig` class and `TACConfig.fromEnv()` are in `packages/core/src/lib/config.ts`. `accountSid`, `authToken`, `apiKey`, `apiSecret` are required; `phoneNumber` / `phoneNumbers` are optional at the config level, but `SMSChannel` and `VoiceChannel` throw at construction without one; `conversationConfigurationId` is optional (voice-only mode when omitted). Voice routes live on `TACConfig` (`voiceWebsocketPath` default `/ws`, `voiceActionPath` default `/conversation-relay-callback`, `voiceCallEventPath`), not on the server.
- **Multi-sender support**: Each channel has a singular default sender plus a plural allowlist (`phoneNumber`/`phoneNumbers`, `rcsSenderId`/`rcsSenderIds`, `whatsappNumber`/`whatsappNumbers`), back-filled from each other by a config transform (default kept first, de-duplicated). Inbound derives the agent address from the webhook's recipient (SMS/RCS/WhatsApp), validates it against the allowlist, and drops messages addressed to an unconfigured number (chat opts out via `deriveInboundAgentFromRecipients = false`). A Conversations v1-bridged conversation's first inbound has no recipients: when the ConversationConfiguration has `conversationsV1Bridge.serviceId` (read at startup) and `channelId` is a v1 `CH...`, SMS and WhatsApp read the v1 participants and use the customer's `messaging_binding.proxy_address`; a proxy address that isn't configured drops the message like an unconfigured recipient. If the v1 read fails or no binding matches the author, inbound falls back to a number the participants hold, then the default (RCS and chat always fall back). On bridged conversations only, when no participant holds the agent address but a webhook recipient's `participantId` is an agent, reconciliation moves that agent to the address (PUT) instead of adding a second AI_AGENT. `VoiceChannel.handleIncomingCall` rejects a call to a dialed phone number outside `phoneNumbers` (SIP/`client:` calls are exempt) and, like messaging drops, fires `onError` with `dropped_inbound`. Outbound selects the sender via an optional `from` (defaulting to the channel's default sender), and digital handoff sends from the session's active agent number. A live call resolves `session.aiAgentInfo` from the dialed number (caller ID on outbound); edge cases are in `ConversationRelayProvider.resolveAgentNumber`. Outbound `from` selection is wired for voice
- **Horizontal scaling**: N replicas behind a load balancer, **no shared datastore**.
  - **Messaging is stateless** — `MessagingChannel` keeps no sessions; each webhook derives a `ConversationSession` from the payload, config, and one `listParticipants` call it needs anyway, and hands it to `onMessageReady`. A session lasts one turn, so `session.metadata` doesn't carry to the next message (apps keep cross-turn state themselves, keyed by `conversationId`), and a turn whose `listParticipants` fails is dropped (`onError` with `dropped_inbound`). `conversationMetadata(session)` reads the CO-stored metadata (written at outbound initiation) on any instance. `sendResponse` takes the session (preferred) or a bare id (rebuilds from participants). The idempotency cache is per-process, so a retry landing elsewhere is reprocessed. `getConversationSession()` / `isConversationActive()` / `on('conversationStarted')` are deprecated no-ops on messaging channels.
  - **Voice is instance-local**, correctly: a WebSocket pins a call to one process, and teardown always runs `releaseSession()` (invariant: `tests/helpers/voice-invariants.ts`).
  - **Out-of-band call webhooks** (status/AMD/recording, `<Connect action>`) carry only a `CallSid`. Set `TACConfig.instancePublicDomain` (`TWILIO_INSTANCE_PUBLIC_DOMAIN`) and TAC mints the URLs it controls against it (`TACConfig.voiceCallbackDomain`): the WebSocket and `<Connect action>` URLs always, call-event callbacks only on calls TAC places. Otherwise route by `CallSid` at the balancer, or use `resolveConversationSessionByCallSid()`.
  - **Per-call Media Streams session config requires `instancePublicDomain` with more than one instance**: the config is kept (in an `ExpiringMap`) on the instance that served the TwiML or placed the call; only a token rides the TwiML. A token not held locally logs a warning and the call falls back to the default session config.
  - **Lifecycle analytics** ("Conversation Started"/"Conversation Ended") come from CO webhooks: `PARTICIPANT_ADDED` for the customer, and `CONVERSATION_UPDATED`/CLOSED with `duration_ms` = CO's `updatedAt − createdAt`. Each channel reports "Started" only for its own channel type (`BaseChannel.trackConversationStarted`). CLOSED carries no channel, and TAC makes no API call just for telemetry, so "Ended" has no `channel` (join to "Started" on `conversation_id`) and is reported once per process across channels (`TAC.reportConversationEnded`, 60 s dedupe). The CLOSED participant lookup runs only for a registered `onConversationEnded`, shared via `TAC.listParticipantsShared` (in-flight + 60 s). Relay-only and Media Streams voice report at session start/teardown instead. On chat, customers stay UNKNOWN, so each UNKNOWN non-agent participant counts as a start. `TAC_ANALYTICS_DISABLED=true` turns analytics off. `trackEvent(event, config, properties)` adds `account_sid`, `multi_tenant_enabled` and the SDK identity to every event; `multi_tenant_enabled` is the config's `accountSidInCallbackUrls`, set by the instance cache at build and by the multi-tenant `TACServer` when it serves a TAC.
- **API client architecture** (`packages/core/src/clients/`):
  - `BaseClient` abstract class provides common HTTP functionality using **axios**; Memory, Conversation and Knowledge clients inherit from it
  - **Automatic retry** (axios-retry): 3 retries with exponential backoff; retries idempotent methods on 5xx/429 responses and non-idempotent methods only on network/no-response failures
  - **Timeout**: Fixed 30-second timeout for all requests
  - **Redirect handling**: Follows up to 5 redirects; preserves Authorization header for same-origin redirects only (prevents credential leaks to malicious redirect targets)
  - **Authentication**: Basic Auth with the API key and secret from `TACConfig`, shared across clients
  - **User-Agent**: `twilio-agent-connect-typescript/{version}`
  - **Validation**: Zod schemas validate responses at runtime; `makeRequest<T>()` is generic over the response type
  - **Error logging**: Interceptors log 4xx client errors as warnings, 5xx/network failures as errors
- **Adapter utilities**:
  - **MemoryPromptBuilder** (`adapters/prompt-builder.ts`): Builds formatted LLM prompts from memory and profile data
  - **AdapterOptions** (`adapters/options.ts`): Configuration options for profile trait filtering
  - **buildProfilePrompt** (`lib/conversation-session-helpers.ts`): Helper to build profile section from ConversationSession

## TACServer Configuration

`TACServer` (`packages/server/src/lib/server.ts`) is a Fastify server. Defaults:

```typescript
{
  host: '0.0.0.0',
  port: 8000,
  webhookPaths: {
    conversation: '/webhook',
    twiml: '/twiml',
    // cintel: optional, registered only when set
  },
}
```

It also takes `voiceChannel`, `messagingChannels` (both registered on TAC for you, so they must be built for that TAC: one built for another TAC throws) and `fastify` / `fastifyInstance`. The voice WebSocket and `<Connect action>` paths come from `TACConfig`, not `webhookPaths`.

### Multi-Tenant Mode

`new TACServer({ getTAC })` (instead of `new TACServer(tac, ...)`) serves several Twilio accounts from one server, one TAC per account. It rejects `voiceChannel`/`messagingChannels` (register channels on each tenant's TAC) and takes the voice paths as server options (`voiceWebsocketPath`, `voiceActionPath`, `voiceCallEventPath`), shared by all tenants. A single-tenant server throws when given them (set them on `TACConfig`), and the constructor throws unless given exactly one of a TAC and `getTAC`. Webhooks fan out to a tenant's channels in registration order.

- **Account SID**: the `accountSid` query parameter on URLs TAC mints (the multi-tenant server and the instance cache turn this on for each tenant TAC), else the body: `AccountSid` on form posts, `data.accountId` then `accountId` on JSON. Query and body disagreeing is a 403; missing, malformed or repeated is a 400. Only form and JSON bodies are accepted: bad JSON or a JSON body that is not an object is a 400, another Content-Type a 415, both before the lookup.
- **Signature**: checked with the tenant's auth token. `getTAC` is called with `verify(authToken)`; the cache resolves the tenant, runs it per request, and builds only for a request that passes, so a forged request builds nothing. An unknown account gets the same 403 as a bad signature (`{"error": "Invalid webhook signature"}`); `getTAC` throwing is a 503 (a cache backoff rejection is logged as a one-line `TAC build backing off` warning, any other error as `TAC lookup failed`); a TAC for another account is a 500. A voice route or Conversation Intelligence handler that throws is a 500 `{"error": "Internal server error"}`, and a Conversation Intelligence webhook for a tenant without Conversation Intelligence is a 400 (both Conversation Intelligence answers hold in single-tenant mode too). The voice WebSocket is checked before the upgrade, in a route-level `preValidation` hook, and a rejected one is refused at the handshake with an HTTP status, never upgraded: 403 `{"error": "Invalid webhook signature"}` for a missing host, a missing, malformed or repeated `accountSid`, a missing or bad signature or an unknown account; 503 `{"error": "Service unavailable"}` when `getTAC` throws or returns another account's TAC, or the tenant's voice channel is missing or on other paths; 500 `{"error": "Internal server error"}` when a check throws (logged as `WebSocket connection failed`). It accepts a signature over the URL with the query as params, or over the full URL exactly as sent (raw path and query). Single-tenant mode refuses a missing host or a bad signature with the same 403, answers 503 with no voice channel, and 500 when a check throws.
- **`createTACInstanceCache()`** (`packages/core/src/lib/tac-instance-cache.ts`) builds `getTAC` from `getTACConfigurationForAccountSid` (returns `{ config, context }`, with `config` a `TACConfig` or its fields, or `undefined`/`null` for an account that is not a tenant; anything else is a `TypeError`) and `configureTACInstance(tac, accountSid, context)`. It tags each TAC's callback URLs with `accountSid` (on a copy of a `TACConfig` the app passed), masks an app `logger` with `withScrubbing`, gives each TAC `logger.child({ accountSid })`, caches unknown accounts (`unknownAccountTtlMs`; a "not a tenant" answer also clears the account's backoff), backs off per account after a failed build (`buildRetryBackoffMs` `initial` 1 s doubling to `max` 60 s; an unset one moves only to resolve a conflict with the other; no retry; each wait jittered down to half; a failure is forgotten at the first sweep one backoff period past its retry time), remembers at most 10,000 unknown or failed accounts (oldest dropped), and evicts the least recently used idle TAC (ties in insertion order) above `maxTenants` (500) or after `idleTimeoutMs` (30 min). Times are measured on `performance.now()`, so a wall-clock jump evicts nothing. The tenant's config is validated in the build, after the signature check, so a forged request for a tenant with a broken config gets the same 403 as any forged request and backs nothing off; a missing or non-string auth token counts as a failed check. Options are checked at construction (finite numbers, integer `maxTenants`, `sweepIntervalMs` at most 2147483647; `null` is rejected, not defaulted), with the same messages as Python. Measured cost is ~7 KB per voice-only TAC and ~25 KB orchestrated. `invalidate()` drops a tenant after a config change; `warm()` builds a list up front and reports `ready`/`unknown`/`failed` in input order. An evicted or invalidated TAC is forgotten, not shut down, and one the app still holds keeps working; `shutdown()` forgets every TAC and flushes analytics, and does not end live calls, so call it only after the server stops and calls drain. A failed sweep is logged and the next one runs.
- **Activity tracking**: the server marks a TAC busy for each request and each open voice WebSocket (`tac.trackActivity()`); the cache never evicts a busy TAC.
- **Logs**: after resolving the Account SID, the server sets `request.log = request.log.child({ accountSid })` and route handlers log through `request.log`, so their records carry the tenant (single-tenant `request.log` stays untagged). On a TAC's first request the server also calls `tac.tagLogsWithAccountSid()`: `TAC.logger` is wrapped with `withLogTags` over a per-TAC tag map read at log time, so a TAC from a custom `getTAC` and every child made from its logger (clients, channels, providers) carry `accountSid` from then on; keys the logger is already bound to (a cache-built TAC's `child({ accountSid })`) aren't repeated. The cache-wide all-busy warning carries no tenant and is logged once per stretch over the cap. Rejection logs carry `path` (no query). Event messages and fields match the Python SDK.
- **Analytics** is one client per process: the cache never shuts a TAC down, and the server flushes once on shutdown, as does `cache.shutdown()`.
- **Media Streams is not supported** in multi-tenant mode: `<Stream url>` rejects query strings, so its URL is never tagged. URLs the app overrides are not tagged either: a ConversationRelay WebSocket URL the app supplies (its own TwiML, or a `websocketUrl` override in TAC's TwiML options or customizer) must carry `?accountSid=AC...`, or the upgrade is refused. The `<Connect action>` URL needs no tag: `AccountSid` is in the body. Tagging (`tagCallbackUrl` in `lib/config.ts`) changes only the query: it replaces the first `accountSid` in place (dropping any others; names compared percent-decoded) or appends one, and leaves scheme, host, port, path, fragment and every other parameter exactly as written.

**See full example**: `getting_started/examples/features/multi-tenant/`

### Customizing Voice TwiML

The default greeting (`DEFAULT_WELCOME_GREETING` in `channels/voice/conversation-relay/twiml.ts`) and other ConversationRelay attributes are set on the voice channel, not the server. TACServer no longer accepts `conversationRelayConfig`; its schema rejects it.

```typescript
const voiceChannel = new VoiceChannel(tac, {
  defaultTwimlOptions: {
    welcomeGreeting: 'Welcome to our support line!',
    interruptible: 'speech',
  },
});
voiceChannel.onInboundCallTwiml(async req => ({ /* per-call overrides */ }));
```

Outbound calls take per-call `twimlOptions`. **See full example**: `getting_started/examples/features/voice-twiml-customization.ts`

## Memory Retrieval Control

Channels support `memoryMode` to control automatic memory fetching (invalid values throw):

```typescript
const smsChannel = new SMSChannel(tac, { memoryMode: 'always' });
const whatsappChannel = new WhatsAppChannel(tac, { memoryMode: 'always' });
const voiceChannel = new VoiceChannel(tac, { memoryMode: 'never' }); // default
```

- **`"never"` (default)**: No automatic fetching. Use `tac.retrieveMemory()` in callbacks for conditional retrieval.
- **`"always"`**: Automatically fetches memory (using the message as query) for every inbound message. Available in `onMessageReady` callback's `memory` parameter.
- **`"once"`** (**Voice only**): Fetches memory once at conversation start with no query and caches it on the session. Subsequent messages reuse the cache until the conversation becomes INACTIVE (Conversation Orchestrator refreshes memory on that transition), after which the next message re-fetches. The fetch also omits `conversationId`: with no query it would only trigger Memory's server-side query expansion (an extra LLM call), so results come back by recency. `"always"` still sends it. It needs a session outliving one request, which only voice has — on messaging channels it is deprecated (removed in 3.0): the `MessagingChannel` constructor warns and runs it as `"always"`.
- **Profile traits**: `retrieveMemory()` also fetches the profile (`memoryConfig.traitGroups`) into `session.profile`, which `buildProfilePrompt()` renders; recall itself never returns traits. It is one extra API call, made in parallel with the recall and skipped when `session.profile` is already set. Messaging sessions last one turn, so on messaging channels it runs on every inbound message; voice with `"once"` pays it once per call. Set `memoryConfig.fetchProfileTraits: false` to skip it. A failed fetch is logged and memory retrieval continues without traits.
- `memoryConfig.communicationsLimit` therefore defaults to **0**, as in the Memory API and Python SDK. Above 0, Memory requires `conversationId` on every `/Recall`, so raising it makes `"once"` fetches fail with a 400 and fall back to the Conversations API.

## Testing

Tests live in `tests/` and use Vitest (globals, node environment). `tests/setup.ts` sets `TAC_ANALYTICS_DISABLED=true`, and `vitest.config.ts` maps the same `@twilio/tac-*` aliases as the build. Tests should:
- Mock HTTP with `axios-mock-adapter` (or `vi.mock`) rather than calling Twilio
- Use `tests/helpers/tac.ts` to build a TAC instance, and the voice invariants in `tests/helpers/voice-invariants.ts` after tests that end a call

`e2e/` is a separate, live suite mirroring the Python SDK's: `npm run e2e` (or the `/e2e` skill, `.claude/skills/e2e/`) starts an example from `getting_started/examples` unchanged on port 8000 and texts and calls it from a customer number in `e2e/.env`, through a tunnel the user runs. It costs a few cents a run and is not part of `npm test` or CI. Only examples that answer without an LLM are covered (`overview.ts`, SMS and voice).

CI (`.github/workflows/ci.yml`) runs lockfile hygiene, lint + format check, typecheck, tests on Node 22.13 and 24, and a package build that smoke-imports `dist/`.

## Documentation

- The public API reference is published at https://twilio.github.io/twilio-agent-connect-typescript/, versioned with `@shipgirl/typedoc-plugin-versions` and deployed from `.github/workflows/docs.yml` on each GitHub release.
- The reference is generated from TSDoc comments by TypeDoc (Material theme), so **TSDoc comments are published documentation**. Write them for both source readers and the rendered site.
- Tag internal-facing public members (ones consumers shouldn't call) with `@internal` so `excludeInternal` drops them from the published reference; keep those tags accurate when adding, renaming, or changing the visibility of such members.
- Verify docs changes with `npm run docs`. See `DEVELOPMENT.md` for building the docs locally.

## Releases, Skills and PRs

- `/create-release-pr` (`.claude/skills/create-release-pr/`) bumps the version in `package.json` and opens a release PR. `.github/workflows/release.yml` publishes to npm (with provenance) when a GitHub release is published.
- `/e2e` (`.claude/skills/e2e/`) checks the env files, runs the live e2e suite and reports the run in chat.
- `/sync-to-python-sdk` (`.claude/skills/sync-to-python-sdk/`) ports a merged change to twilio-agent-connect-python. Behavior changes should land in both SDKs.
- When creating PRs, read and fill in `.github/PULL_REQUEST_TEMPLATE.md`.

## Common Pitfalls

1. **`packages/*` are aliases, not npm packages** - import from `twilio-agent-connect` in apps and examples.
2. **Voice TwiML options live on `VoiceChannel`** - TACServer rejects `conversationRelayConfig`.
3. **Messaging sessions last one turn** - don't keep cross-turn state in `session.metadata`; key it by `conversationId` yourself.
4. **`"once"` memory is voice-only** - on messaging channels it warns and runs as `"always"`.
5. **Multi-tenant `getTAC` must return a fully set-up TAC** - channels registered and fast on repeat calls; `createTACInstanceCache()` does both. `createTACInstanceCache()` tags each TAC's callback URLs from the start. A TAC from your own `getTAC` is tagged from its first request, so URLs it builds before that, such as a cold outbound call, carry no `accountSid`.
6. **Keep the Python SDK in sync** - a public behavior change here needs a matching change there.

## Related Documentation

- TAC Python SDK: [twilio-agent-connect-python](https://github.com/twilio/twilio-agent-connect-python)
- Product docs: [twilio.com/docs/conversations/agent-connect](https://www.twilio.com/docs/conversations/agent-connect)
- Examples: `getting_started/examples/`
- Development guide: `DEVELOPMENT.md`
- Published API reference: [twilio.github.io/twilio-agent-connect-typescript](https://twilio.github.io/twilio-agent-connect-typescript/)
