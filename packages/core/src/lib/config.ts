import {
  TACConfigData,
  TACConfigInput,
  TACConfigSchema,
  EnvironmentVariables,
} from '../types/index';
import type { CallEventKind } from '../types/index';

/**
 * TAC Configuration class with Python-like static factory methods
 *
 * Example usage:
 * ```typescript
 * // Load from environment variables
 * const config = TACConfig.fromEnv();
 *
 * // Or create manually
 * const config = new TACConfig({
 *   accountSid: 'ACxxxx',
 *   // ...
 * });
 * ```
 */
export class TACConfig {
  public readonly accountSid: string;
  public readonly authToken: string;
  public readonly apiKey: string;
  public readonly apiSecret: string;
  /**
   * Default Twilio phone number for Voice and SMS — the sender used for
   * outbound when a call does not specify `from`. Undefined when no phone
   * number is configured (the Voice and SMS channels then refuse to
   * construct, and Studio handoff from Chat returns `handoff_failed`);
   * otherwise a member of {@link phoneNumbers}.
   */
  public readonly phoneNumber?: string;
  /**
   * Full set of Twilio phone numbers this instance serves for Voice and SMS
   * (the inbound allowlist). Empty when none is configured; otherwise includes
   * {@link phoneNumber} as the first, default sender.
   */
  public readonly phoneNumbers: string[];
  public readonly rcsSenderId?: string;
  /** Full set of RCS Sender IDs this instance serves; the default is first. */
  public readonly rcsSenderIds: string[];
  public readonly whatsappNumber?: string;
  /** Full set of WhatsApp numbers this instance serves; the default is first. */
  public readonly whatsappNumbers: string[];
  public readonly memoryConfig: TACConfigData['memoryConfig'];
  public readonly conversationConfigurationId?: string;
  public readonly voicePublicDomain?: string;
  /**
   * This process's own directly-routable host. When set, the WebSocket and
   * action URLs (and call-event callbacks on calls TAC places) point here
   * instead of at {@link voicePublicDomain}. See {@link voiceCallbackDomain}.
   */
  public readonly instancePublicDomain?: string;
  /** Path the voice WebSocket is served at (default '/ws'). */
  public readonly voiceWebsocketPath: string;
  /** Path the ConversationRelay action callback is served at (default '/conversation-relay-callback'). */
  public readonly voiceActionPath: string;
  /** Base path the call-event callbacks are served under (default '/twilio/call-events'). */
  public readonly voiceCallEventPath: string;
  /**
   * Whether callback URLs TAC builds carry `accountSid`. Off unless a
   * multi-tenant `TACServer` or `createTACInstanceCache` turns it on through
   * {@link TAC.enableAccountSidInCallbackUrls}: only that server reads the
   * tag back, so it is not an app setting.
   *
   * @internal
   */
  public accountSidInCallbackUrls = false;
  public readonly cintelConfigurationId?: string;
  public readonly cintelSummaryOperatorSid?: string;
  /** Optional Twilio region subdomain for API routing (e.g. transforms base URLs to `https://{product}.{region}.twilio.com`) */
  public readonly region?: string;
  /**
   * Twilio Studio Flow SID for handoff. TAC derives both the digital-handoff
   * Studio Executions URL (`studio.twilio.com/v2/Flows/{SID}/Executions`) and
   * the voice `<Connect action>` webhook URL
   * (`webhooks.twilio.com/v1/Accounts/{AccountSid}/Flows/{SID}?Trigger=incomingCall`)
   * from this SID.
   */
  public readonly studioHandoffFlowSid?: string;
  constructor(data: TACConfigInput) {
    // Validate the configuration data
    const validatedConfig = TACConfigSchema.parse(data);

    // Assign all properties
    this.accountSid = validatedConfig.accountSid;
    this.authToken = validatedConfig.authToken;
    this.apiKey = validatedConfig.apiKey;
    this.apiSecret = validatedConfig.apiSecret;
    if (validatedConfig.phoneNumber) {
      this.phoneNumber = validatedConfig.phoneNumber;
    }
    this.phoneNumbers = validatedConfig.phoneNumbers;
    if (validatedConfig.rcsSenderId) {
      this.rcsSenderId = validatedConfig.rcsSenderId;
    }
    this.rcsSenderIds = validatedConfig.rcsSenderIds;
    if (validatedConfig.whatsappNumber) {
      this.whatsappNumber = validatedConfig.whatsappNumber;
    }
    this.whatsappNumbers = validatedConfig.whatsappNumbers;
    // Assign the validated memory config directly; schema parsing already validates shape and applies defaults
    this.memoryConfig = validatedConfig.memoryConfig;
    if (validatedConfig.conversationConfigurationId) {
      this.conversationConfigurationId = validatedConfig.conversationConfigurationId;
    }
    if (validatedConfig.voicePublicDomain) {
      this.voicePublicDomain = validatedConfig.voicePublicDomain;
    }
    if (validatedConfig.instancePublicDomain) {
      this.instancePublicDomain = validatedConfig.instancePublicDomain;
    }
    // voiceWebsocketPath / voiceActionPath / voiceCallEventPath always have schema defaults
    this.voiceWebsocketPath = validatedConfig.voiceWebsocketPath;
    this.voiceActionPath = validatedConfig.voiceActionPath;
    this.voiceCallEventPath = validatedConfig.voiceCallEventPath;
    if (validatedConfig.cintelConfigurationId) {
      this.cintelConfigurationId = validatedConfig.cintelConfigurationId;
    }
    if (validatedConfig.cintelSummaryOperatorSid) {
      this.cintelSummaryOperatorSid = validatedConfig.cintelSummaryOperatorSid;
    }
    if (validatedConfig.region) {
      this.region = validatedConfig.region;
    }
    if (validatedConfig.studioHandoffFlowSid) {
      this.studioHandoffFlowSid = validatedConfig.studioHandoffFlowSid;
    }
  }

