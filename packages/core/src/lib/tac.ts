import {
  TACConfigInput,
  ConversationSession,
  ConversationId,
  ProfileId,
  ProfileResponse,
  ChannelType,
  OperatorProcessingResult,
  ConversationParticipant,
} from '../types';
import { TACMemoryResponse } from './tac-memory-response';
import { TACConfig } from './config';
import { MemoryClient } from '../clients/memory';
import { ConversationClient } from '../clients/conversation';
import { KnowledgeClient } from '../clients/knowledge';
import { BaseChannel } from '../channels/base';
import { Logger, createLogger, withLogTags, withScrubbing } from './logger';
import { shutdownAnalytics, trackEvent } from './analytics';
import { maskAddress, redactErrorContext, redactErrorForLog } from '../util/log-redaction';
import { OperatorResultProcessor } from './operator-result-processor';
import { ExpiringMap } from '../util/expiring-map';
import { errorLogFields } from '../util/error-log-fields';

/**
 * How long a participant lookup is shared between the channels handling one CO
 * webhook. Long enough to span a fan-out and its retries, short enough that
 * participants can't drift meaningfully.
 */
const SHARED_PARTICIPANTS_TTL_MS = 60_000;

/**
 * How long a reported "Conversation Ended" is remembered, so the channels
 * handed one CLOSED webhook report it once. Spans the fan-out and its retries,
 * like the shared participant lookup.
 */
const ENDED_REPORT_TTL_MS = 60_000;

export interface TACOptions {
  config?: TACConfig | TACConfigInput;
  /**
   * Logger for TAC and its channels and clients. Phone numbers and emails in
   * its log calls, and its children's, are masked as in {@link createLogger}.
   * Bindings already on the logger when it is passed in are logged as they are.
   */
  logger?: Logger;
}

/**
 * Callback function signatures for TAC events
 */
export type MessageReadyCallback = (params: {
  conversationId: ConversationId;
  profileId: ProfileId | undefined;
  message: string;
  author: string;
  memory: TACMemoryResponse | undefined;
  session: ConversationSession;
  channel: ChannelType;
  /**
   * Set on ConversationRelay voice turns only. Aborted when the caller
   * interrupts the turn or hangs up. Once it is aborted, a string the callback
   * returns is not auto-sent, so stop work early when it fires. A message sent
   * with `channel.sendResponse()` is still sent.
   */
  abortSignal?: AbortSignal;
}) => Promise<string | null | void> | string | null | void;

/**
 * Callback registered with {@link TAC.onInterrupt}, invoked when the caller
 * interrupts the agent on a voice call.
 */
export type InterruptCallback = (params: {
  /** The interrupted conversation. */
  conversationId: ConversationId;
  /**
   * Text the agent had spoken when interrupted. `undefined` if
   * ConversationRelay doesn't report it.
   */
  utteranceUntilInterrupt: string | undefined;
  /**
   * How long the agent had been speaking, in milliseconds. `undefined` if
   * ConversationRelay doesn't report it.
   */
  durationUntilInterruptMs: number | undefined;
  /** The live session for the call. */
  session: ConversationSession;
}) => Promise<void> | void;

export type ConversationEndedCallback = (params: {
  session: ConversationSession;
}) => Promise<void> | void;

/**
 * Main Twilio Agent Connect class
 *
 * Central orchestrator that manages configuration, channels (SMS, WhatsApp, Chat, Voice),
 * callbacks, and coordinates between memory, conversations, and LLM integrations.
 */
export class TAC {
  private static readonly FACTORY_TOKEN = Symbol('TAC.create');

  private readonly config: TACConfig;
  public readonly logger: Logger;
  private memoryClient: MemoryClient | null = null;
  private knowledgeClient: KnowledgeClient | null = null;
  private conversationClient: ConversationClient | null = null;
  private readonly channelsByType: Map<ChannelType, BaseChannel>;
  private cintelProcessor?: OperatorResultProcessor;

