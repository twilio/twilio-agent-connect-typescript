import { z } from 'zod';

/**
 * Conversation Intelligence Types
 *
 * The Rule Execution webhook payload Conversation Intelligence sends to an
 * Intelligence Configuration Rule's `WEBHOOK` action, and TAC's configuration for
 * processing it.
 *
 * Each entry of `operatorResults` follows the Intelligence v3 OpenAPI spec's
 * `OperatorResultsResponseV1` (`TextResult`, `JSONResult`, `ClassificationResult`,
 * `ExtractionResult`, discriminated by `outputFormat`), less the `accountId`,
 * `conversationId` and `intelligenceConfiguration` the webhook carries once, at
 * the top level. Where live payloads differ from the spec, the schemas follow the
 * payloads, and say so.
 */

/**
 * The structure of an operator result's `result`, set by the operator that produced it.
 */
export const CintelOutputFormatSchema = z.enum(['TEXT', 'JSON', 'CLASSIFICATION', 'EXTRACTION']);

export type CintelOutputFormat = z.infer<typeof CintelOutputFormatSchema>;

/**
 * The conversation lifecycle event that ran the rule, e.g. `COMMUNICATION`,
 * `CONVERSATION_END`, `CONVERSATION_INACTIVE` or `ON_DEMAND`.
 */
export const CintelTriggerSchema = z.object({
  on: z.string(),
  timestamp: z.string(),
});

export type CintelTrigger = z.infer<typeof CintelTriggerSchema>;

/**
 * The first and last communication the operator analyzed
 */
export const CintelCommunicationRangeSchema = z.object({
  first: z.string(),
  last: z.string(),
});

export type CintelCommunicationRange = z.infer<typeof CintelCommunicationRangeSchema>;

/**
 * A conversation participant at execution time (`CUSTOMER`, `AGENT`, `HUMAN_AGENT`,
 * `AI_AGENT`, `UNKNOWN`).
 *
 * `profileId` is nullable: the spec types it as a string, but Conversation
 * Intelligence sends `null` for a participant with no Memory profile (agents,
 * typically).
 */
export const CintelParticipantSchema = z.object({
  id: z.string(),
  profileId: z.string().nullish(),
  type: z.string().optional(),
});

export type CintelParticipant = z.infer<typeof CintelParticipantSchema>;

/**
 * The Memory profile and store resolved for the execution
 */
export const ResolvedMemoryContextSchema = z.object({
  profileId: z.string(),
  memoryStoreId: z.string(),
});

export type ResolvedMemoryContext = z.infer<typeof ResolvedMemoryContextSchema>;

/**
 * The Knowledge sources resolved for the execution
 */
export const ResolvedKnowledgeContextSchema = z.object({
  sources: z.array(z.object({ baseId: z.string(), sourceId: z.string() })),
});

export type ResolvedKnowledgeContext = z.infer<typeof ResolvedKnowledgeContextSchema>;

/**
 * Context resolved for the execution. `memory` is nullable: the spec does not mark
 * it so, but Conversation Intelligence sends `null` when it resolved no Memory
 * profile, even for a rule with Memory context enabled.
 */
export const ResolvedContextSchema = z.object({
  memory: ResolvedMemoryContextSchema.nullish(),
  knowledge: ResolvedKnowledgeContextSchema.nullish(),
});

export type ResolvedContext = z.infer<typeof ResolvedContextSchema>;

/**
 * How and on what the operator ran
 */
export const ExecutionDetailsSchema = z.object({
  trigger: CintelTriggerSchema,
  communications: CintelCommunicationRangeSchema,
  channels: z.array(z.string()),
  participants: z.array(CintelParticipantSchema),
  resolvedContext: ResolvedContextSchema.optional(),
});

export type ExecutionDetails = z.infer<typeof ExecutionDetailsSchema>;

/**
 * The operator that produced a result. `displayName` is in Rule Execution webhooks,
 * not in the spec.
 */
export const OperatorSchema = z.object({
  id: z.string(),
  version: z.number().int(),
  parameters: z.record(z.string(), z.unknown()),
  displayName: z.string().optional(),
});

export type Operator = z.infer<typeof OperatorSchema>;

/**
 * System metadata about the execution
 */
export const CintelSystemMetadataSchema = z.object({
  resolvedModel: z.string().optional(),
  latencyMs: z.number().int(),
  inputCharacters: z.number().int(),
  outputCharacters: z.number().int(),
  inputTruncated: z.boolean(),
});

