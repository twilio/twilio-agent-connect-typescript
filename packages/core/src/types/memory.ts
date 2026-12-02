import { z } from 'zod';

/**
 * Memory retrieval mode for channels.
 *
 * - "always": Fetch memory with the message as query on every inbound message.
 * - "once": Fetch memory once at conversation start with no query (and no
 *   conversation id, skipping query expansion) and cache it. The cache is
 *   invalidated when the conversation becomes INACTIVE.
 * - "never": Never automatically fetch memory (default).
 */
export const MemoryModeSchema = z.enum(['always', 'never', 'once']);
export type MemoryMode = z.infer<typeof MemoryModeSchema>;

// Field formats below follow the Conversation Memory API spec (twilio_memory_v1).

const TTID_SUFFIX = '[0-7][0-9a-z]{25}';

/** Conversation Memory profile ID (`mem_profile_` followed by 26 characters). */
export const ProfileIdSchema = z.string().regex(new RegExp(`^mem_profile_${TTID_SUFFIX}$`));
/** Conversation Memory observation ID. */
export const ObservationIdSchema = z.string().regex(new RegExp(`^mem_observation_${TTID_SUFFIX}$`));
/** Conversation Memory summary ID. */
export const SummaryIdSchema = z.string().regex(new RegExp(`^mem_summary_${TTID_SUFFIX}$`));
/** Conversation Orchestrator conversation ID. */
export const ConversationIdSchema = z
  .string()
  .regex(new RegExp(`^conv_conversation_${TTID_SUFFIX}$`));
/** Conversation Orchestrator communication ID. */
export const CommunicationIdSchema = z
  .string()
  .regex(new RegExp(`^conv_communication_${TTID_SUFFIX}$`));
/** Conversation Orchestrator participant ID. */
export const ParticipantIdSchema = z
  .string()
  .regex(new RegExp(`^conv_participant_${TTID_SUFFIX}$`));

const SOURCE_PATTERN = /^[a-zA-Z0-9 _./-]+$/;

/** RFC 3339 date-time string with a `Z` or `±HH:MM` offset. */
export const DateTimeSchema = z.iso.datetime({ offset: true });

/** Trait group name → trait name → value. At most 50 groups of 99 traits each. */
export const TraitGroupsSchema = z
  .record(
    z.string(),
    z.record(z.string(), z.unknown()).refine(group => Object.keys(group).length <= 99, {
      message: 'A trait group has at most 99 traits',
    })
  )
  .refine(groups => Object.keys(groups).length <= 50, {
    message: 'At most 50 trait groups',
  });

/**
 * Message direction in a conversation
 */
export const MessageDirectionSchema = z.enum(['inbound', 'outbound']);
export type MessageDirection = z.infer<typeof MessageDirectionSchema>;

/**
 * Channel type for Memory communications
 */
export const MemoryChannelTypeSchema = z.enum([
  'VOICE',
  'SMS',
  'RCS',
  'EMAIL',
  'WHATSAPP',
  'CHAT',
  'API',
  'SYSTEM',
]);
export type MemoryChannelType = z.infer<typeof MemoryChannelTypeSchema>;

/**
 * Participant type in Memory API
 */
export const MemoryParticipantTypeSchema = z.enum([
  'HUMAN_AGENT',
  'CUSTOMER',
  'AI_AGENT',
  'AGENT',
  'UNKNOWN',
]);
export type MemoryParticipantType = z.infer<typeof MemoryParticipantTypeSchema>;

/**
 * Delivery status for Memory communications
 */
export const MemoryDeliveryStatusSchema = z.enum([
  'INITIATED',
  'IN_PROGRESS',
  'DELIVERED',
  'COMPLETED',
  'FAILED',
]);
export type MemoryDeliveryStatus = z.infer<typeof MemoryDeliveryStatusSchema>;

/**
 * Participant in a Memory communication (author or recipient).
 *
 * Memory API has different field requirements than Conversation Orchestrator:
 * - Uses `id` and `name` instead of just `participant_id`
 * - Includes `type` and `profileId` fields
 */
export const MemoryParticipantSchema = z.object({
  id: ParticipantIdSchema,
  name: z.string().max(256),
  address: z.string().max(254),
  channel: MemoryChannelTypeSchema,
  type: MemoryParticipantTypeSchema.optional(),
  profileId: ProfileIdSchema.optional(),
  deliveryStatus: MemoryDeliveryStatusSchema.optional(),
});