  private memoryStoreId: string | undefined;
  private conversationsV1BridgeServiceId: string | undefined;

  // Callback registrations
  private messageReadyCallback?: MessageReadyCallback;
  private interruptCallback?: InterruptCallback;
  private conversationEndedCallback?: ConversationEndedCallback;

  // In-flight or recent participant lookups, keyed by conversation id — see
  // listParticipantsShared.
  private readonly participantLookups = new ExpiringMap<Promise<ConversationParticipant[]>>({
    ttlMs: SHARED_PARTICIPANTS_TTL_MS,
  });

  // Conversations recently reported ended — see reportConversationEnded.
  private readonly reportedEnded = new ExpiringMap<true>({ ttlMs: ENDED_REPORT_TTL_MS });

  // Tags on every record from `logger` and its children — see tagLogsWithAccountSid.
  private readonly logTags: Record<string, unknown> = {};

  // Open activities (requests, live WebSockets) — see trackActivity.
  private openActivities = 0;
  private idleSinceMs = performance.now();
  private idleWaiters: Array<() => void> = [];

  private constructor(token: symbol, options: TACOptions = {}) {
    if (token !== TAC.FACTORY_TOKEN) {
      throw new Error('TAC constructor is private. Use TAC.create() instead of new TAC().');
    }
    // Handle config resolution:
    // - If it's already a TACConfig instance, use it
    // - If it's data, create a new TACConfig
    // - If not provided, load from environment variables
    const finalConfig = options.config
      ? options.config instanceof TACConfig
        ? options.config
        : new TACConfig(options.config)
      : TACConfig.fromEnv();
    const finalLogger = options.logger
      ? withScrubbing(options.logger)
      : createLogger({ name: 'tac' });

    this.config = finalConfig;
    this.logger = withLogTags(finalLogger, this.logTags);
    this.channelsByType = new Map();
  }

  public static async create(options: TACOptions = {}): Promise<TAC> {
    const tac = new TAC(TAC.FACTORY_TOKEN, options);

    if (!tac.config.isOrchestratorEnabled()) {
      tac.logger.info(
        'Voice-only mode: conversationConfigurationId not set, skipping Conversation Orchestrator initialization'
      );
      return tac;
    }

    try {
      tac.conversationClient = new ConversationClient(
        tac.config,
        tac.logger.child({ component: 'conversation' })
      );

      // Safe: we already returned early if !isOrchestratorEnabled(), so conversationConfigurationId is defined
      const conversationConfig = await tac.conversationClient.getConfiguration(
        tac.config.conversationConfigurationId!
      );

      tac.memoryStoreId = conversationConfig.memoryStoreId;
      tac.conversationsV1BridgeServiceId =
        conversationConfig.conversationsV1Bridge?.serviceId ?? undefined;
      tac.memoryClient = new MemoryClient(
        tac.config,
        conversationConfig.memoryStoreId,
        tac.logger.child({ component: 'memory' })
      );

      tac.knowledgeClient = new KnowledgeClient(
        tac.config,
        tac.logger.child({ component: 'knowledge' })
      );

      if (tac.config.cintelConfigurationId) {
        tac.cintelProcessor = new OperatorResultProcessor(
          tac.memoryClient,
          {
            configurationId: tac.config.cintelConfigurationId,
            summaryOperatorSid: tac.config.cintelSummaryOperatorSid,
          },
          tac.logger.child({ component: 'cintel' })
        );
      }

      return tac;
    } catch (error) {
      tac.logger.error({ err: error }, 'TAC initialization failed');
      throw error;
    }
  }

