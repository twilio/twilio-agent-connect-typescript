import { timingSafeEqual } from 'node:crypto';
import Fastify, {
  FastifyError,
  FastifyInstance,
  FastifyServerOptions,
  FastifyRequest,
  FastifyReply,
} from 'fastify';
import formbody from '@fastify/formbody';
import websocket from '@fastify/websocket';
import gracefulShutdown from 'fastify-graceful-shutdown';
import type { WebSocket } from 'ws';
import twilio from 'twilio';

import {
  twiMLRequestFromForm,
  CALL_EVENT_KINDS,
  DEFAULT_VOICE_PATHS,
  callEventPathFor,
  errorLogFields,
  shutdownAnalytics,
  TACBuildBackoffError,
  trimVoicePath,
} from '@twilio/tac-core';
import type { CallEventKind } from '@twilio/tac-core';
import { TAC, VoiceChannel, MessagingChannel, createLogger } from '@twilio/tac-core';
import type { SignatureCheck } from '@twilio/tac-core';

/**
 * Server configuration options
 */
export interface TACServerConfig {
  /**
   * Fastify server options (ignored if `fastifyInstance` is provided).
   *
   * The default Fastify logger masks phone numbers and emails. A `logger` or
   * `loggerInstance` set here replaces it and is not masked, unless it is
   * `loggerInstance: createLogger()`.
   */
  fastify?: FastifyServerOptions;

  /**
   * Pre-configured Fastify instance to mount TAC routes onto.
   *
   * Use this to control construction-time settings (logger, `trustProxy`,
   * schema, ...) or to register your own plugins/hooks before TAC's
   * routes are set up. If provided, the `fastify` options field is
   * ignored. TAC does not mask this instance's logs; create it with
   * `loggerInstance: createLogger()` to mask phone numbers and emails.
   */
  fastifyInstance?: FastifyInstance;

  /** Host to bind the server to (default: '0.0.0.0') */
  host?: string;

  /** Port to bind the server to (default: 8000) */
  port?: number;

  /**
   * Custom server-only webhook paths. The voice WebSocket and ConversationRelay
   * action callback paths live on `TACConfig` (`voiceWebsocketPath` /
   * `voiceActionPath`) because they're consumed by the voice channel regardless
   * of which web framework is used; this server reads them from there.
   */
  webhookPaths?: {
    /**
     * @deprecated Use `conversation` instead. This field will be removed in a future version.
     * If both `messaging` and `conversation` are set, `conversation` takes precedence.
     */
    messaging?: string;
    conversation?: string;
    twiml?: string;
    /** Path for Conversation Intelligence webhook (optional - only registered if provided) */
    cintel?: string;
  };

  /**
   * Voice channel to serve. The server registers it on TAC (see
   * {@link TAC.registerChannel}), so it doesn't need registering separately.
   * Defaults to the voice channel already registered on TAC, if any.
   */
  voiceChannel?: VoiceChannel;

  /**
   * Messaging channels to serve; conversation webhooks are fanned out to all of
   * them. The server registers each on TAC (see {@link TAC.registerChannel}), so
   * they don't need registering separately. Defaults to the SMS, RCS, Chat and
   * WhatsApp channels already registered on TAC.
   */
  messagingChannels?: MessagingChannel[];
}

/** A signature check that runs once per auth token and records whether any failed. */
function memoized(check: SignatureCheck): SignatureCheck & { rejected: boolean } {
  const results = new Map<string, boolean>();
  const verify = Object.assign(
    (authToken: string): boolean => {
      let ok = results.get(authToken);
      if (ok === undefined) {
        ok = check(authToken);
        results.set(authToken, ok);
        if (!ok) verify.rejected = true;
      }
      return ok;
    },
    { rejected: false }
  );
  return verify;
}

/**
 * Returns the TAC serving an Account SID, or `undefined` when the account is
 * not a tenant. See {@link MultiTenantTACServerConfig.getTAC}.
 */
export type GetTAC = (
  accountSid: string,
  verify: SignatureCheck
) => Promise<TAC | undefined> | TAC | undefined;

/**
 * Configuration for a multi-tenant {@link TACServer}: one server, one set of
 * webhook URLs, and one TAC per tenant, chosen by each request's Account SID.
 */
export interface MultiTenantTACServerConfig extends Omit<
  TACServerConfig,
  'voiceChannel' | 'messagingChannels'
> {
  /**
   * Returns the tenant's TAC for an Account SID, or `undefined` for an account
   * that is not a tenant (the request gets a 403). Use
   * `createTACInstanceCache(...).getTAC`, or your own function. A TAC it
   * returns must:
   *
   * - have its channels registered (`tac.registerChannel(...)`), since the
   *   server routes each request to the tenant TAC's channels;
   * - come back fast on repeat calls.
   *
   * It is passed `verify(authToken)`, which checks the request's signature.
   * The server checks the returned TAC's token itself too, but by then a TAC
   * exists: call `verify` before building one, as `createTACInstanceCache`
   * does, so a forged request builds nothing. Return `undefined` when it fails.
   *
   * `createTACInstanceCache()` tags each TAC's callback URLs with `accountSid`
   * from the start. The server tags a TAC from your own `getTAC` from its first
   * request, so URLs it builds before that, such as a cold outbound call, carry
   * no `accountSid`.
   *
   * A throw answers the request with 503.
   */
  getTAC: GetTAC;

  /**
   * Voice route paths. Each tenant's `TACConfig` must use the same values
   * (requests for a tenant whose paths differ get a 500). Read like
   * `TACConfig`'s: trimmed, and empty or unset means `TACConfig`'s default.
   */
  voiceWebsocketPath?: string;
  /** See {@link voiceWebsocketPath}. */
  voiceActionPath?: string;
  /** See {@link voiceWebsocketPath}. */
  voiceCallEventPath?: string;
}

/** The TAC and channels one request is served by. */
interface RequestTarget {
  tac: TAC;
  voiceChannel: VoiceChannel | undefined;
  /** All channels that need webhook processing (voice + messaging) */
  webhookChannels: (VoiceChannel | MessagingChannel)[];
}