export type MemoryParticipant = z.infer<typeof MemoryParticipantSchema>;

/**
 * Content of a Memory communication.
 *
 * Memory API content is simpler than Conversation Orchestrator - no type discriminator field.
 * The `text` field is optional in Memory API models.
 */
export const MemoryCommunicationContentSchema = z.object({
  text: z.string().max(8388608).optional(),
});

export type MemoryCommunicationContent = z.infer<typeof MemoryCommunicationContentSchema>;

/**
 * A communication from Memory API (historical conversation data).
 *
 * Memory API has different field requirements than Conversation Orchestrator:
 * - No `conversationId`, `accountId`, or `content.type` fields
 * - Participants use `id`, `name`, `type`, `profileId`
 */
export const MemoryCommunicationSchema = z.object({
  id: CommunicationIdSchema,
  author: MemoryParticipantSchema,
  content: MemoryCommunicationContentSchema,
  recipients: z.array(MemoryParticipantSchema).max(100),
  channelId: z.string().max(256).optional(),
  createdAt: DateTimeSchema.optional(),
  updatedAt: DateTimeSchema.optional(),
});

export type MemoryCommunication = z.infer<typeof MemoryCommunicationSchema>;

/**
 * Individual session message
 */
export const SessionMessageSchema = z.object({
  direction: MessageDirectionSchema,
  channel: z.string(),
  from_address: z.string().optional(),
  to_address: z.string().optional(),
  content: z.string(),
  timestamp: z.iso.datetime(),
});

export type SessionMessage = z.infer<typeof SessionMessageSchema>;

/**
 * Session information containing conversation history
 */
export const SessionInfoSchema = z.object({
  session_id: z.string(),
  started_at: z.iso.datetime(),
  ended_at: z.iso.datetime().optional(),
  channel: z.string(),
  messages: z.array(SessionMessageSchema),
});

export type SessionInfo = z.infer<typeof SessionInfoSchema>;

/**
 * Individual observation extracted from conversations.
 */
export const ObservationInfoSchema = z.object({
  content: z.string().min(1).max(4096),
  occurredAt: DateTimeSchema,
  source: z.string().min(1).max(100).regex(SOURCE_PATTERN),
  conversationIds: z.array(ConversationIdSchema).max(10).optional(),
  id: ObservationIdSchema,
  createdAt: DateTimeSchema,
  updatedAt: DateTimeSchema,
  /** Relevance score (0-1), present when results are ranked by relevance. */
  score: z.number().min(0).max(1).optional(),
});

export type ObservationInfo = z.infer<typeof ObservationInfoSchema>;

/**
 * Conversation summary information.
 */
export const SummaryInfoSchema = z.object({
  source: z.string().max(100).regex(SOURCE_PATTERN).optional(),
  content: z.string().min(1).max(4096),
  occurredAt: DateTimeSchema,
  conversationId: ConversationIdSchema,
  id: SummaryIdSchema,
  createdAt: DateTimeSchema,
  updatedAt: DateTimeSchema,
  /** Relevance score (0-1), present when results are ranked by relevance. */
  score: z.number().min(0).max(1).optional(),
});

export type SummaryInfo = z.infer<typeof SummaryInfoSchema>;

/**
 * Memory retrieval request parameters.
 *
 * Defaults match the Memory API server defaults. The SDK-level defaults in
 * TwilioMemoryConfigSchema may differ (e.g. communicationsLimit defaults to 10
 * in the SDK config for a better out-of-box experience, vs 0 on the API).
 */
export const MemoryRetrievalRequestSchema = z.object({
  conversationId: ConversationIdSchema.optional(),
  query: z.string().max(1024).optional(),
  beginDate: DateTimeSchema.optional(),
  endDate: DateTimeSchema.optional(),
  observationsLimit: z.number().int().min(0).max(100).optional(),
  summariesLimit: z.number().int().min(0).max(100).optional(),
  communicationsLimit: z.number().int().min(0).max(100).optional(),
  relevanceThreshold: z.number().min(0.0).max(1.0).optional(),
});

export type MemoryRetrievalRequest = z.infer<typeof MemoryRetrievalRequestSchema>;

/**
 * Metadata about a Recall operation.
 */
export const MemoryRetrievalMetaSchema = z.object({
  queryTime: z.number().int().min(0).max(600000),
});

/**
 * Memory retrieval response from the Memory API /Recall endpoint.
 *
 * Contains observations, summaries, and communications from Memory API.
 */