  /**
   * Register a channel with the framework, routing its inbound messages to the
   * {@link TAC.onMessageReady} callback and shutting it down with {@link TAC.shutdown}.
   *
   * `TACServer` registers the channels passed to it (`voiceChannel` /
   * `messagingChannels`), so you only need this when wiring channels into your
   * own web framework instead of `TACServer`.
   *
   * Only one channel per type is registered: registering a different instance
   * of the same type shuts down and replaces the existing one. Registering the
   * same instance again is a no-op.
   *
   * @throws Error if the channel was built for another TAC.
   */
  public registerChannel(channel: BaseChannel): void {
    if (!channel.isBuiltFor(this)) {
      throw new Error('Channel was built for another TAC instance');
    }
    const existingChannel = this.channelsByType.get(channel.channelType);
    if (existingChannel === channel) {
      // Re-running the setup would overwrite callbacks set since the first
      // registration, and the replace path below would shut this channel down.
      this.logger.debug({ channel: channel.channelType }, 'Channel already registered');
      return;
    }

    this.logger.info({ channel: channel.channelType }, 'Registering channel');

    // Remove existing channel of same type
    if (existingChannel) {
      this.logger.info({ channel: channel.channelType }, 'Replacing existing channel registration');
      existingChannel.shutdown();
    }

    this.channelsByType.set(channel.channelType, channel);

    // Set up channel event listeners
    this.setupChannelEventListeners(channel);

    this.logger.info({ channel: channel.channelType }, 'Channel registration complete');
  }

  /**
   * Set up event listeners for a channel
   */
  private setupChannelEventListeners(channel: BaseChannel): void {
    // Handle channel errors directly
    channel.on(
      'error',
      ({ error, context }: { error: Error; context?: Record<string, unknown> }) => {
        this.logger.error(
          { ...errorLogFields(redactErrorForLog(error)), ...redactErrorContext(context) },
          'Channel error'
        );
      }
    );

    // Handle message received events for SMS channels
    channel.on(
      'messageReceived',
      // eslint-disable-next-line @typescript-eslint/no-misused-promises -- Intentionally async callback
      async (data: {
        conversationId: ConversationId;
        profileId: ProfileId | undefined;
        message: string;
        author: string;
        userMemory: TACMemoryResponse | undefined;
        session?: ConversationSession;
      }): Promise<void> => {
        await this.handleMessageReady({ ...data, channelType: channel.channelType });
      }
    );

    // Handle voice prompt events
    channel.on(
      'prompt',
      // eslint-disable-next-line @typescript-eslint/no-misused-promises -- Intentionally async callback
      async ({
        conversationId,
        transcript,
        userMemory,
        session,
        abortSignal,
      }: {
        conversationId: ConversationId;
        transcript: string;
        userMemory?: TACMemoryResponse;
        session?: ConversationSession;
        abortSignal: AbortSignal;
      }): Promise<void> => {
        // Use session from event if available, otherwise get from channel
        const eventSession = session || channel.getConversationSession(conversationId);
        if (eventSession) {
          await this.handleMessageReady({
            conversationId,
            profileId: eventSession.profileId ? (eventSession.profileId as ProfileId) : undefined,
            message: transcript,
            author: 'user',
            userMemory,
            channelType: channel.channelType,
            session: eventSession,
            abortSignal,
          });
        }
      }
    );

    // Handle voice interrupt events
    channel.on(
      'interrupt',
      // eslint-disable-next-line @typescript-eslint/no-misused-promises -- Intentionally async event handler
      async ({
        conversationId,
        utteranceUntilInterrupt,
        durationUntilInterruptMs,
      }: {
        conversationId: ConversationId;
        utteranceUntilInterrupt: string | undefined;
        durationUntilInterruptMs: number | undefined;
      }) => {
        const session = channel.getConversationSession(conversationId);
        if (session && this.interruptCallback) {
          try {
            await this.interruptCallback({
              conversationId,
              utteranceUntilInterrupt,
              durationUntilInterruptMs,
              session,
            });
          } catch (error) {
            this.logger.error(
              { err: error, conversation_id: conversationId },
              'Interrupt callback error'
            );
          }
        }
      }
    );

    // Handle conversation ended events. Installed as the channel's forwarder so
    // the channel can tell it apart from a handler registered on it directly.
    channel.setConversationEndedForwarderInternal(
      async ({ session }: { session: ConversationSession }) => {
        if (this.conversationEndedCallback) {
          try {
            await this.conversationEndedCallback({ session });
          } catch (error) {
            this.logger.error(
              { err: error, conversation_id: session.conversationId },
              'Conversation ended callback error'
            );
          }
        }
      }
    );
  }

