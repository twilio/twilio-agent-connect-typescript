# Contributing to `twilio-agent-connect-typescript`

We'd love for you to contribute to our source code and to make `twilio-agent-connect-typescript` even better than it is today! Here are the guidelines we'd like you to follow:

- [Code of Conduct](#code-of-conduct)
- [Question or Problem?](#got-an-apiproduct-question-or-problem)
- [Issues and Bugs](#found-an-issue)
- [Feature Requests](#want-a-feature)
- [Documentation Fixes](#want-a-doc-fix)
- [Submission Guidelines](#submission-guidelines)
- [Coding Rules](#coding-rules)
- [Security](#security)

## Code of Conduct

Help us keep this project open and inclusive. Please be kind and considerate of other developers, and treat all community members with respect.

## Got an API/Product Question or Problem?

If you have questions about how to use the SDK, please check out the [README](README.md) and [Getting Started guide](getting_started/README.md) first.

If you still need help, reach out to [Twilio Support](https://www.twilio.com/help/contact). GitHub issues are reserved for bug reports and feature requests, not general support questions.

## Found an Issue?

If you find a bug in the source code or a mistake in the documentation, you can help us by submitting an issue to our [GitHub Repository][github]. Even better, you can submit a Pull Request with a fix.

## Want a Feature?

You can request a new feature by submitting an issue to our [GitHub Repository][github].

If you would like to implement a new feature then consider what kind of change it is:

- **Major Changes** should be discussed first in an issue so that we can coordinate efforts, prevent duplication of work, and help you craft the change so that it is successfully accepted into the project.
- **Small Changes** can be crafted and submitted to the [GitHub Repository][github] as a Pull Request.

## Want a Doc Fix?

If you want to help improve the docs, create an issue or submit a Pull Request with your proposed changes.

## Submission Guidelines

### Submitting an Issue

Before you submit your issue, search the archive — maybe your question was already answered.

If your issue appears to be a bug, and hasn't been reported, open a new issue. Help us maximize the effort we can spend fixing issues and adding new features by not reporting duplicate issues. Providing the following information will increase the chances of your issue being dealt with quickly:

- **Overview of the Issue** - if an error is being thrown, include the stack trace
- **Motivation / Use Case** - explain why this is a bug for you
- **SDK Version** - which version of the SDK are you using?
- **Node.js Version** - which version of Node.js are you running? (must be 22.13.0+)
- **Operating System** - if relevant
- **Reproduce the Error** - provide steps or an isolated code snippet that reproduces the issue
- **Related Issues** - has a similar issue been reported before?
- **Suggest a Fix** - if you can't fix the bug yourself, perhaps you can point to what might be causing the problem

### Submitting a Pull Request

Before you submit your Pull Request (PR) consider the following:

1. Search [GitHub](https://github.com/twilio/twilio-agent-connect-typescript/pulls) for an open or closed PR that relates to your submission. You don't want to duplicate effort.

2. Fork the repo and create a new branch from `main`:

   ```shell
   git checkout -b my-fix-branch main
   ```

3. Install dependencies:

   ```shell
   npm install
   ```

4. Make your changes, **including appropriate test cases**.

5. Follow our [Coding Rules](#coding-rules).

6. Run the full validation suite and ensure all checks pass:

   ```shell
   npm run build && npm run lint && npm run format:check && npm run typecheck && npm test
   ```

7. Commit your changes with a descriptive commit message.

8. Push your branch to GitHub:

   ```shell
   git push origin my-fix-branch
   ```

9. Open a Pull Request against `main` and fill out the [PR template](.github/PULL_REQUEST_TEMPLATE.md).

For detailed information about the monorepo structure, workspace dependencies, and development workflow, see [DEVELOPMENT.md](DEVELOPMENT.md).

After your pull request is merged, you can safely delete your branch and pull the changes from the main (upstream) repository.

## Coding Rules

To ensure consistency throughout the source code, keep these rules in mind as you are working:

- **Tests** - All features or bug fixes must be tested. Write tests using [Vitest](https://vitest.dev/).
- **Type Safety** - Code must pass `npm run typecheck` (TypeScript strict mode).
- **Linting** - Code must pass `npm run lint` (ESLint with `@typescript-eslint`).
- **Formatting** - Code must pass `npm run format:check` (Prettier — single quotes, trailing commas, 100 char width). Run `npm run format` to auto-fix.
- **ESM Only** - This project uses ES modules exclusively. No CommonJS.
- **Naming** - PascalCase for classes, camelCase for functions and variables.
- **Validation** - Use [Zod](https://zod.dev/) for runtime validation and type inference.

## Security

### Secure Coding Practice

Contributions follow the [OWASP Secure Coding Practices Quick Reference Guide](https://owasp.org/www-project-secure-coding-practices-quick-reference-guide/), plus these project rules:

- **Validate inbound Twilio requests** - `TACServer` (`packages/server/src/lib/server.ts`) checks the `X-Twilio-Signature` of every route it registers (conversation webhook, TwiML, ConversationRelay action, call status/AMD/recording callbacks, Conversation Intelligence webhook) and of the voice WebSocket handshake, against the configured Auth Token. Validation is always on and fails closed: an HTTP request with a missing or invalid signature, or a form body that repeats a parameter name, gets a 403, a JSON body is accepted only when it is signed through a `bodySHA256` query parameter, and a WebSocket handshake with a missing or invalid signature is refused with 403 before the upgrade. Give any new inbound route in `TACServer` the same `authorize` route options (the `authorizeRequest` preHandler). Routes an app adds on `server.fastify` are not validated by TAC.
- **Check each tenant's signature with its own token** - In multi-tenant mode (`new TACServer({ getTAC })`), `TACServer` accepts only form and JSON bodies, reads the Account SID (the `accountSid` query parameter, else the body), refuses a malformed, repeated or mismatched one, and checks the signature with that tenant's Auth Token, all before a handler runs. `getTAC` is passed `verify(authToken)`, so a forged request builds no TAC, and an unknown account gets the same 403 as a bad signature.
- **Keep content and credentials out of logs** - Never log message bodies, transcripts, memory queries or results, tool arguments or results, DTMF digits, credentials or `Authorization` headers, or unmasked phone numbers and emails. Log through a logger from `createLogger()` (`packages/core/src/lib/logger.ts`), or the app logger TAC and the instance cache wrap the same way, which scrubs phone and email patterns as a safety net; mask any address you do need with `maskPhone`, `maskEmail` or `maskAddress`, and TwiML with `redactTwimlParameters` (`packages/core/src/util/log-redaction.ts`). Log a caught HTTP error with `errorLogFields()`, which keeps its message, code and status and drops the request config.
- **Credentials come from configuration** - Twilio credentials come only through `TACConfig` or `TACConfig.fromEnv()`. The Media Streams OpenAI providers take the OpenAI API key from `openaiApiKey` in their provider config, or the `OPENAI_API_KEY` environment variable. Never put real credentials in code, examples, tests or fixtures: use obvious placeholders such as `SK123` or `test_token_123`, and keep `.env` files out of commits. Secret scanning with push protection is enabled on this repository.
- **Call fixed hosts** - The API clients start every request at a fixed `https://` Twilio host (`https://<product>.twilio.com`, or `https://<product>.<region>.twilio.com` with a `region` validated as a DNS label), and the Media Streams providers connect to fixed `wss://api.openai.com` endpoints. Usage analytics go to Segment unless `TAC_ANALYTICS_DISABLED=true`. These are fixed starting points, not an enforced allow-list: `BaseClient` follows up to five redirects to any host, and only re-sends the `Authorization` header to the same origin. Never build a host from webhook, message or tool input.
- **Validate input at the boundary** - Parse external input (API responses, WebSocket messages, new webhook fields) with a Zod schema from `packages/core/src/types`, as the API clients and the ConversationRelay WebSocket handler do, rather than casting it. In new code, URL-encode (`encodeURIComponent`) or validate an ID before putting it in a URL path.
- **Locked and pinned dependencies** - Dependencies are locked in `package-lock.json`, and CI installs with `npm ci`, so commit the lock file with any dependency change. Dependabot opens weekly update PRs for npm (the root and each example) and GitHub Actions, and security updates are applied promptly. GitHub Actions are pinned to full commit SHAs with the version in a comment; pin new ones the same way.
- **Reviewed changes only** - `main` takes changes only through pull requests, with a code owner's approval (new pushes dismiss earlier approvals) and the required `All Checks Passed` status check. Force pushes to and deletion of `main` are blocked.

### Security Tests

These tests run in CI with the rest of `npm test`:

- **Signature validation**
  - `tests/server.test.ts` - `TACServer Webhook Validation` (invalid and valid signatures; the `/twiml` and ConversationRelay action routes; a JSON body checked with `validateRequestWithBody` through `bodySHA256`, and rejected without it; form bodies checked as signed parameters; the URL rebuilt behind proxies; routes added on `server.fastify` left alone) and `TACServer WebSocket signature validation` (a missing or invalid signature, or a missing host, is rejected).
  - `tests/server-unsigned-requests.test.ts` - `TACServer rejects unsigned requests` (the call status, AMD and recording callbacks and the Conversation Intelligence webhook return 403).
  - `tests/voice-channel.test.ts` - `handleConversationRelayCallback()` › `returns 403 on AccountSid mismatch without cleaning up`.
  - `tests/multi-tenant-server.test.ts` - `inbound call TwiML` (a bad signature, an unknown account and a query/body mismatch get the same 403; an unparsable host is a 403), the Account SID tests in `callbacks on URLs TAC minted` (a repeated, malformed or newline-padded SID is a 400 with no lookup), the `rejects ... before the lookup` body tests, and `with createTACInstanceCache` (a forged request or WebSocket builds no TAC; a forged request for a tenant whose config is invalid gets 403, not 503; a tenant with a missing or non-string auth token gets 403 and builds nothing) and `tests/tac-instance-cache.test.ts` (`builds nothing and backs nothing off for a forged request to a tenant with an invalid config`, `does not verify a request when the auth token is ...`).
- **Log hygiene and redaction**
  - `tests/logging.test.ts` - `logging hygiene` (Recall queries and message text aren't logged; addresses are masked in channel logs, app-supplied loggers and Fastify request logs).
  - `tests/tac-instance-cache.test.ts` - `masks its own logs when given an app logger`.
  - `tests/pii.test.ts` - `PII masking` (the mask helpers, `redactTwimlParameters`, `scrubPii`/`scrubObject`, the Pino hook, and masked addresses in channel log output).
  - `tests/media-streams-shared.test.ts`, `tests/openai-realtime-provider.test.ts` and `tests/gpt-live-provider.test.ts` - the `logs only the type of a ... parse error, which quotes its input` tests (tool arguments and frames aren't logged).
- **Credentials not logged or leaked**
  - `tests/handoff.test.ts` - `handoff failure logging` (a failed Studio request logs only its message, code and status).
  - `tests/twilio-request-error-logging.test.ts` - `Twilio REST request failures are logged without request config`.
  - `tests/multi-tenant-server.test.ts` - the `logs a failed HTTP request ... without its request config` tests (TwiML, ConversationRelay and call event callbacks, the conversation webhook and the voice WebSocket).
  - `tests/base-client.test.ts` - `redirect handling` (the `Authorization` header isn't forwarded on a cross-origin redirect).
  - `tests/twilio-setup-error-serializer.test.ts` - the setup wizard's error serializer drops the request config that carries the `Authorization` header.
- **Outbound hosts**
  - `tests/twilio-setup-url-validation.test.ts` - `validateOperationStatusUrl` (the setup wizard follows only `https://` operation URLs on its allow-listed Twilio hosts, and rejects lookalike hosts, other ports and path traversal).
  - `tests/config.test.ts` - `TACConfig` › `constructor` › `should reject invalid region values`.
- **Inbound sender allow-list** - `tests/voice-channel.test.ts` (`dialed-number allowlist`), and the `drops an inbound message addressed to an unconfigured ...` tests in `tests/sms-channel.test.ts`, `tests/rcs-channel.test.ts` and `tests/whatsapp-channel.test.ts`.

New security-relevant behaviour comes with a test listed here.

[github]: https://github.com/twilio/twilio-agent-connect-typescript