export const MemoryRetrievalResponseSchema = z.object({
  observations: z.array(ObservationInfoSchema).max(100),
  summaries: z.array(SummaryInfoSchema).max(100),
  communications: z.array(MemoryCommunicationSchema).max(100),
  meta: MemoryRetrievalMetaSchema.optional(),
});

export type MemoryRetrievalResponse = z.infer<typeof MemoryRetrievalResponseSchema>;

/**
 * Profile lookup request
 */
export const ProfileLookupRequestSchema = z.object({
  idType: z.string().min(2).max(30),
  value: z.string().max(255),
});

export type ProfileLookupRequest = z.infer<typeof ProfileLookupRequestSchema>;

/**
 * Profile lookup response
 */
export const ProfileLookupResponseSchema = z.object({
  normalizedValue: z.string().max(255).optional(),
  // The spec doesn't mark `profiles` nullable, but the Lookup endpoint returns
  // `profiles: null` when nothing matches; treat it like an omitted field.
  profiles: z
    .array(ProfileIdSchema)
    .max(100)
    .nullish()
    .transform(v => v ?? []),
});

export type ProfileLookupResponse = z.infer<typeof ProfileLookupResponseSchema>;

/**
 * Profile response with traits
 */
export const ProfileResponseSchema = z.object({
  id: ProfileIdSchema.optional(),
  createdAt: DateTimeSchema.optional(),
  traits: TraitGroupsSchema.optional(),
});

export type ProfileResponse = z.infer<typeof ProfileResponseSchema>;

/**
 * Empty memory response for error fallback
 */
export const EMPTY_MEMORY_RESPONSE: MemoryRetrievalResponse = {
  observations: [],
  summaries: [],
  communications: [],
};

/**
 * A single observation in a create request.
 *
 * `occurredAt` is required by the Memory API and formatted as RFC 3339.
 */
export const ObservationCreateRequestSchema = z.object({
  content: z.string().min(1).max(4096),
  occurredAt: DateTimeSchema,
  source: z.string().min(1).max(100).regex(SOURCE_PATTERN),
  conversationIds: z.array(ConversationIdSchema).max(10).optional(),
});

export type ObservationCreateRequest = z.infer<typeof ObservationCreateRequestSchema>;

/**
 * Request body for the Memory API Observations endpoint.
 *
 * The endpoint is a batch create that wraps observations in an array.
 */
export const CreateObservationsRequestSchema = z.object({
  observations: z.array(ObservationCreateRequestSchema).min(1).max(10),
});

export type CreateObservationsRequest = z.infer<typeof CreateObservationsRequestSchema>;

/**
 * Response from creating an observation.
 *
 * The Memory API Observations endpoint is a batch create that returns a
 * confirmation message rather than the persisted observation.
 */
export const CreateObservationResponseSchema = z.object({
  message: z.string().min(1).max(255),
});

export type CreateObservationResponse = z.infer<typeof CreateObservationResponseSchema>;

/**
 * Response from creating conversation summaries
 */
export const CreateConversationSummariesResponseSchema = z.object({
  message: z.string().min(1).max(255),
});

export type CreateConversationSummariesResponse = z.infer<
  typeof CreateConversationSummariesResponseSchema
>;

/**
 * A single summary in a create-conversation-summaries request.
 */
export const SummaryCreateRequestSchema = z.object({
  source: z.string().max(100).regex(SOURCE_PATTERN).optional(),
  content: z.string().min(1).max(4096),
  occurredAt: DateTimeSchema,
  conversationId: ConversationIdSchema,
});

export type SummaryCreateRequest = z.infer<typeof SummaryCreateRequestSchema>;

/**
 * Request body for the Memory API ConversationSummaries endpoint (1-10 summaries).
 */
export const CreateSummariesRequestSchema = z.object({
  summaries: z.array(SummaryCreateRequestSchema).min(1).max(10),
});

export type CreateSummariesRequest = z.infer<typeof CreateSummariesRequestSchema>;

/**
 * Request body for creating a profile.
 */
export const CreateProfileRequestSchema = z.object({
  traits: TraitGroupsSchema.optional(),
});

/**
 * Response from creating a profile (202 Accepted).
 */
export const CreateProfileResponseSchema = z.object({
  id: ProfileIdSchema,
  message: z.string().max(255),
});

export type CreateProfileResponse = z.infer<typeof CreateProfileResponseSchema>;