export type CintelSystemMetadata = z.infer<typeof CintelSystemMetadataSchema>;

const OperatorResultBaseSchema = z.object({
  id: z.string(),
  operator: OperatorSchema,
  dateCreated: z.string(),
  referenceIds: z.array(z.string()),
  executionDetails: ExecutionDetailsSchema,
  metadata: z.object({ system: CintelSystemMetadataSchema }),
});

/**
 * An operator result with plain-text output: `result` is `{ text }`
 */
export const TextOperatorResultSchema = OperatorResultBaseSchema.extend({
  outputFormat: z.literal('TEXT'),
  result: z.object({ text: z.string() }),
});

/**
 * An operator result with structured output: `result` is an object following the
 * operator's `outputSchema`
 */
export const JsonOperatorResultSchema = OperatorResultBaseSchema.extend({
  outputFormat: z.literal('JSON'),
  result: z.record(z.string(), z.unknown()),
});

/**
 * An operator result with a classifier: `result` is `{ label }`
 */
export const ClassificationOperatorResultSchema = OperatorResultBaseSchema.extend({
  outputFormat: z.literal('CLASSIFICATION'),
  result: z.object({ label: z.string() }),
});

/**
 * An operator result with extracted entities: `result` is `{ entities: [{ text, label }] }`
 */
export const ExtractionOperatorResultSchema = OperatorResultBaseSchema.extend({
  outputFormat: z.literal('EXTRACTION'),
  result: z.object({
    entities: z.array(z.object({ text: z.string(), label: z.string() })),
  }),
});

/**
 * One operator result in a Rule Execution webhook, discriminated by `outputFormat`
 */
export const OperatorResultSchema = z.discriminatedUnion('outputFormat', [
  TextOperatorResultSchema,
  JsonOperatorResultSchema,
  ClassificationOperatorResultSchema,
  ExtractionOperatorResultSchema,
]);

export type OperatorResult = z.infer<typeof OperatorResultSchema>;

/**
 * The Intelligence Configuration rule that produced the results. `displayName` is in
 * Rule Execution webhooks, not in the spec.
 */
export const IntelligenceConfigurationSchema = z.object({
  id: z.string(),
  ruleId: z.string(),
  version: z.number().int(),
  displayName: z.string().optional(),
});

export type IntelligenceConfiguration = z.infer<typeof IntelligenceConfigurationSchema>;

/**
 * Rule Execution webhook payload
 */
export const OperatorResultEventSchema = z.object({
  accountId: z.string(),
  conversationId: z.string(),
  intelligenceConfiguration: IntelligenceConfigurationSchema,
  operatorResults: z.array(OperatorResultSchema),
});

export type OperatorResultEvent = z.infer<typeof OperatorResultEventSchema>;

/**
 * A Rule Execution webhook payload with its `operatorResults` left unvalidated, so
 * each result can be validated on its own: a rule runs up to five operators, and
 * one result that does not match the spec (an unrelated operator's, a refused
 * execution's, a newer output format's) must not reject the others.
 *
 * @internal
 */
export const OperatorResultEventEnvelopeSchema = OperatorResultEventSchema.extend({
  operatorResults: z.array(z.unknown()),
});

/** @internal */
export type OperatorResultEventEnvelope = z.infer<typeof OperatorResultEventEnvelopeSchema>;

/**
 * Result of processing an operator result event
 */
export const OperatorProcessingResultSchema = z.object({
  success: z.boolean(),
  eventType: z.string().optional(),
  skipped: z.boolean().default(false),
  skipReason: z.string().optional(),
  error: z.string().optional(),
  createdCount: z.number().default(0),
});

export type OperatorProcessingResult = z.infer<typeof OperatorProcessingResultSchema>;

/**
 * Conversation Intelligence configuration for TAC
 */
export const ConversationIntelligenceConfigSchema = z.object({
  configurationId: z.string(),
  summaryOperatorSid: z.string().optional(),
});

export type ConversationIntelligenceConfig = z.infer<typeof ConversationIntelligenceConfigSchema>;

/**
 * Summary item for batch creation
 */
export const ConversationSummaryItemSchema = z.object({
  content: z.string(),
  conversationId: z.string(),
  occurredAt: z.string(),
  source: z.string().optional(),
});

export type ConversationSummaryItem = z.infer<typeof ConversationSummaryItemSchema>;