  /**
   * Create TACConfig from environment variables.
   *
   * Required environment variables:
   * - TWILIO_ACCOUNT_SID: Twilio Account SID
   * - TWILIO_AUTH_TOKEN: Twilio Auth Token for API authentication
   * - TWILIO_API_KEY: Twilio API Key SID (starts with SK)
   * - TWILIO_API_SECRET: Twilio API Secret for API Key authentication
   *
   * Optional environment variables:
   * - TWILIO_PHONE_NUMBER / TWILIO_PHONE_NUMBERS: phone number(s) for the voice and SMS
   *   channels, which require at least one — see **Multi-Value Senders** below.
   * - TWILIO_WHATSAPP_NUMBER / TWILIO_WHATSAPP_NUMBERS: WhatsApp number(s) for the
   *   WhatsApp channel (e.g., 'whatsapp:+1234567890')
   * - TWILIO_RCS_SENDER_ID / TWILIO_RCS_SENDER_IDS: RCS Sender ID(s) for the RCS channel
   * - TWILIO_CONVERSATION_CONFIGURATION_ID: Conversation Orchestrator configuration ID (enables orchestrated mode)
   * - TWILIO_VOICE_PUBLIC_DOMAIN: Public domain for voice routes (required for voice; a port and/or base path are allowed, e.g., 'abc123.ngrok.app', 'example.ngrok.app:8080', or 'example.com/server1')
   * - TWILIO_INSTANCE_PUBLIC_DOMAIN: This process's own directly-routable host, for pinning a
   *   call's out-of-band webhooks to the instance holding its WebSocket (multi-replica voice only)
   * - TWILIO_VOICE_WEBSOCKET_PATH: Path for the voice WebSocket (default: /ws)
   * - TWILIO_VOICE_ACTION_PATH: Path for the ConversationRelay action callback (default: /conversation-relay-callback)
   * - TWILIO_VOICE_CALL_EVENT_PATH: Base path for the call-event callbacks — status, async AMD, recording (default: /twilio/call-events)
   * - TWILIO_REGION: Twilio region subdomain for API routing (e.g. transforms base URLs to `https://{product}.{region}.twilio.com`)
   * - TWILIO_STUDIO_HANDOFF_FLOW_SID: Studio Flow SID used by createStudioHandoffTool for human handoff
   *
   * Multi-Value Senders:
   * - Each singular env var (TWILIO_PHONE_NUMBER, TWILIO_RCS_SENDER_ID,
   *   TWILIO_WHATSAPP_NUMBER) pairs with a plural, comma-separated one
   *   (TWILIO_PHONE_NUMBERS, TWILIO_RCS_SENDER_IDS, TWILIO_WHATSAPP_NUMBERS),
   *   e.g. `TWILIO_PHONE_NUMBERS=+1555,+1444`. Whichever side is set back-fills
   *   the other: the singular becomes the default sender and the plural the full
   *   allowlist. Entries are whitespace-trimmed and de-duplicated, with the
   *   default kept first. All three pairs are optional at the config level; each
   *   channel requires its own pair at construction (Voice and SMS need
   *   `phoneNumber`/`phoneNumbers`).
   *
   * Memory Configuration (defaults defined in TwilioMemoryConfigSchema):
   * - TWILIO_MEMORY_PROFILE_TRAIT_GROUPS: Trait groups to include (comma-separated, e.g., "Contact,Preferences")
   * - TWILIO_MEMORY_OBSERVATIONS_LIMIT: Max observations in memory retrieval
   * - TWILIO_MEMORY_SUMMARIES_LIMIT: Max summaries in memory retrieval
   * - TWILIO_MEMORY_COMMUNICATIONS_LIMIT: Max communications in memory retrieval
   * - TWILIO_MEMORY_RELEVANCE_THRESHOLD: Min relevance score (0.0-1.0)
   * - TWILIO_MEMORY_PHONE_TRAIT_GROUP: Trait group that holds the phone identifier on new profiles (default "Contact")
   * - TWILIO_MEMORY_PHONE_TRAIT_FIELD: Trait field within phoneTraitGroup (default "phone")
   *
   * @throws Error if required environment variables are not set or invalid
   *
   * @example
   * ```typescript
   * // Ensure env vars are set before calling (e.g. via dotenv, Docker, CI, etc.)
   * const config = TACConfig.fromEnv();
   *
   * // Use in TAC initialization
   * const tac = new TAC({ config });
   * ```
   */
  public static fromEnv(): TACConfig {
    // Check for required environment variables
    // The phone number env vars are optional here: only the Voice and SMS
    // channels require one, and enforce it at construction.
    const requiredVars = [
      { key: EnvironmentVariables.TWILIO_ACCOUNT_SID, name: 'TWILIO_ACCOUNT_SID' },
      { key: EnvironmentVariables.TWILIO_AUTH_TOKEN, name: 'TWILIO_AUTH_TOKEN' },
      { key: EnvironmentVariables.TWILIO_API_KEY, name: 'TWILIO_API_KEY' },
      { key: EnvironmentVariables.TWILIO_API_SECRET, name: 'TWILIO_API_SECRET' },
    ];

    // Throw error for missing required variables (like Python's KeyError)
    for (const { key, name } of requiredVars) {
      if (!process.env[key]) {
        throw new Error(`Missing required environment variable: ${name}`);
      }
    }

    // Parse memory configuration from environment variables
    const traitGroupsStr = process.env[EnvironmentVariables.TWILIO_MEMORY_PROFILE_TRAIT_GROUPS];
    // Parse trait groups, filtering out empty strings from malformed CSV (e.g., "A,,B,")
    // Treat empty/whitespace-only strings and delimiter-only inputs as undefined for consistency
    const trimmedTraitGroups = traitGroupsStr?.trim();
    const parsedTraitGroups =
      trimmedTraitGroups && trimmedTraitGroups.length > 0
        ? trimmedTraitGroups
            .split(',')
            .map(g => g.trim())
            .filter(g => g.length > 0)
        : undefined;
    const traitGroups =
      parsedTraitGroups && parsedTraitGroups.length > 0 ? parsedTraitGroups : undefined;

    // Helper to parse integer from env var with validation and bounds checking.
    // Returns undefined when the env var is not set, letting the Zod schema apply defaults.
    const parseIntEnv = (
      envVarName: string,
      value: string | undefined,
      min: number,
      max: number
    ): number | undefined => {
      if (!value) return undefined;
      const trimmed = value.trim();
      if (trimmed.length === 0) return undefined;

      const parsed = Number(trimmed);
      if (!Number.isFinite(parsed)) {
        throw new Error(`Invalid ${envVarName}: expected an integer, got "${value}"`);
      }
      if (!Number.isInteger(parsed)) {
        throw new Error(`Invalid ${envVarName}: expected an integer, got "${value}"`);
      }
      if (parsed < min || parsed > max) {
        throw new Error(`Invalid ${envVarName}: must be between ${min} and ${max}, got ${parsed}`);
      }
      return parsed;
    };

    // Helper to parse float from env var with validation and bounds checking.
    // Returns undefined when the env var is not set, letting the Zod schema apply defaults.
    const parseFloatEnv = (
      envVarName: string,
      value: string | undefined,
      min: number,
      max: number
    ): number | undefined => {
      if (!value) return undefined;
      const trimmed = value.trim();
      if (trimmed.length === 0) return undefined;

      const parsed = Number(trimmed);
      if (!Number.isFinite(parsed)) {
        throw new Error(`Invalid ${envVarName}: expected a number, got "${value}"`);
      }
      if (parsed < min || parsed > max) {
        throw new Error(`Invalid ${envVarName}: must be between ${min} and ${max}, got ${parsed}`);
      }
      return parsed;
    };

    // Parse a comma-separated env var into a trimmed, non-empty list.
    const splitCsvEnv = (value: string | undefined): string[] =>
      (value ?? '')
        .split(',')
        .map(part => part.trim())
        .filter(part => part.length > 0);

    const rawConfig = {
      accountSid: process.env[EnvironmentVariables.TWILIO_ACCOUNT_SID]!,
      authToken: process.env[EnvironmentVariables.TWILIO_AUTH_TOKEN]!,
      apiKey: process.env[EnvironmentVariables.TWILIO_API_KEY]!,
      apiSecret: process.env[EnvironmentVariables.TWILIO_API_SECRET]!,
      phoneNumber: process.env[EnvironmentVariables.TWILIO_PHONE_NUMBER] || undefined,
      phoneNumbers: splitCsvEnv(process.env[EnvironmentVariables.TWILIO_PHONE_NUMBERS]),
      rcsSenderId: process.env[EnvironmentVariables.TWILIO_RCS_SENDER_ID],
      rcsSenderIds: splitCsvEnv(process.env[EnvironmentVariables.TWILIO_RCS_SENDER_IDS]),
      whatsappNumber: process.env[EnvironmentVariables.TWILIO_WHATSAPP_NUMBER] || undefined,
      whatsappNumbers: splitCsvEnv(process.env[EnvironmentVariables.TWILIO_WHATSAPP_NUMBERS]),
      memoryConfig: {
        traitGroups,
        observationsLimit: parseIntEnv(
          'TWILIO_MEMORY_OBSERVATIONS_LIMIT',
          process.env[EnvironmentVariables.TWILIO_MEMORY_OBSERVATIONS_LIMIT],
          0,
          100
        ),
        summariesLimit: parseIntEnv(
          'TWILIO_MEMORY_SUMMARIES_LIMIT',
          process.env[EnvironmentVariables.TWILIO_MEMORY_SUMMARIES_LIMIT],
          0,
          100
        ),
        communicationsLimit: parseIntEnv(
          'TWILIO_MEMORY_COMMUNICATIONS_LIMIT',
          process.env[EnvironmentVariables.TWILIO_MEMORY_COMMUNICATIONS_LIMIT],
          0,
          100
        ),
        relevanceThreshold: parseFloatEnv(
          'TWILIO_MEMORY_RELEVANCE_THRESHOLD',
          process.env[EnvironmentVariables.TWILIO_MEMORY_RELEVANCE_THRESHOLD],
          0.0,
          1.0
        ),
        phoneTraitGroup:
          process.env[EnvironmentVariables.TWILIO_MEMORY_PHONE_TRAIT_GROUP] || undefined,
        phoneTraitField:
          process.env[EnvironmentVariables.TWILIO_MEMORY_PHONE_TRAIT_FIELD] || undefined,
      },
      conversationConfigurationId:
        process.env[EnvironmentVariables.TWILIO_CONVERSATION_CONFIGURATION_ID] || undefined,
      voicePublicDomain: process.env[EnvironmentVariables.TWILIO_VOICE_PUBLIC_DOMAIN],
      instancePublicDomain: process.env[EnvironmentVariables.TWILIO_INSTANCE_PUBLIC_DOMAIN],
      voiceWebsocketPath:
        process.env[EnvironmentVariables.TWILIO_VOICE_WEBSOCKET_PATH] || undefined,
      voiceActionPath: process.env[EnvironmentVariables.TWILIO_VOICE_ACTION_PATH] || undefined,
      voiceCallEventPath:
        process.env[EnvironmentVariables.TWILIO_VOICE_CALL_EVENT_PATH] || undefined,
      cintelConfigurationId: process.env[EnvironmentVariables.TWILIO_TAC_CI_CONFIGURATION_ID],
      cintelSummaryOperatorSid:
        process.env[EnvironmentVariables.TWILIO_TAC_CI_SUMMARY_OPERATOR_SID],
      region: process.env[EnvironmentVariables.TWILIO_REGION],
      studioHandoffFlowSid: process.env[EnvironmentVariables.TWILIO_STUDIO_HANDOFF_FLOW_SID],
    };

    return new TACConfig(rawConfig);
  }