  /**
   * Handle message ready event from channels
   */
  private async handleMessageReady(data: {
    conversationId: ConversationId;
    profileId: ProfileId | undefined;
    message: string;
    author: string;
    userMemory: TACMemoryResponse | undefined;
    channelType: ChannelType;
    /**
     * The turn's session. Messaging channels keep no session store, so they
     * hand it over with the event; voice passes its live session.
     */
    session?: ConversationSession;
    abortSignal?: AbortSignal;
  }): Promise<void> {
    this.logger.debug(
      {
        conversation_id: data.conversationId,
        profile_id: data.profileId,
        author: maskAddress(data.author),
        message_length: data.message.length,
        channel: data.channelType,
        operation: 'handle_message_ready',
      },
      'Handling message ready'
    );

    if (!this.messageReadyCallback) {
      this.logger.warn('No message ready callback registered');
      return;
    }

    try {
      // Use the channel type passed from the event handler, not lookup by conversation ID
      // This ensures voice prompts use voice channel even if SMS also has this conversation
      const channel = this.channelsByType.get(data.channelType);
      if (!channel) {
        throw new Error(`No channel found for type ${data.channelType}`);
      }

      this.logger.debug(
        { conversation_id: data.conversationId, channel: channel.channelType },
        'Using channel for message'
      );

      const session = data.session ?? channel.getConversationSession(data.conversationId);
      if (!session) {
        throw new Error(`No session found for conversation ${data.conversationId}`);
      }

      // Memory is now fetched by channels based on their memoryMode configuration
      const memory = data.userMemory;

      // The caller interrupted (or hung up) before the callback started,
      // for example during memory retrieval: the turn is already stale.
      if (data.abortSignal?.aborted) {
        this.logger.info(
          { conversation_id: data.conversationId },
          'Turn was interrupted before the callback ran, skipping it'
        );
        return;
      }

      // Execute callback
      this.logger.debug(
        { conversation_id: data.conversationId },
        'Executing message ready callback'
      );
      try {
        const response = await this.messageReadyCallback({
          conversationId: data.conversationId,
          profileId: data.profileId,
          message: data.message,
          author: data.author,
          memory: memory ?? undefined,
          session,
          channel: channel.channelType,
          ...(data.abortSignal !== undefined && { abortSignal: data.abortSignal }),
        });
        this.logger.debug(
          { conversation_id: data.conversationId },
          'Message ready callback completed'
        );

        // Auto-send if callback returned a string
        if (typeof response === 'string') {
          if (data.abortSignal?.aborted) {
            // Speaking a reply to an utterance the caller talked over (or after
            // they hung up) is stale. Streaming replies stop on the same signal
            // in ConversationRelayProvider.sendStreamingResponse.
            this.logger.info(
              { conversation_id: data.conversationId },
              'Turn was interrupted, skipping auto-send'
            );
          } else if (response === '') {
            this.logger.warn(
              { conversation_id: data.conversationId },
              'Callback returned empty string, skipping auto-send'
            );
          } else {
            try {
              // Hand back the session so messaging channels needn't rebuild it.
              await channel.sendResponse(session, response);
            } catch (sendError) {
              this.logger.error(
                { err: sendError, conversation_id: data.conversationId },
                'Failed to auto-send callback response'
              );
            }
          }
        }
      } catch (error) {
        this.logger.error(
          { err: error, conversation_id: data.conversationId },
          'Message ready callback error'
        );
      }

      this.logger.debug({ conversation_id: data.conversationId }, 'Message handling completed');
    } catch (error) {
      this.logger.error(
        { err: error, conversation_id: data.conversationId },
        'Message handling error'
      );
    }
  }

