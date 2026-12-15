/**
 * Example: One server, many Twilio accounts
 *
 * A single TACServer answers webhooks for several Twilio accounts. Each
 * account gets its own TAC (its own credentials, channels and callbacks),
 * built the first time a request for that account arrives and cached after.
 *
 * Key concepts:
 * 1. `createTACInstanceCache()` turns "how do I configure account X?" into a
 *    `getTAC(accountSid)` function. It caches each TAC, evicts idle ones, and
 *    remembers unknown accounts for a minute so they cannot force lookups.
 * 2. `new TACServer({ getTAC })` switches the server to multi-tenant mode. It
 *    reads the Account SID from the request, validates the Twilio signature
 *    with that account's auth token, and hands the request to that account's
 *    TAC. Unknown accounts get the same 403 as a bad signature.
 * 3. Channels and callbacks are set up per account in `configureTACInstance`.
 *
 * Tenants are read from `tenants.json` next to this file (or the file named by
 * `TENANTS_FILE`). Copy `tenants.example.json` and fill in each account. In
 * production, look tenants up in your database or secrets store instead.
 *
 * Env vars:
 * - TWILIO_VOICE_PUBLIC_DOMAIN (ngrok or similar), shared by every tenant; voice
 *   is served only when it is set
 * - TENANTS_FILE (optional)
 *
 * Usage (from the repository root):
 *   npm run example -- getting_started/examples/features/multi-tenant/app.ts
 */

import { readFileSync } from 'node:fs';
import { config as loadEnv } from 'dotenv';
import { z } from 'zod';
import {
  createTACInstanceCache,
  SMSChannel,
  TACServer,
  VoiceChannel,
  type TACConfigInput,
} from 'twilio-agent-connect';

loadEnv({ path: new URL('../../.env', import.meta.url) });

// Each tenant's `config` is validated by the cache when its TAC is built.
const TenantSchema = z.object({
  name: z.string(),
  greeting: z.string(),
  config: z.record(z.string(), z.unknown()),
});
type Tenant = z.infer<typeof TenantSchema>;

const tenantsFile = process.env.TENANTS_FILE ?? new URL('tenants.json', import.meta.url);
const tenants = z
  .record(z.string(), TenantSchema)
  .parse(JSON.parse(readFileSync(tenantsFile, 'utf8')));
const voicePublicDomain = process.env.TWILIO_VOICE_PUBLIC_DOMAIN;

const tacs = createTACInstanceCache<Tenant>({
  getTACConfigurationForAccountSid: accountSid => {
    const tenant = tenants[accountSid];
    if (!tenant) return undefined;
    const config = tenant.config as Omit<TACConfigInput, 'accountSid'>;
    return {
      config: { ...config, ...(voicePublicDomain && { voicePublicDomain }) },
      context: tenant,
    };
  },

  configureTACInstance: (tac, _accountSid, tenant) => {
    if (voicePublicDomain) {
      tac.registerChannel(
        new VoiceChannel(tac, { defaultTwimlOptions: { welcomeGreeting: tenant.greeting } })
      );
    }
    // SMS arrives through Conversation Orchestrator, so it needs a conversation configuration.
    if (tac.isOrchestratorEnabled()) {
      tac.registerChannel(new SMSChannel(tac));
    }

    tac.onMessageReady(({ message }) => {
      // Call your LLM here, with a prompt and tools chosen for this tenant.
      return `[${tenant.name}] You said: ${message}`;
    });
  },
});

// Build every known tenant up front so the first call to each is not slowed
// by a cold start. Optional: getTAC builds on demand either way.
const warmed = await tacs.warm(Object.keys(tenants));
console.log(
  `Tenants ready: ${warmed.ready.length}, unknown: ${warmed.unknown.length}, failed: ${warmed.failed.length}`
);

const server = new TACServer({ getTAC: tacs.getTAC });
// Runs when the server closes. On a shutdown signal, that is after open calls have drained.
server.fastify.addHook('onClose', () => tacs.shutdown());

await server.start();