  /**
   * Path a call-event callback is served at.
   *
   * Single source of truth: the voice channel builds callback URLs from this
   * and TACServer registers routes at it, so the two can't drift.
   */
  public callEventPath(kind: CallEventKind): string {
    return callEventPathFor(this.voiceCallEventPath, kind);
  }

  /**
   * Host Twilio should reach for a call in progress: {@link instancePublicDomain}
   * if set, else the shared {@link voicePublicDomain}.
   */
  public get voiceCallbackDomain(): string | undefined {
    return this.instancePublicDomain ?? this.voicePublicDomain;
  }

  /**
   * Public URL for a call-event callback, or `undefined` without a public domain.
   */
  public callEventUrl(kind: CallEventKind): string | undefined {
    const domain = this.voiceCallbackDomain;
    if (!domain) {
      return undefined;
    }
    return tagCallbackUrl(this, `https://${domain}${this.callEventPath(kind)}`);
  }

  /**
   * Whether Conversation Orchestrator is configured.
   * Returns false in voice-only mode (no conversationConfigurationId).
   *
   * @internal
   */
  public isOrchestratorEnabled(): boolean {
    return this.conversationConfigurationId !== undefined;
  }

  /**
   * Get basic auth credentials for Twilio APIs
   */
  public getBasicAuthCredentials(): { username: string; password: string } {
    return {
      username: this.accountSid,
      password: this.authToken,
    };
  }
}