  /**
   * Register callback for when messages are ready to be processed.
   * Return a string to auto-send, or null/void for manual handling.
   */
  public onMessageReady(callback: MessageReadyCallback): void {
    this.messageReadyCallback = callback;
  }

  /**
   * Register callback invoked when the caller interrupts the agent on a voice call.
   *
   * Currently fired by the ConversationRelay voice provider. The callback receives
   * `conversationId`, the call's `session`, `utteranceUntilInterrupt` (the text the
   * agent had spoken when interrupted) and `durationUntilInterruptMs` (how long it
   * had been speaking); either of the last two may be `undefined` if
   * ConversationRelay doesn't report it. Errors thrown by the callback are logged,
   * not rethrown.
   *
   * @example
   * ```typescript
   * tac.onInterrupt(({ conversationId, utteranceUntilInterrupt, durationUntilInterruptMs }) => {
   *   console.log(
   *     `${conversationId} interrupted after ${durationUntilInterruptMs} ms: ` +
   *       JSON.stringify(utteranceUntilInterrupt)
   *   );
   * });
   * ```
   */
  public onInterrupt(callback: InterruptCallback): void {
    this.interruptCallback = callback;
  }

  /**
   * Register callback for when a conversation ends.
   *
   * Fires when Conversation Orchestrator closes a conversation, on whichever
   * replica receives the CLOSED webhook — so the session it receives is
   * rebuilt from Conversation Orchestrator's participant list (identity only:
   * `conversationId`, `profileId`, participants). On messaging, read the
   * conversation's stored metadata with `conversationMetadata(session)`.
   * Relay-only and Media
   * Streams voice calls have no CO conversation, so they fire it at WebSocket
   * teardown with the live session instead. For an orchestrated call's live
   * state (transcript, `metadata`), use `VoiceChannel.onCallEnded`.
   *
   * At-least-once across webhook retries and replicas, like `onMessageReady`.
   */
  public onConversationEnded(callback: ConversationEndedCallback): void {
    this.conversationEndedCallback = callback;
  }

  /**
   * Add `accountSid` to the callback URLs this TAC builds. Called by the
   * multi-tenant `TACServer` and `createTACInstanceCache`, which route
   * callbacks by that tag.
   *
   * @internal
   */
  public enableAccountSidInCallbackUrls(): void {
    this.config.accountSidInCallbackUrls = true;
  }

  /**
   * Add `accountSid` to every record from this TAC's logger and its children
   * (clients, channels, providers), including those made before the call.
   * Called by the multi-tenant `TACServer` when it serves the TAC, so a TAC
   * from a custom `getTAC` is tagged like one the instance cache built.
   *
   * @internal
   */
  public tagLogsWithAccountSid(): void {
    this.logTags.accountSid = this.config.accountSid;
  }

  /**
   * Whether an `onConversationEnded` handler is registered. Channels check this
   * before rebuilding a session from Conversation Orchestrator: with no
   * handler, there is nothing to hand it to.
   *
   * @internal
   */
  public hasConversationEndedCallback(): boolean {
    return this.conversationEndedCallback !== undefined;
  }