const ACCOUNT_SID_PATTERN = /^AC[0-9a-fA-F]{32}$/;

const VOICE_PATH_KEYS = ['voiceWebsocketPath', 'voiceActionPath', 'voiceCallEventPath'] as const;

/** Multi-tenant options that are not server settings. */
const MULTI_TENANT_ONLY_KEYS = [
  'getTAC',
  'voiceWebsocketPath',
  'voiceActionPath',
  'voiceCallEventPath',
] as const;

const MESSAGING_CHANNEL_TYPES = ['sms', 'rcs', 'chat', 'whatsapp'] as const;

/** One 403 body for a bad signature and an unknown account, so callers can't probe for tenants. */
const FORBIDDEN_BODY = { error: 'Invalid webhook signature' };

const INTERNAL_ERROR_BODY = { error: 'Internal server error' };

const UNAVAILABLE_BODY = { error: 'Service unavailable' };

const REFUSAL_BODIES = { 403: FORBIDDEN_BODY, 500: INTERNAL_ERROR_BODY, 503: UNAVAILABLE_BODY };

/** Error code the JSON parser gives a multi-tenant body that is not valid UTF-8. */
const INVALID_UTF8_BODY = 'TAC_ERR_INVALID_UTF8_BODY';

/** Whether `signature` is Twilio's signature of `url`, exactly as written, with no params. */
function signatureMatches(authToken: string, signature: string, url: string): boolean {
  const expected = Buffer.from(twilio.getExpectedTwilioSignature(authToken, url, {}));
  const given = Buffer.from(signature);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * Default server configuration
 */
const DEFAULT_CONFIG = {
  host: '0.0.0.0',
  port: 8000,
  webhookPaths: {
    conversation: '/webhook',
    twiml: '/twiml',
  },
} satisfies Omit<
  TACServerConfig,
  'fastify' | 'fastifyInstance' | 'voiceChannel' | 'messagingChannels'
>;

/** Normalize a route path for comparison, so '/hooks' and '/hooks/' collide. */
function stripTrailingSlash(path: string): string {
  return path.replace(/\/+$/, '');
}

/** What the voice channel's webhook handlers hand back for a reply. */
type CallEventResult = { status: number; content: string; contentType: string };

/**
 * Whether a parsed form names any parameter more than once.
 *
 * A repeated name has several values, and the signature check and the code
 * that reads the form can each pick a different one, so such a request is
 * refused rather than validated. Twilio does not repeat parameters in the
 * webhooks TAC receives. The form parser gives a repeated name an array.
 */
function formRepeatsKey(form: unknown): boolean {
  return typeof form === 'object' && form !== null && Object.values(form).some(Array.isArray);
}

/** Whether a request URL's query names any parameter more than once; see `formRepeatsKey`. */
function queryRepeatsKey(url: string): boolean {
  const start = url.indexOf('?');
  if (start === -1) return false;
  const names = [...new URLSearchParams(url.slice(start + 1)).keys()];
  return new Set(names).size !== names.length;
}

/** A request URL's path, without the query and percent-decoded where possible. */
function requestPath(url: string): string {
  const path = url.split('?')[0] ?? '';
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/**
 * Batteries-included Fastify server for TAC
 *
 * Provides out-of-the-box setup for SMS and Voice channels with
 * proper webhook handling, WebSocket support, and production-ready defaults.
 *
 * Customization:
 *   - Pass your own Fastify instance via `config.fastifyInstance` to control
 *     construction-time settings (logger, `trustProxy`, schema, ...) and to
 *     register plugins/hooks before TAC's routes are set up.
 *   - Or mutate `server.fastify` after construction to add routes,
 *     decorators, or hooks — before calling `start()`.
 *
 * Example:
 *   import Fastify from 'fastify';
 *
 *   const app = Fastify({ logger: true, trustProxy: true });
 *   const server = new TACServer(tac, { fastifyInstance: app });
 *
 *   server.fastify.get('/health', async () => ({ status: 'ok' }));
 *
 *   await server.start();
 */
export class TACServer {
  public readonly fastify: FastifyInstance;
  private readonly config: Required<
    Omit<TACServerConfig, 'fastify' | 'fastifyInstance' | 'voiceChannel' | 'messagingChannels'>
  >;
  /** The one TAC a single-tenant server serves; undefined in multi-tenant mode. */
  private readonly single: RequestTarget | undefined;
  /** The tenant lookup in multi-tenant mode; undefined in single-tenant mode. */
  private readonly getTAC: GetTAC | undefined;
  private readonly voicePaths: {
    voiceWebsocketPath: string;
    voiceActionPath: string;
    voiceCallEventPath: string;
  };
  /** Each checked voice WebSocket upgrade's TAC and voice channel, until its handler runs. */
  private readonly socketTargets = new WeakMap<
    FastifyRequest,
    { tac: TAC; voiceChannel: VoiceChannel }
  >();
  /** Each in-flight request's target and the release for its activity. */
  private readonly requestTargets = new WeakMap<
    FastifyRequest,
    { target: RequestTarget; release: () => void }
  >();
  /**
   * Single-tenant: serve one TAC.
   */
  constructor(tac: TAC, config?: TACServerConfig);
  /**
   * Multi-tenant: serve every tenant from one set of webhook URLs, choosing
   * each request's TAC by its Account SID. See {@link MultiTenantTACServerConfig}.
   *
   * Each request's Account SID comes from the `accountSid` query parameter
   * on URLs TAC minted, otherwise from the body (`AccountSid` on form posts,
   * `data.accountId` on Conversation Orchestrator webhooks, `accountId` on
   * Conversation Intelligence webhooks). The signature is checked with that
   * tenant's auth token before any handler runs.
   */
  constructor(config: MultiTenantTACServerConfig);
  constructor(tacOrConfig: TAC | MultiTenantTACServerConfig, maybeConfig: TACServerConfig = {}) {
    const multiTenant = !(tacOrConfig instanceof TAC);
    const getTACOption: unknown = multiTenant
      ? (tacOrConfig as Partial<MultiTenantTACServerConfig> | null | undefined)?.getTAC
      : (maybeConfig as Record<string, unknown>).getTAC;
    if (tacOrConfig == null || multiTenant === (getTACOption === undefined)) {
      throw new Error('TACServer takes exactly one of a TAC and getTAC.');
    }
    if (multiTenant && typeof getTACOption !== 'function') {
      throw new TypeError('getTAC must be a function.');
    }
    const config: TACServerConfig | MultiTenantTACServerConfig = multiTenant
      ? tacOrConfig
      : maybeConfig;

    // Handle deprecated `messaging` field: log warning and apply fallback if needed
    const webhookPaths = { ...DEFAULT_CONFIG.webhookPaths, ...config.webhookPaths };
    if (config.webhookPaths?.messaging) {
      console.warn(
        'TACServer: The "webhookPaths.messaging" field is deprecated and will be removed in a future version. ' +
          'Please update your configuration to use "webhookPaths.conversation" instead.'
      );
      // If conversation isn't explicitly set, use messaging value as fallback
      if (!config.webhookPaths.conversation) {
        webhookPaths.conversation = config.webhookPaths.messaging;
      }
    }

    const serverConfig: Record<string, unknown> = { ...config };
    for (const key of MULTI_TENANT_ONLY_KEYS) delete serverConfig[key];
    this.config = {
      ...DEFAULT_CONFIG,
      ...serverConfig,
      webhookPaths,
    };

    if (multiTenant) {
      const multi = tacOrConfig;
      for (const field of ['voiceChannel', 'messagingChannels'] as const) {
        if ((multi as Partial<TACServerConfig>)[field] != null) {
          throw new Error(
            `TACServer: ${field} is not accepted in multi-tenant mode. Register each ` +
              "tenant's channels on its TAC (configureTACInstance, or your getTAC)."
          );
        }
      }
      this.voicePaths = { ...DEFAULT_VOICE_PATHS };
      for (const field of VOICE_PATH_KEYS) {
        const value = trimVoicePath(multi[field]);
        if (value == null) continue;
        if (typeof value !== 'string' || !value.startsWith('/')) {
          throw new Error(
            `TACServer: ${field} must start with '/', got ${JSON.stringify(multi[field])}.`
          );
        }
        this.voicePaths[field] = value;
      }
      this.getTAC = multi.getTAC;
      this.single = undefined;
    } else {
      const tac = tacOrConfig;
      const singleConfig = config as TACServerConfig;
      if (VOICE_PATH_KEYS.some(field => (maybeConfig as Record<string, unknown>)[field] != null)) {
        throw new Error(
          'voiceWebsocketPath, voiceActionPath and voiceCallEventPath are multi-tenant ' +
            'options: in single-tenant mode, set them on TACConfig.'
        );
      }
      const tacConfig = tac.getConfig();
      this.voicePaths = {
        voiceWebsocketPath: tacConfig.voiceWebsocketPath,
        voiceActionPath: tacConfig.voiceActionPath,
        voiceCallEventPath: tacConfig.voiceCallEventPath,
      };
      this.getTAC = undefined;

      // Resolve channels: prefer explicit kwargs, fall back to tac.getChannel()
      const voiceChannel = singleConfig.voiceChannel ?? tac.getChannel<VoiceChannel>('voice');

      // Fail fast at construction if a voice channel is attached but no public
      // URL is configured. Without this check, the misconfiguration would only
      // surface on the first inbound call as a 500 — easy to miss in CI or smoke
      // tests that don't hit voice. Custom adapters (Express/etc.) constructing
      // VoiceChannel directly still get the runtime error on first request.
      if (voiceChannel && !tacConfig.voiceCallbackDomain) {
        throw new Error(
          'Voice channel is configured but TACConfig.voicePublicDomain is not set. ' +
            'Set it directly or via the TWILIO_VOICE_PUBLIC_DOMAIN env var. ' +
            '(TACConfig.instancePublicDomain also satisfies this, if each replica ' +
            'is directly addressable.)'
        );
      }
      const messagingChannels = singleConfig.messagingChannels ?? registeredMessagingChannels(tac);

      // Gather all channels that need webhook processing
      const webhookChannels: (VoiceChannel | MessagingChannel)[] = [];
      if (voiceChannel) {
        webhookChannels.push(voiceChannel);
      }
      webhookChannels.push(...messagingChannels);

      // Register explicitly passed channels so their messages reach onMessageReady
      // and tac.shutdown() stops them. Channels resolved from tac.getChannel() are
      // already registered, which makes this a no-op for them. Every channel is
      // checked first so a failed construction leaves tac's channels untouched.
      if (webhookChannels.some(channel => !channel.isBuiltFor(tac))) {
        throw new Error('Channel was built for another TAC instance');
      }
      for (const channel of webhookChannels) {
        tac.registerChannel(channel);
      }

      if (webhookChannels.length === 0) {
        console.warn(
          'TACServer: No channels configured for webhook processing. Pass `voiceChannel` / `messagingChannels` to enable webhooks.'
        );
      }
      this.single = { tac, voiceChannel, webhookChannels };
    }

    // Unconditional, because the call-event routes register unconditionally
    // (like the TwiML and ConversationRelay routes) — so the collision is real
    // whether or not a voice channel is attached.
    this.validateCallEventPaths();

    // Use the user-supplied Fastify instance if provided; otherwise create
    // a default one with Pino logging.
    if (config.fastifyInstance) {
      this.fastify = config.fastifyInstance;
    } else {
      const ownLogger =
        config.fastify?.logger !== undefined || config.fastify?.loggerInstance !== undefined;
      this.fastify = Fastify({
        ...(!ownLogger && { loggerInstance: createLogger() }),
        ...config.fastify,
      });
    }
  }

  private callEventPath(kind: CallEventKind): string {
    return callEventPathFor(this.voicePaths.voiceCallEventPath, kind);
  }

  /**
   * Validate `voiceCallEventPath`, the one path that isn't literal.
   *
   * Every other TAC path registers as configured, so a bad value is visible.
   * This one expands into three sub-paths, hiding a mistake the base path looks
   * innocent for: a sub-path colliding with another route while the base looks
   * unrelated (base `/hooks` vs `webhookPaths.twiml = '/hooks/status'`). Both
   * would register as POST routes and requests would reach the wrong handler.
   *
   * The leading-slash requirement is enforced by `TACConfigSchema` at parse
   * time, so it doesn't need re-checking here.
   */
  private validateCallEventPaths(): void {
    const prefix = this.single ? 'TACConfig.' : '';
    const others: Record<string, string> = {
      [stripTrailingSlash(this.config.webhookPaths.twiml || '/twiml')]: 'webhookPaths.twiml',
      [stripTrailingSlash(this.voicePaths.voiceActionPath)]: `${prefix}voiceActionPath`,
      [stripTrailingSlash(this.config.webhookPaths.conversation || '/webhook')]:
        'webhookPaths.conversation',
    };
    if (this.config.webhookPaths.cintel) {
      others[stripTrailingSlash(this.config.webhookPaths.cintel)] = 'webhookPaths.cintel';
    }

    for (const kind of CALL_EVENT_KINDS) {
      const path = this.callEventPath(kind);
      const clash = others[stripTrailingSlash(path)];
      if (clash !== undefined) {
        throw new Error(
          `${prefix}voiceCallEventPath expands to '${path}', which collides with ` +
            `${clash}. Both would register as POST routes and requests would ` +
            'reach the wrong handler.'
        );
      }
    }
  }

  private getForwardedProto(request: FastifyRequest): string {
    const raw = request.headers['x-forwarded-proto'] as string | undefined;
    return raw?.split(',')[0]?.trim() || 'https';
  }

  private getForwardedHost(request: FastifyRequest): string {
    const raw = (request.headers['x-forwarded-host'] as string | undefined) || request.headers.host;
    return raw?.split(',')[0]?.trim() || '';
  }

  /**
   * Get the full URL for webhook validation
   * Handles X-Forwarded-* headers for proxy/ngrok scenarios
   */
  private getWebhookUrl(request: FastifyRequest): string {
    const proto = this.getForwardedProto(request);
    const host = this.getForwardedHost(request);
    return `${proto}://${host}${request.url}`;
  }

  /**
   * Whether an HTTP request carries a valid Twilio signature for `authToken`.
   * The validator throws on a host it can't parse (an out-of-range port, say);
   * that is a bad signature, not a server error.
   */
  private isValidRequestSignature(request: FastifyRequest, authToken: string): boolean {
    const signature = request.headers['x-twilio-signature'] as string;
    const url = this.getWebhookUrl(request);

    const rawBody = (request as FastifyRequest & { rawBody?: string }).rawBody;
    try {
      if (rawBody !== undefined) {
        // Twilio signs JSON bodies through a bodySHA256 query parameter; without it the body is unsigned.
        return (
          request.url.includes('bodySHA256=') &&
          twilio.validateRequestWithBody(authToken, signature, url, rawBody)
        );
      }
      if (formRepeatsKey(request.body)) return false;
      const params = (request.body as Record<string, string>) || {};
      return twilio.validateRequest(authToken, signature, url, params);
    } catch {
      return false;
    }
  }

  private logInvalidSignature(request: FastifyRequest, accountSid?: string): void {
    this.fastify.log.warn(
      {
        path: requestPath(request.url),
        accountSid,
        hasSignature: !!request.headers['x-twilio-signature'],
      },
      'Invalid Twilio webhook signature'
    );
  }

  /**
   * Multi-tenant only: a body no Account SID can be read from, rejected before
   * any lookup. Fastify already refused malformed JSON and unknown types; this
   * catches a JSON value that is not an object and a body another parser took
   * (`text/plain`, or one the app registered).
   */
  private unacceptableBody(
    request: FastifyRequest
  ): { status: 400 | 415; reason: string } | undefined {
    if ((request as FastifyRequest & { rawBody?: string }).rawBody !== undefined) {
      const body: unknown = request.body;
      return typeof body === 'object' && body !== null && !Array.isArray(body)
        ? undefined
        : { status: 400, reason: 'Webhook payload must be a JSON object' };
    }
    const contentType = request.headers['content-type'];
    const mediaType = contentType?.split(';')[0]?.trim().toLowerCase();
    if (mediaType === 'application/x-www-form-urlencoded') return undefined;
    if (mediaType === undefined && request.body === undefined) return undefined;
    return { status: 415, reason: 'Unsupported Content-Type' };
  }

  /**
   * The Account SID a request names: the `accountSid` query parameter on URLs
   * TAC minted, else the body's `AccountSid` (form posts), `data.accountId`
   * (Conversation Orchestrator) or `accountId` (Conversation Intelligence).
   * Both present and different is a forgery, since the signature covers both.
   */
  private requestAccountSid(
    request: FastifyRequest
  ): { accountSid: string } | { status: 400 | 403; reason: string } {
    const invalid = { status: 400, reason: 'Missing or invalid Account SID' } as const;
    const query = request.query as Record<string, unknown> | undefined;
    if (Array.isArray(query?.accountSid)) return invalid;
    const fromQuery = typeof query?.accountSid === 'string' ? query.accountSid : undefined;

    const body = request.body as Record<string, unknown> | undefined;
    let candidates: unknown[];
    if ((request as FastifyRequest & { rawBody?: string }).rawBody !== undefined) {
      const data = body?.data as Record<string, unknown> | undefined;
      candidates = [data?.accountId, body?.accountId];
    } else {
      if (Array.isArray(body?.AccountSid)) return invalid;
      candidates = [body?.AccountSid];
    }
    const fromBody = candidates.find((value): value is string => typeof value === 'string');

    if (fromQuery !== undefined && fromBody !== undefined && fromQuery !== fromBody) {
      return { status: 403, reason: 'Account SID in query and body differ' };
    }
    const accountSid = fromQuery ?? fromBody;
    if (accountSid === undefined || !ACCOUNT_SID_PATTERN.test(accountSid)) return invalid;
    return { accountSid };
  }

  /**
   * The tenant TAC's voice path that differs from this server's, if any. The
   * server registered its routes at its own paths, so a tenant minting URLs
   * on other paths would send Twilio to a 404.
   */
  private mismatchedVoicePath(tac: TAC): string | undefined {
    if (!tac.getChannel('voice')) return undefined;
    const cfg = tac.getConfig();
    return (['voiceWebsocketPath', 'voiceActionPath', 'voiceCallEventPath'] as const).find(
      field => cfg[field] !== this.voicePaths[field]
    );
  }

  /**
   * Look up a tenant's TAC, logging a failure: `'unavailable'` when getTAC
   * threw, `'wrong-account'` when it returned a TAC for another account.
   */
  private async lookUpTenant(
    accountSid: string,
    verify: SignatureCheck
  ): Promise<TAC | undefined | 'unavailable' | 'wrong-account'> {
    let tac: TAC | undefined;
    try {
      tac = await this.getTAC!(accountSid, verify);
    } catch (err) {
      if (err instanceof TACBuildBackoffError) {
        this.fastify.log.warn({ accountSid, error: err.message }, 'TAC build backing off');
      } else {
        this.fastify.log.error({ accountSid, ...errorLogFields(err) }, 'TAC lookup failed');
      }
      return 'unavailable';
    }
    if (tac && tac.getConfig().accountSid !== accountSid) {
      this.fastify.log.error(
        { accountSid, returnedAccountSid: tac.getConfig().accountSid },
        "TAC lookup returned another account's TAC"
      );
      return 'wrong-account';
    }
    return tac;
  }

  /**
   * `preHandler` for every TAC webhook route: find the request's TAC, check
   * its signature with that TAC's auth token, and mark the TAC busy. Fastify
   * halts the request once `reply.send` is called here, so the route handler
   * doesn't run on failure. Scoped to TAC-registered routes — does not run on
   * user-added routes registered on `server.fastify`.
   */
  private async authorizeRequest(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    if (this.single) {
      if (!this.isValidRequestSignature(request, this.single.tac.getConfig().authToken)) {
        this.logInvalidSignature(request);
        await reply.code(403).send(FORBIDDEN_BODY);
        return;
      }
      this.requestTargets.set(request, {
        target: this.single,
        release: this.single.tac.trackActivity(),
      });
      return;
    }

    const unacceptable = this.unacceptableBody(request);
    if (unacceptable) {
      this.fastify.log.warn({ path: requestPath(request.url) }, unacceptable.reason);
      await reply.code(unacceptable.status).send({ error: unacceptable.reason });
      return;
    }

    const resolved = this.requestAccountSid(request);
    if (!('accountSid' in resolved)) {
      this.fastify.log.warn({ path: requestPath(request.url) }, resolved.reason);
      await reply
        .code(resolved.status)
        .send(resolved.status === 403 ? FORBIDDEN_BODY : { error: resolved.reason });
      return;
    }
    if (
      formRepeatsKey(request.body) &&
      (request as FastifyRequest & { rawBody?: string }).rawBody === undefined
    ) {
      this.fastify.log.warn({ path: requestPath(request.url) }, 'Repeated form parameter');
      await reply.code(403).send(FORBIDDEN_BODY);
      return;
    }
    const { accountSid } = resolved;
    request.log = request.log.child({ accountSid });

    const verify = memoized(authToken => this.isValidRequestSignature(request, authToken));
    const tac = await this.lookUpTenant(accountSid, verify);
    if (tac === 'unavailable') {
      await reply.code(503).send(UNAVAILABLE_BODY);
      return;
    }
    if (tac === 'wrong-account') {
      await reply.code(500).send(INTERNAL_ERROR_BODY);
      return;
    }
    if (!tac && !verify.rejected) {
      this.fastify.log.warn({ accountSid }, 'Unknown account');
      await reply.code(403).send(FORBIDDEN_BODY);
      return;
    }
    if (!tac || !verify(tac.getConfig().authToken)) {
      this.logInvalidSignature(request, accountSid);
      await reply.code(403).send(FORBIDDEN_BODY);
      return;
    }
    const mismatch = this.mismatchedVoicePath(tac);
    if (mismatch) {
      this.fastify.log.error(
        { accountSid, field: mismatch },
        "Tenant TAC's voice path differs from the server's"
      );
      await reply.code(500).send(INTERNAL_ERROR_BODY);
      return;
    }
    // So the callbacks this TAC mints (voice WebSocket, `<Connect action>`,
    // call events) name the tenant they belong to.
    tac.enableAccountSidInCallbackUrls();
    tac.tagLogsWithAccountSid();

    this.requestTargets.set(request, {
      target: targetFor(tac),
      release: tac.trackActivity(),
    });
  }

  /**
   * Wrap a route handler: hand it the request's target, and end the request's
   * activity on the TAC when it finishes.
   */
  private serve(
    handler: (target: RequestTarget, request: FastifyRequest, reply: FastifyReply) => Promise<void>
  ): (request: FastifyRequest, reply: FastifyReply) => Promise<void> {
    return async (request, reply) => {
      const entry = this.requestTargets.get(request)!;
      try {
        await handler(entry.target, request, reply);
      } finally {
        this.requestTargets.delete(request);
        entry.release();
      }
    };
  }

  /**
   * Whether a WebSocket upgrade's signature is valid for `authToken`.
   *
   * Query parameters are passed to the validator as params, as on single-tenant
   * servers. A multi-tenant server also accepts a signature over the full
   * URL with its query string, the scheme Twilio uses for other GET requests,
   * so the `accountSid` it adds validates either way.
   */
  private isValidWebSocketSignature(
    request: FastifyRequest,
    host: string,
    authToken: string,
    acceptFullUrl: boolean
  ): boolean {
    const signature = request.headers['x-twilio-signature'] as string;
    const wsProto = this.getForwardedProto(request) === 'https' ? 'wss' : 'ws';
    // Twilio signs the URL as it requested it. `URL`, and so `validateRequest`,
    // would lowercase the host and re-encode the path and query.
    const rawUrl = `${wsProto}://${host}${request.url}`;
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return false;
    }
    const params: Record<string, string> = {};
    parsed.searchParams.forEach((value, key) => {
      params[key] = value;
    });
    const url = parsed.origin + parsed.pathname;

    return (
      twilio.validateRequest(authToken, signature, url, params) ||
      (acceptFullUrl &&
        (signatureMatches(authToken, signature, rawUrl) ||
          twilio.validateRequest(authToken, signature, rawUrl, {})))
    );
  }

  /** Hand an accepted socket to a voice channel, keeping its TAC busy until it closes. */
  private connectVoiceSocket(socket: WebSocket, tac: TAC, voiceChannel: VoiceChannel): void {
    const release = tac.trackActivity();
    socket.once('close', release);
    if (socket.readyState === socket.CLOSED) release();
    voiceChannel.handleWebSocketConnection(socket);
  }

  /**
   * `preValidation` for the voice WebSocket route. @fastify/websocket upgrades
   * only in the route handler, so a reply sent here refuses the handshake with
   * an HTTP status and the socket is never opened. On success the tenant's TAC
   * and voice channel are kept for the handler.
   */
  private async authorizeWebSocket(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const outcome = await this.checkWebSocket(request);
    if (typeof outcome === 'number') {
      await reply.code(outcome).send(REFUSAL_BODIES[outcome]);
      return;
    }
    this.socketTargets.set(request, outcome);
  }

  /** The TAC and voice channel a WebSocket upgrade is for, or the status to refuse it with. */
  private async checkWebSocket(
    request: FastifyRequest
  ): Promise<{ tac: TAC; voiceChannel: VoiceChannel } | 403 | 500 | 503> {
    try {
      return await this.findSocketTarget(request);
    } catch (err) {
      const query = request.query as Record<string, unknown> | undefined;
      const sid = this.single ? undefined : query?.accountSid;
      const accountSid = typeof sid === 'string' && ACCOUNT_SID_PATTERN.test(sid) ? sid : undefined;
      this.fastify.log.error({ accountSid, ...errorLogFields(err) }, 'WebSocket connection failed');
      return 500;
    }
  }

  private async findSocketTarget(
    request: FastifyRequest
  ): Promise<{ tac: TAC; voiceChannel: VoiceChannel } | 403 | 503> {
    const host = this.getForwardedHost(request);
    if (!host) {
      this.fastify.log.warn('WebSocket connection rejected: missing host header');
      return 403;
    }

    if (this.single) {
      if (!request.headers['x-twilio-signature']) {
        this.fastify.log.warn('WebSocket connection rejected: missing signature');
        return 403;
      }
      if (queryRepeatsKey(request.url)) {
        this.fastify.log.warn('WebSocket connection rejected: repeated query parameter');
        return 403;
      }
      const { tac, voiceChannel } = this.single;
      if (!this.isValidWebSocketSignature(request, host, tac.getConfig().authToken, false)) {
        this.fastify.log.warn(
          { url: request.url.split('?')[0], hasSignature: true },
          'WebSocket connection rejected: invalid Twilio signature'
        );
        return 403;
      }
      if (!voiceChannel) {
        this.fastify.log.error('WebSocket connection rejected: no voice channel');
        return 503;
      }
      return { tac, voiceChannel };
    }

    const query = request.query as Record<string, unknown> | undefined;
    const accountSid = typeof query?.accountSid === 'string' ? query.accountSid : undefined;
    if (!accountSid || !ACCOUNT_SID_PATTERN.test(accountSid)) {
      this.fastify.log.warn('WebSocket connection rejected: missing or invalid accountSid');
      return 403;
    }
    if (queryRepeatsKey(request.url)) {
      this.fastify.log.warn(
        { accountSid },
        'WebSocket connection rejected: repeated query parameter'
      );
      return 403;
    }
    if (!request.headers['x-twilio-signature']) {
      this.fastify.log.warn({ accountSid }, 'WebSocket connection rejected: missing signature');
      return 403;
    }

    const verify = memoized(authToken =>
      this.isValidWebSocketSignature(request, host, authToken, true)
    );
    const tac = await this.lookUpTenant(accountSid, verify);
    if (tac === 'unavailable' || tac === 'wrong-account') return 503;
    if (!tac && !verify.rejected) {
      this.fastify.log.warn({ accountSid }, 'WebSocket connection rejected: unknown account');
      return 403;
    }
    if (!tac || !verify(tac.getConfig().authToken)) {
      this.fastify.log.warn(
        { accountSid, hasSignature: true },
        'WebSocket connection rejected: invalid Twilio signature'
      );
      return 403;
    }
    const voiceChannel = tac.getChannel<VoiceChannel>('voice');
    const mismatch = this.mismatchedVoicePath(tac);
    if (!voiceChannel || mismatch) {
      this.fastify.log.error(
        { accountSid, field: mismatch },
        'WebSocket for a tenant whose voice channel is missing or misconfigured'
      );
      return 503;
    }
    tac.enableAccountSidInCallbackUrls();
    tac.tagLogsWithAccountSid();
    return { tac, voiceChannel };
  }

  /**
   * Setup routes
   */
  private async setupRoutes(): Promise<void> {
    const authorize = {
      preHandler: async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
        await this.authorizeRequest(request, reply);
      },
      ...(!this.single && {
        errorHandler: (error: FastifyError, request: FastifyRequest, reply: FastifyReply): void => {
          const reason = bodyParserRejection(error);
          if (!reason) {
            void reply.send(error);
            return;
          }
          this.fastify.log.warn({ path: requestPath(request.url) }, reason.message);
          void reply.code(reason.status).send({ error: reason.message });
        },
      }),
    };

    // Conversation Orchestrator webhook — fan out to all enabled channels.
    // Multi-tenant registers it unconditionally: channels are per tenant.
    if (!this.single || this.single.webhookChannels.length > 0) {
      this.fastify.post(
        this.config.webhookPaths.conversation || '/webhook',
        authorize,
        this.serve(async (target, request, reply) => {
          const rawHeader = request.headers['i-twilio-idempotency-token'];
          const idempotencyToken = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;

          // Fan out to all channels
          for (const channel of target.webhookChannels) {
            const release = target.tac.trackActivity();
            channel
              .processWebhook(request.body, idempotencyToken)
              .catch((err: unknown) => {
                request.log.error(
                  { ...errorLogFields(err), channel: channel.channelType },
                  'Webhook processing error'
                );
              })
              .finally(release);
          }

          await reply.code(200).send({ status: 'ok' });
        })
      );
    }

    // Voice webhook (POST - Twilio calls this when an incoming call arrives)
    this.fastify.post(
      this.config.webhookPaths.twiml || '/twiml',
      authorize,
      this.serve(async (target, request, reply) => {
        try {
          if (!target.voiceChannel) {
            await reply.code(500).send({ error: 'Voice channel not available' });
            return;
          }

          const voiceChannel = target.voiceChannel;

          // Parse the Twilio webhook form into a framework-neutral TwiMLRequest
          // and hand it to the channel. The channel derives the WebSocket and
          // action URLs from TACConfig (voicePublicDomain + paths), layers in
          // VoiceChannelConfig.defaultTwimlOptions, and runs any per-call
          // customizer registered via voiceChannel.onInboundCallTwiml(...).
          const formDict = (request.body as Record<string, string>) ?? {};
          const twimlRequest = twiMLRequestFromForm(formDict);

          const twiml = await voiceChannel.handleIncomingCall(twimlRequest);

          await reply.type('application/xml').send(twiml);
        } catch (error) {
          request.log.error(errorLogFields(error), 'TwiML generation error');
          await reply.code(500).send(INTERNAL_ERROR_BODY);
        }
      })
    );

    // ConversationRelay callback endpoint. Path lives on TACConfig because the
    // voice channel derives the action URL from it too.
    this.fastify.post(
      this.voicePaths.voiceActionPath,
      authorize,
      this.serve(async (target, request, reply) => {
        try {
          if (!target.voiceChannel) {
            await reply.code(500).send({ error: 'Voice channel not available' });
            return;
          }

          const voiceChannel = target.voiceChannel;

          // Pass the raw form data through; the active provider validates its
          // own callback shape. Parsing against ConversationRelay's schema here
          // would reject Media Streams <Connect action> payloads before they
          // ever reach the provider.
          const formData = request.body as Record<string, string>;
          const result = await voiceChannel.handleTwilioProviderCallback(formData);

          await reply.code(result.status).type(result.contentType).send(result.content);
        } catch (error) {
          request.log.error(errorLogFields(error), 'ConversationRelay callback error');
          await reply.code(500).send({ error: 'Internal server error' });
        }
      })
    );

    // One route per Twilio call callback — the route is the discriminator, so
    // each handler parses its own typed event with no payload sniffing. Paths
    // live on TACConfig because the voice channel derives the callback URLs it
    // hands to the Calls API from the same base.
    const callEventHandlers: Record<
      (typeof CALL_EVENT_KINDS)[number],
      (channel: VoiceChannel, form: Record<string, string>) => Promise<CallEventResult>
    > = {
      status: (channel, form) => channel.handleCallStatusEvent(form),
      amd: (channel, form) => channel.handleAmdEvent(form),
      recording: (channel, form) => channel.handleRecordingEvent(form),
    };

    for (const kind of CALL_EVENT_KINDS) {
      const handle = callEventHandlers[kind];
      this.fastify.post(
        this.callEventPath(kind),
        authorize,
        this.serve(async (target, request, reply) => {
          try {
            if (!target.voiceChannel) {
              await reply.code(500).send({ error: 'Voice channel not available' });
              return;
            }

            const formData = (request.body as Record<string, string>) ?? {};
            const result = await handle(target.voiceChannel, formData);

            await reply.code(result.status).type(result.contentType).send(result.content);
          } catch (error) {
            request.log.error(errorLogFields(error), `Call ${kind} callback error`);
            await reply.code(500).send({ error: 'Internal server error' });
          }
        })
      );
    }

    // Voice WebSocket endpoint. Path lives on TACConfig because the voice
    // channel derives the WebSocket URL from it too.
    await this.fastify.register(fastify => {
      fastify.get(
        this.voicePaths.voiceWebsocketPath,
        {
          websocket: true,
          preValidation: (request, reply) => this.authorizeWebSocket(request, reply),
        },
        (socket: WebSocket, request: FastifyRequest) => {
          const { tac, voiceChannel } = this.socketTargets.get(request)!;
          this.socketTargets.delete(request);
          // Activity starts here, not in preValidation: a caller that hangs up
          // during the lookup never reaches this handler.
          try {
            this.connectVoiceSocket(socket, tac, voiceChannel);
          } catch (err) {
            // @fastify/websocket's default handler would log the raw error.
            const accountSid = this.single ? undefined : tac.getConfig().accountSid;
            this.fastify.log.error(
              { accountSid, ...errorLogFields(err) },
              'WebSocket connection failed'
            );
            socket.close(1011, 'Service unavailable');
          }
        }
      );
    });

    // Conversation Intelligence webhook endpoint (optional - only if path is configured)
    if (this.config.webhookPaths.cintel) {
      this.fastify.post(
        this.config.webhookPaths.cintel,
        authorize,
        this.serve(async ({ tac }, request, reply) => {
          if (!tac.isCintelEnabled()) {
            await reply.code(400).send({
              error: 'Conversation Intelligence is not enabled',
              message:
                'Set TWILIO_TAC_CI_CONFIGURATION_ID and memory credentials to enable CI processing',
            });
            return;
          }

          try {
            request.log.info('Processing Conversation Intelligence webhook');
            const result = await tac.processCintelEvent(request.body);

            if (result.success) {
              if (result.skipped) {
                request.log.debug({ reason: result.skipReason }, 'CI event skipped');
              } else {
                request.log.info(
                  { eventType: result.eventType, createdCount: result.createdCount },
                  'CI event processed'
                );
              }
            } else {
              request.log.error({ error: result.error }, 'CI event processing failed');
            }

            await reply.send(result);
          } catch (error) {
            request.log.error(errorLogFields(error), 'CI webhook error');
            await reply.code(500).send(INTERNAL_ERROR_BODY);
          }
        })
      );
    }
  }

  /**
   * Start the server
   */
  public async start(): Promise<void> {
    try {
      // Register required plugins, guarding against users who pre-registered
      // them on a supplied `fastifyInstance` (duplicate registration throws).
      if (!this.fastify.hasContentTypeParser('application/x-www-form-urlencoded')) {
        await this.fastify.register(formbody);
      }
      if (!this.fastify.hasDecorator('websocketServer')) {
        await this.fastify.register(websocket);
      }
      if (!this.fastify.hasDecorator('gracefulShutdown')) {
        await this.fastify.register(gracefulShutdown);
      }

      // Replace the default JSON parser with one that stores the raw body string,
      // needed by validateRequestWithBody for bodySHA256 signature validation.
      const defaultJsonParser = this.fastify.getDefaultJsonParser('error', 'error');
      if (this.fastify.hasContentTypeParser('application/json')) {
        this.fastify.removeContentTypeParser('application/json');
      }
      // Keep a leading byte-order mark: it is part of the bytes Twilio signed, and
      // the JSON parser skips it.
      const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
      this.fastify.addContentTypeParser(
        'application/json',
        { parseAs: 'buffer' },
        (request, buffer: Buffer, done) => {
          let body: string;
          try {
            body = strictUtf8.decode(buffer);
          } catch {
            // Single-tenant keeps the lossy decode: the replaced bytes fail the
            // bodySHA256 signature check, so the request still gets a 403.
            if (!this.single) {
              const error = new Error('Body is not valid UTF-8');
              done(Object.assign(error, { statusCode: 400, code: INVALID_UTF8_BODY }), undefined);
              return;
            }
            body = buffer.toString('utf8');
          }
          (request as FastifyRequest & { rawBody?: string }).rawBody = body;
          void defaultJsonParser(request, body, done);
        }
      );

      // Set up routes (must be after plugin registration)
      // Signature validation is applied per-route as a `preHandler` so it only
      // runs on TAC-registered webhook routes, not on user-added routes on
      // `server.fastify`.
      await this.setupRoutes();

      // Configure graceful shutdown to wait for WebSocket connections
      this.fastify.gracefulShutdown(async (signal: string) => {
        this.fastify.log.info({ signal }, 'Received shutdown signal');

        // Wait for WebSocket connections to close naturally
        await this.waitForWebSocketsToClose();

        if (this.single) {
          // Shutdown TAC (cleans up channel state)
          this.single.tac.shutdown();
        } else {
          // Tenant TACs belong to the app (or its createTACInstanceCache);
          // only the process-wide analytics client is the server's to flush.
          await shutdownAnalytics();
        }
      });

      // Start Fastify server
      await this.fastify.listen({
        host: this.config.host,
        port: this.config.port,
      });

      this.fastify.log.info(
        {
          host: this.config.host,
          port: this.config.port,
          conversation_webhook: this.config.webhookPaths.conversation,
          twiml_webhook: this.config.webhookPaths.twiml,
          ws_websocket: this.voicePaths.voiceWebsocketPath,
          conversation_relay_callback: this.voicePaths.voiceActionPath,
          ...((!this.single || this.single.voiceChannel) && {
            call_event_callbacks: CALL_EVENT_KINDS.map(kind => this.callEventPath(kind)),
          }),
          multi_tenant: !this.single,
          ...(this.config.webhookPaths.cintel && {
            cintel_webhook: this.config.webhookPaths.cintel,
          }),
        },
        'TAC Server started'
      );
    } catch (error) {
      this.fastify.log.error({ err: error }, 'Failed to start TAC Server');
      throw error;
    }
  }

  /**
   * Wait for all WebSocket connections to close
   */
  private async waitForWebSocketsToClose(timeoutMs = 30000): Promise<void> {
    const wsServer = this.fastify.websocketServer;
    if (!wsServer || wsServer.clients.size === 0) {
      return;
    }

    this.fastify.log.info(
      { websocket_count: wsServer.clients.size },
      'Waiting for WebSocket connections to close...'
    );

    const startTime = Date.now();

    return new Promise<void>(resolve => {
      const checkInterval = setInterval(() => {
        const clientCount = wsServer.clients.size;

        if (clientCount === 0) {
          clearInterval(checkInterval);
          this.fastify.log.info('All WebSocket connections closed');
          resolve();
          return;
        }

        // Check for timeout
        if (Date.now() - startTime >= timeoutMs) {
          clearInterval(checkInterval);
          this.fastify.log.warn(
            { remaining_websockets: clientCount },
            'Timeout waiting for WebSockets to close, proceeding with shutdown'
          );
          resolve();
          return;
        }

        this.fastify.log.info(
          { remaining_websockets: clientCount },
          'Waiting for WebSockets to close...'
        );
      }, 5000);
    });
  }

  /**
   * Stop the server gracefully
   */
  public async stop(): Promise<void> {
    try {
      await this.fastify.close();
      this.fastify.log.info('TAC Server stopped');
    } catch (error) {
      this.fastify.log.error({ err: error }, 'Error stopping TAC Server');
      throw error;
    }
  }
}