/**
 * `url` with `accountSid` set when the TAC is served by a multi-tenant server;
 * otherwise `url` unchanged.
 *
 * Only the query changes: the first `accountSid` parameter is replaced in
 * place and any others are dropped, else `accountSid` is appended. Names are
 * compared percent-decoded, as the server reads them, so `%61ccountSid` is
 * replaced too. Everything else stays exactly as written.
 *
 * @internal
 */
export function tagCallbackUrl(
  config: Pick<TACConfig, 'accountSid' | 'accountSidInCallbackUrls'>,
  url: string
): string {
  if (!config.accountSidInCallbackUrls) {
    return url;
  }
  const hashAt = url.indexOf('#');
  const beforeFragment = hashAt === -1 ? url : url.slice(0, hashAt);
  const fragment = hashAt === -1 ? '' : url.slice(hashAt);
  const queryAt = beforeFragment.indexOf('?');
  const base = queryAt === -1 ? beforeFragment : beforeFragment.slice(0, queryAt);
  const query = queryAt === -1 ? '' : beforeFragment.slice(queryAt + 1);
  const tag = `accountSid=${config.accountSid}`;
  const segments: string[] = [];
  let tagged = false;
  for (const segment of query ? query.split('&') : []) {
    if (decodedQueryKey(segment) !== 'accountSid') {
      segments.push(segment);
    } else if (!tagged) {
      segments.push(tag);
      tagged = true;
    }
  }
  if (!tagged) {
    segments.push(tag);
  }
  return `${base}?${segments.join('&')}${fragment}`;
}

function decodedQueryKey(segment: string): string {
  const key = segment.split('=', 1)[0] ?? segment;
  try {
    return decodeURIComponent(key);
  } catch {
    // A malformed escape can't decode to `accountSid` either way; Python's unquote keeps it as is.
    return key;
  }
}

/**
 * Path a call-event callback is served at, under a `voiceCallEventPath` base.
 *
 * @internal
 */
export function callEventPathFor(basePath: string, kind: CallEventKind): string {
  return `${basePath.replace(/\/+$/, '')}/${kind}`;
}