  /**
   * List a conversation's participants, shared across channels briefly.
   *
   * A CO webhook is handed to every channel, and several may need the same
   * conversation's participants — to rebuild a closed conversation's session
   * for `onConversationEnded`. Concurrent callers share one in-flight request, and
   * later callers reuse its result until a minute after the request started. A
   * failure isn't cached. Not for paths that need fresh participants, like
   * reconciliation or resolving a session by CallSid.
   *
   * @throws If Conversation Orchestrator isn't configured, or whatever
   *   `listParticipants` throws.
   * @internal
   */
  public listParticipantsShared(conversationId: string): Promise<ConversationParticipant[]> {
    const client = this.conversationClient;
    if (client === null) {
      return Promise.reject(new Error('Conversation Orchestrator is not configured'));
    }
    const existing = this.participantLookups.get(conversationId);
    if (existing !== undefined) {
      return existing;
    }
    const lookup = client.listParticipants(conversationId);
    this.participantLookups.set(conversationId, lookup);
    // Drop a failed lookup so it isn't served from the cache; the original
    // promise still rejects for its callers.
    lookup.catch(() => {
      if (this.participantLookups.get(conversationId) === lookup) {
        this.participantLookups.delete(conversationId);
      }
    });
    return lookup;
  }

  /**
   * Report "Conversation Ended" for a conversation Conversation Orchestrator
   * closed, once per process.
   *
   * Every channel is handed the CLOSED webhook, and its payload doesn't say
   * which channel the conversation was on. Finding out would take a
   * participant lookup made only for telemetry, so the event carries no
   * `channel`: join it to "Conversation Started" on `conversation_id`. The
   * first channel to report a conversation wins; the rest are dropped.
   *
   * @param durationMs - CO's `updatedAt − createdAt`; `undefined` leaves it
   *   out rather than guessing.
   * @internal
   */
  public reportConversationEnded(conversationId: string, durationMs: number | undefined): void {
    if (this.reportedEnded.has(conversationId)) {
      return;
    }
    this.reportedEnded.set(conversationId, true);
    trackEvent('Conversation Ended', this.config, {
      conversation_id: conversationId,
      ...(durationMs !== undefined && { duration_ms: durationMs }),
    });
  }

  /**
   * Whether Conversation Orchestrator is configured.
   * Returns false in voice-only mode.
   *
   * @internal
   */
  public isOrchestratorEnabled(): boolean {
    return this.config.isOrchestratorEnabled();
  }

  /**
   * Registered channels, in registration order.
   *
   * @internal
   */
  public get channels(): readonly BaseChannel[] {
    return [...this.channelsByType.values()];
  }

  /**
   * Get registered channel by type
   */
  public getChannel<T extends BaseChannel>(channelType: ChannelType): T | undefined {
    return this.channelsByType.get(channelType) as T | undefined;
  }

  /**
   * Get configuration
   */
  public getConfig(): TACConfig {
    return this.config;
  }

  /**
   * Get memory client for advanced memory operations.
   * Returns null in voice-only mode.
   */
  public getMemoryClient(): MemoryClient | null {
    return this.memoryClient;
  }

  /**
   * Get the memory store ID resolved from the ConversationConfiguration at startup.
   * Returns undefined in voice-only mode.
   */
  public getMemoryStoreId(): string | undefined {
    return this.memoryStoreId;
  }

  /**
   * The Conversations v1 service (`IS...`) the ConversationConfiguration
   * bridges, read at startup. Undefined when it has no v1 bridge, and in
   * voice-only mode.
   *
   * @internal
   */
  public getConversationsV1BridgeServiceId(): string | undefined {
    return this.conversationsV1BridgeServiceId;
  }

  /**
   * Get knowledge client for knowledge base operations.
   * Returns null in voice-only mode.
   */
  public getKnowledgeClient(): KnowledgeClient | null {
    return this.knowledgeClient;
  }

  /**
   * Get conversation client for advanced conversation operations.
   * Returns null in voice-only mode.
   */
  public getConversationClient(): ConversationClient | null {
    return this.conversationClient;
  }

  /**
   * Check if Conversation Intelligence processing is enabled
   *
   * @returns true if CI processor is initialized, false otherwise
   */
  public isCintelEnabled(): boolean {
    return this.cintelProcessor !== undefined;
  }