/** The SMS, RCS, Chat and WhatsApp channels registered on a TAC. */
function registeredMessagingChannels(tac: TAC): MessagingChannel[] {
  return MESSAGING_CHANNEL_TYPES.map(type => tac.getChannel<MessagingChannel>(type)).filter(
    (channel): channel is MessagingChannel => channel != null
  );
}

/** A tenant TAC's channels, in registration order. */
function targetFor(tac: TAC): RequestTarget {
  return {
    tac,
    voiceChannel: tac.getChannel<VoiceChannel>('voice'),
    webhookChannels: tac.channels as (VoiceChannel | MessagingChannel)[],
  };
}

/** The 400 or 415 a multi-tenant route answers for a body Fastify's parsers refused. */
function bodyParserRejection(
  error: FastifyError
): { status: 400 | 415; message: string } | undefined {
  if (error.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE') {
    return { status: 415, message: 'Unsupported Content-Type' };
  }
  if (
    error.code === 'FST_ERR_CTP_INVALID_JSON_BODY' ||
    error.code === 'FST_ERR_CTP_EMPTY_JSON_BODY' ||
    error.code === INVALID_UTF8_BODY ||
    (error instanceof SyntaxError && error.statusCode === 400)
  ) {
    return { status: 400, message: 'Invalid JSON body' };
  }
  return undefined;
}
