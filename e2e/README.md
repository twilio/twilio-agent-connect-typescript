# Live end-to-end tests

These tests run the examples in `getting_started/examples` unchanged against real
Twilio. Another Twilio number plays the customer: the test texts or calls the agent
number from it, and the example running locally answers through Conversation
Orchestrator (SMS) or ConversationRelay (voice) and a public tunnel.

```
SMS:   customer ──SMS──► Twilio ──► CO webhook ──► tunnel ──► example (local TAC server)
          ▲                                                            │
          └────── test polls the Messages API for the reply ◄──────────┘

Voice: customer ──call──► Twilio ──voice webhook──► tunnel ──► example /twiml
                            │                                     │
                            ConversationRelay ◄──WebSocket, tunnel─┘
                            │ records each turn in CO
                            ▼
          test polls the CO conversation for the call's turns
```

A spoken reply can't be read back like an SMS, so the voice test checks the call's
turns in the CO conversation instead: what the customer said, as ConversationRelay
transcribed it, and what the agent answered.

They are not part of `npm test` or CI. Each run sends a few real SMS and places a
short call, which costs a few cents. This suite mirrors the
[Python SDK's](https://github.com/twilio/twilio-agent-connect-python/tree/main/e2e).

## Setup

The examples run as a user would run them, with their own env file. Set them up first
(`getting_started/README.md`): `getting_started/examples/.env` needs the usual TAC
variables (`TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_API_KEY`,
`TWILIO_API_SECRET`, `TWILIO_PHONE_NUMBER`, `TWILIO_CONVERSATION_CONFIGURATION_ID`) and
`TWILIO_VOICE_PUBLIC_DOMAIN`, the public domain your tunnel forwards. The Conversation
Orchestrator configuration's status callback must be `https://<domain>/webhook`, and its
SMS capture rules must cover the agent number. For the voice test, the agent number's
voice webhook must be `https://<domain>/twiml` (POST).

The customer side is the suite's own, in `e2e/.env` (gitignored):

```bash
cp e2e/.env.example e2e/.env
```

- `E2E_CUSTOMER_NUMBER`: the number that plays the customer. It needs no webhook and
  must not be `TWILIO_PHONE_NUMBER`.
- `E2E_CUSTOMER_ACCOUNT_SID`, `E2E_CUSTOMER_API_KEY`, `E2E_CUSTOMER_API_SECRET`: the
  account that number is on, used to send from it and read the replies. The key needs
  to create and read Messages and Calls.

Both files use the same variables as the Python SDK's, so if you already run its suite
you can reuse its `getting_started/examples/.env` and `e2e/.env`.

Which account the customer number is on is your choice:

- **Another account or a subaccount** (recommended): each message gets one reply, as a
  real customer's would.
- **The agent's own account**: fill in the same account's values. It works, but the
  agent replies twice to each message; see "Known behavior" below.

You also need **ngrok** or a similar tunneling tool, running before the suite and
forwarding that domain to port 8000, where the examples listen (TACServer's default),
for example `ngrok http --url=<domain> 8000`. The suite doesn't start or check it.
Stop anything else using that port.

## Run

With the tunnel running, in Claude Code run `/e2e` (optionally `/e2e <name>` to select
tests). It checks both env files, runs the suite and reports the run in chat. Without
Claude:

```bash
npm run e2e
```

Pass extra Vitest arguments after `--`, for example `npm run e2e -- -t "over SMS"` to run
only the tests whose name matches.

## Layout

- `harness/example.ts`: runs an example from `getting_started/examples` unchanged, in its
  own process, as the agent: tsx with `getting_started/examples/tsconfig.json`, as
  `npm run example -- <file>` runs it. It reads
  `getting_started/examples/.env` itself, just as when you run it by hand.
- `harness/customer.ts`: texts and calls the agent from the customer number, and polls
  for SMS replies.
- `harness/agent.ts`: reads the agent's account with the examples' credentials: the agent
  side of a call and the call's turns in its CO conversation.
- `env.ts`: loads the agent side from `getting_started/examples/.env` and reads the
  customer side from `e2e/.env` without passing it to the examples.
- `examples.e2e.ts`: one test per example and channel, grouped in a `describe` named by
  the example's path from the repo root. Only examples that answer without an LLM are
  covered (for now `overview.ts`, over SMS and voice).
- `vitest.config.ts`: the suite's own Vitest config, so `npm test` never runs it.

## Known behavior: same account, two replies

This applies only to SMS, and only when the customer number is on the agent's account.

Twilio keeps one Message record per side of an SMS that is on your account. A real
customer's phone isn't on your account, so their SMS to the agent is one `inbound`
record. A customer number on the same account makes each SMS two records with the same
From and To: the customer side's `outbound-api` and the agent side's `inbound`. CO's
SMS capture rules match on From and To, not direction, so both match
`* → agent number`, CO adds two communications, and the agent replies twice.

Tests match on the first reply, so they pass. The second webhook usually reaches the
example after the test has stopped it, so a passing run also leaves a webhook error
(11200) in the Twilio Console Debugger. A customer number on another account or a
subaccount avoids both.

## Adding a test

Each test runs one example. Add it to `examples.e2e.ts`, in a `describe` named by the
example's path from the repo root: call `runExample('getting_started/examples/<file>.ts')`,
then drive the customer:

- **SMS**: `customer().sendSms()` / `waitForSms()`. Include a `nonce()` in every message
  so the test only matches its own replies.
- **Voice**: `customer().call()`, then `agentAccount().waitForInboundCall()` and
  `waitForVoiceTurns()`; hang up with `hangUp()` in a `finally`. The call scopes the
  turns, so no nonce is needed. Speech recognition may vary in case and punctuation, so
  match what the customer said loosely.

Name the test with the channel, then what it checks after a colon: the `/e2e` report
uses the `describe` and test names as the feature description. Only examples that answer
without an LLM can be asserted exactly.