  /**
   * Process a Conversation Intelligence operator result webhook event
   *
   * @param payload - The raw webhook payload from CI
   * @returns Promise containing the processing result
   * @throws Error if CI processor is not initialized
   */
  public async processCintelEvent(payload: unknown): Promise<OperatorProcessingResult> {
    if (!this.cintelProcessor) {
      throw new Error(
        'Conversation Intelligence processor is not initialized. ' +
          'Ensure cintelConfigurationId is provided in TAC configuration.'
      );
    }
    return this.cintelProcessor.processEvent(payload);
  }

  /**
   * Retrieve memories from Memory API with automatic fallback to Conversations API
   *
   * Also fetches the profile's traits into `session.profile`, in parallel with
   * the recall, unless `memoryConfig.fetchProfileTraits` is `false`.
   *
   * @param session - Conversation session context
   * @param query - Optional semantic search query
   * @param conversationId - Passed through to `/Recall` as-is. Sending one
   *   without a `query` makes Memory infer one from that conversation's history
   *   — an expensive server-side step — so leave it unset when there is no
   *   per-turn topic (e.g. `"once"` mode's cache-priming fetch).
   * @returns Promise containing TACMemoryResponse wrapper providing unified access to memory data.
   *
   * Attempts to retrieve from Memory API first:
   * - observations, summaries, and communications available
   * - communications include author name and type
   *
   * Falls back to Conversations API on error:
   * - observations and summaries are empty arrays
   * - communications have basic fields only (no author name/type)
   */
  public async retrieveMemory(
    session: ConversationSession,
    query?: string,
    conversationId?: string
  ): Promise<TACMemoryResponse> {
    if (!this.isOrchestratorEnabled()) {
      return new TACMemoryResponse([]);
    }

    try {
      // If profileId is missing, try to lookup profile using address
      if (!session.profileId) {
        // Check if authorInfo and address are available
        if (!session.authorInfo || !session.authorInfo.address) {
          throw new Error(
            'profileId is required for memory retrieval but was not found in ' +
              'conversation context. Additionally, authorInfo.address is not available ' +
              'for profile lookup. Ensure either profileId or authorInfo.address is ' +
              'provided when creating the ConversationSession.'
          );
        }

        // Determine identity type based on address format
        // Email addresses contain '@', phone numbers start with '+'
        const address = session.authorInfo.address;
        let identityType: 'email' | 'phone';
        if (address.includes('@')) {
          identityType = 'email';
        } else if (address.startsWith('+')) {
          identityType = 'phone';
        } else {
          throw new Error(
            `Unsupported authorInfo.address format '${maskAddress(address)}'. ` +
              "Expected an email address containing '@' or a phone number starting with '+'."
          );
        }
        this.logger.debug(
          { identityType, address: maskAddress(address), channel: session.channel },
          'profileId not found, attempting to lookup profile'
        );

        if (!this.memoryClient) {
          throw new Error('Memory client is not available');
        }

        // Lookup profile using appropriate identity type
        const lookupResponse = await this.memoryClient.lookupProfile(
          identityType,
          session.authorInfo.address
        );

        // Check if any profiles were found
        if (!lookupResponse.profiles || lookupResponse.profiles.length === 0) {
          throw new Error(
            `No profile found for ${identityType} ${maskAddress(session.authorInfo.address)}. ` +
              'Profile lookup returned no results. Ensure the identity ' +
              'is registered in the identity resolution system.'
          );
        }

        // Use the first profile ID
        session.profileId = lookupResponse.profiles[0];
      }

      if (!session.profileId) {
        throw new Error('Profile ID is required but was not resolved');
      }

      if (!this.memoryClient) {
        throw new Error('Memory client is not available');
      }

      const { profileId } = session;
      // Recall never returns traits, so they need their own request. It runs
      // alongside the recall and its failure is swallowed so it can't fail the recall.
      const profileFetch =
        !this.config.memoryConfig.fetchProfileTraits || session.profile
          ? Promise.resolve()
          : this.memoryClient
              .getProfile(profileId, this.config.memoryConfig.traitGroups)
              .then(profile => {
                session.profile = { profileId: profile.id, traits: profile.traits };
              })
              .catch((error: unknown) => {
                this.logger.warn(
                  { err: error },
                  `Failed to fetch profile for ${profileId}. Continuing without profile data.`
                );
              });

      const [memoryResponse] = await Promise.all([
        this.memoryClient.retrieveMemories(profileId, {
          conversationId,
          query,
          observationsLimit: this.config.memoryConfig.observationsLimit,
          summariesLimit: this.config.memoryConfig.summariesLimit,
          communicationsLimit: this.config.memoryConfig.communicationsLimit,
          relevanceThreshold: this.config.memoryConfig.relevanceThreshold,
        }),
        profileFetch,
      ]);
      return new TACMemoryResponse(memoryResponse);
    } catch (error) {
      this.logger.warn(
        { err: error },
        'Failed to retrieve memory from Memory API, falling back to Conversations API'
      );

      try {
        if (!this.conversationClient) {
          throw new Error('Conversation client is not available');
        }
        const communications = await this.conversationClient.listCommunications(
          session.conversationId
        );

        return new TACMemoryResponse(communications);
      } catch (fallbackError) {
        this.logger.error({ err: fallbackError }, 'Failed to retrieve communications');
        throw fallbackError;
      }
    }
  }

  /**
   * Fetch profile information with traits
   *
   * @param profileId - Profile ID to fetch
   * @returns Promise containing profile response or undefined if not available
   */
  public async fetchProfile(profileId: string): Promise<ProfileResponse | undefined> {
    if (!profileId) {
      this.logger.warn('profile_id is required for profile fetching but was not provided');
      return undefined;
    }

    if (!this.memoryClient) {
      this.logger.warn('Memory client is not available (voice-only mode)');
      return undefined;
    }

    try {
      const traitGroups = this.config.memoryConfig.traitGroups;
      const profileResponse = await this.memoryClient.getProfile(profileId, traitGroups);
      return profileResponse;
    } catch (error) {
      this.logger.error({ err: error }, `Failed to fetch profile for ${profileId}`);
      return undefined;
    }
  }

  /**
   * Mark work in progress on this TAC: a request being handled or a live
   * WebSocket. Call the returned function when it ends (extra calls are
   * ignored). `TACServer` does this for every request and connection it
   * serves, so the instance cache never evicts a TAC in use. Call it yourself
   * only for work you run outside `TACServer`.
   */
  public trackActivity(): () => void {
    this.openActivities++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.openActivities--;
      if (this.openActivities === 0) {
        this.idleSinceMs = performance.now();
        const waiters = this.idleWaiters;
        this.idleWaiters = [];
        for (const resolve of waiters) resolve();
      }
    };
  }

  /** Whether no activity is open on this TAC (see {@link trackActivity}). */
  public isIdle(): boolean {
    return this.openActivities === 0;
  }

  /**
   * When this TAC was last active, in `performance.now()` milliseconds (a
   * monotonic clock, not epoch time): now while it is busy, otherwise when its
   * last activity ended (or when it was created).
   */
  public get lastActiveAt(): number {
    return this.isIdle() ? this.idleSinceMs : performance.now();
  }

  /**
   * Resolves once no activity is open on this TAC.
   *
   * @internal
   */
  public whenIdle(): Promise<void> {
    if (this.isIdle()) return Promise.resolve();
    return new Promise(resolve => this.idleWaiters.push(resolve));
  }

  /**
   * Shutdown TAC and cleanup resources
   */
  public shutdown(): void {
    for (const channel of this.channelsByType.values()) {
      this.logger.debug({ channel: channel.channelType }, 'Shutting down channel');
      channel.shutdown();
    }

    this.channelsByType.clear();
    shutdownAnalytics().catch(() => {});
    this.logger.info('TAC shutdown complete');
  }
}
