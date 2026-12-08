import {
  OperatorResultEventEnvelope,
  OperatorResultEventEnvelopeSchema,
  OperatorResult,
  OperatorResultSchema,
  OperatorProcessingResult,
  ConversationIntelligenceConfig,
} from '../types/index';
import { MemoryClient } from '../clients/memory';
import { errorLogFields } from '../util/error-log-fields';
import { Logger, createLogger, withScrubbing } from './logger';

/**
 * Extract the Memory profile IDs a summary should be written to: those of
 * CUSTOMER participants only. Agents (AGENT, HUMAN_AGENT, AI_AGENT) never get
 * customer conversation summaries, matching the Python SDK.
 *
 * @param operatorResult - The operator result to extract profile IDs from
 * @returns De-duplicated profile IDs of the customer participants
 */
function extractProfileIds(operatorResult: OperatorResult): string[] {
  const profileIds = new Set<string>();

  for (const participant of operatorResult.executionDetails.participants) {
    if (participant.type === 'CUSTOMER' && participant.profileId) {
      profileIds.add(participant.profileId);
    }
  }

  return [...profileIds];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

/**
 * Read summaries from a JSON operator result, whose fields are whatever the
 * operator's `outputSchema` defines. `{ "summaries": ["...", { "summary": "..." }] }`
 * gives one summary per entry and `{ "summary": "..." }` one summary; any other
 * non-empty object is stored whole, as its JSON text, for the application to read
 * back by its own fields.
 */
function summariesFromJson(result: Record<string, unknown>): string[] {
  if (Array.isArray(result.summaries)) {
    return result.summaries
      .map(item => nonEmptyString(isRecord(item) ? item.summary : item))
      .filter((s): s is string => s !== undefined);
  }

  const single = nonEmptyString(result.summary);
  if (single) {
    return [single];
  }

  return Object.keys(result).length > 0 ? [JSON.stringify(result)] : [];
}

/**
 * Extract summary texts from an operator result, according to its `outputFormat`:
 *
 * - `TEXT`: `{ text }`, stored as one summary
 * - `JSON`: see `summariesFromJson`
 * - `CLASSIFICATION`: `{ label }`, stored as one summary
 * - `EXTRACTION`: `{ entities: [{ text, label }] }`, stored as its JSON text
 *
 * @param operatorResult - The operator result to read
 * @returns The summaries to store; empty when the result has no content
 */
function extractSummaries(operatorResult: OperatorResult): string[] {
  let content: string | undefined;

  switch (operatorResult.outputFormat) {
    case 'TEXT':
      content = nonEmptyString(operatorResult.result.text);
      break;
    case 'JSON':
      return summariesFromJson(operatorResult.result);
    case 'CLASSIFICATION':
      content = nonEmptyString(operatorResult.result.label);
      break;
    case 'EXTRACTION':
      content =
        operatorResult.result.entities.length > 0
          ? JSON.stringify(operatorResult.result.entities)
          : undefined;
      break;
  }

  return content ? [content] : [];
}

/**
 * Processor for Conversation Intelligence operator result webhooks
 *
 * Processes operator results from CI and creates conversation summaries in the
 * Memory service based on the operator configuration. Configuring the
 * Intelligence Configuration and summary operator is taken as the intent to
 * store their summaries in `memoryClient`'s store, so results are written there
 * without checking which store the conversation uses.
 */
export class OperatorResultProcessor {
  private readonly memoryClient: MemoryClient;
  private readonly config: ConversationIntelligenceConfig;
  private readonly logger: Logger;

  /**
   * @param memoryClient - Writes the summaries, to its own store
   * @param config - The Intelligence Configuration and summary operator to process
   * @param logger - Optional logger (scrubbed)
   */
  constructor(memoryClient: MemoryClient, config: ConversationIntelligenceConfig, logger?: Logger) {
    this.memoryClient = memoryClient;
    this.config = config;
    this.logger = logger ? withScrubbing(logger) : createLogger({ name: 'cintel-processor' });
  }

  /**
   * Process an operator result event webhook payload
   *
   * @param payload - The raw webhook payload
   * @returns Processing result indicating success/failure and details
   */
  public async processEvent(payload: unknown): Promise<OperatorProcessingResult> {
    // Validate the envelope; each operator result is validated on its own, below
    const parseResult = OperatorResultEventEnvelopeSchema.safeParse(payload);

    if (!parseResult.success) {
      this.logger.warn(
        { validation_errors: parseResult.error.issues },
        'Invalid operator result event payload'
      );
      return {
        success: false,
        skipped: false,
        error: `Invalid payload: ${parseResult.error.message}`,
        createdCount: 0,
      };
    }

    const event = parseResult.data;

    // Check if this event is from the configured CI configuration
    if (event.intelligenceConfiguration.id !== this.config.configurationId) {
      this.logger.debug(
        {
          received_config_id: event.intelligenceConfiguration.id,
          expected_config_id: this.config.configurationId,
        },
        'Skipping event from different CI configuration'
      );
      return {
        success: true,
        skipped: true,
        skipReason: `Event from different CI configuration: ${event.intelligenceConfiguration.id}`,
        createdCount: 0,
      };
    }

    // Process each operator result
    const results: OperatorProcessingResult[] = [];

    for (const rawResult of event.operatorResults) {
      results.push(await this.processRawOperatorResult(event, rawResult));
    }

    // Aggregate results
    const successCount = results.filter(r => r.success && !r.skipped).length;
    const skippedCount = results.filter(r => r.skipped).length;
    const errorCount = results.filter(r => !r.success).length;
    const totalCreated = results.reduce((sum, r) => sum + r.createdCount, 0);

    // Determine overall event type
    const eventTypes = results
      .filter(r => r.success && !r.skipped && r.eventType)
      .map(r => r.eventType);
    const uniqueEventTypes = [...new Set(eventTypes)];
    const eventType =
      uniqueEventTypes.length === 1
        ? uniqueEventTypes[0]
        : uniqueEventTypes.length > 1
          ? 'mixed'
          : undefined;

    if (errorCount > 0) {
      const errors = results.filter(r => !r.success).map(r => r.error);
      return {
        success: false,
        eventType,
        skipped: false,
        error: `${errorCount} operator(s) failed: ${errors.join('; ')}`,
        createdCount: totalCreated,
      };
    }

    if (skippedCount === results.length) {
      return {
        success: true,
        skipped: true,
        skipReason: 'All operator results were skipped',
        createdCount: 0,
      };
    }

    this.logger.info(
      {
        conversation_id: event.conversationId,
        success_count: successCount,
        skipped_count: skippedCount,
        created_count: totalCreated,
        event_type: eventType,
      },
      'Processed operator result event'
    );

    return {
      success: true,
      eventType,
      skipped: false,
      createdCount: totalCreated,
    };
  }

  /**
   * Validate one operator result, then process it. A result that does not match the
   * spec fails only when it comes from the summary operator; any other operator's is
   * skipped, as a valid one would be.
   */
  private async processRawOperatorResult(
    event: OperatorResultEventEnvelope,
    rawResult: unknown
  ): Promise<OperatorProcessingResult> {
    const parsed = OperatorResultSchema.safeParse(rawResult);
    if (parsed.success) {
      return this.processOperatorResult(event, parsed.data);
    }

    const operatorSid =
      isRecord(rawResult) &&
      isRecord(rawResult.operator) &&
      typeof rawResult.operator.id === 'string'
        ? rawResult.operator.id
        : undefined;

    if (operatorSid === undefined || operatorSid !== this.config.summaryOperatorSid) {
      this.logger.warn(
        {
          operator_sid: operatorSid,
          conversation_id: event.conversationId,
          validation_errors: parsed.error.issues,
        },
        'Skipping invalid operator result'
      );
      return {
        success: true,
        skipped: true,
        skipReason: `Invalid operator result from operator ${operatorSid ?? '(unknown)'}`,
        createdCount: 0,
      };
    }

    this.logger.warn(
      {
        operator_sid: operatorSid,
        conversation_id: event.conversationId,
        validation_errors: parsed.error.issues,
      },
      'Invalid summary operator result'
    );
    return {
      success: false,
      eventType: 'summary',
      skipped: false,
      error: `Invalid summary operator result: ${parsed.error.message}`,
      createdCount: 0,
    };
  }

  /**
   * Process an individual operator result
   */
  private async processOperatorResult(
    event: OperatorResultEventEnvelope,
    operatorResult: OperatorResult
  ): Promise<OperatorProcessingResult> {
    const operatorSid = operatorResult.operator.id;

    // Check if this is a configured operator
    const isSummaryOperator = this.config.summaryOperatorSid === operatorSid;

    if (!isSummaryOperator) {
      this.logger.debug(
        {
          operator_sid: operatorSid,
          summary_operator_sid: this.config.summaryOperatorSid,
        },
        'Skipping unconfigured operator'
      );
      return {
        success: true,
        skipped: true,
        skipReason: `Operator ${operatorSid} is not configured for processing`,
        createdCount: 0,
      };
    }

    const summaries = extractSummaries(operatorResult);

    if (summaries.length === 0) {
      this.logger.debug(
        { operator_sid: operatorSid, output_format: operatorResult.outputFormat },
        'Skipping operator result with empty content'
      );
      return {
        success: true,
        eventType: 'summary',
        skipped: true,
        skipReason: 'Operator result has empty content',
        createdCount: 0,
      };
    }

    // Extract customer profile IDs from execution details
    const profileIds = extractProfileIds(operatorResult);

    if (profileIds.length === 0) {
      this.logger.warn(
        { operator_sid: operatorSid, conversation_id: event.conversationId },
        'No customer profile IDs found in operator result'
      );
      return {
        success: true,
        skipped: true,
        skipReason: 'No customer profile IDs found in operator result execution details',
        createdCount: 0,
      };
    }

    return this.processSummaryEvent(event, operatorResult, summaries, profileIds);
  }

  /**
   * Write a summary operator result's summaries to each customer profile
   */
  private async processSummaryEvent(
    event: OperatorResultEventEnvelope,
    operatorResult: OperatorResult,
    summaries: string[],
    profileIds: string[]
  ): Promise<OperatorProcessingResult> {
    let createdCount = 0;

    // Create summaries for each profile
    for (const profileId of profileIds) {
      try {
        const summaryItems = summaries.map(summaryContent => ({
          content: summaryContent,
          conversationId: event.conversationId,
          occurredAt: operatorResult.dateCreated,
          source: 'conversation-intelligence',
        }));

        await this.memoryClient.createConversationSummaries(profileId, summaryItems);
        createdCount += summaries.length;

        this.logger.debug(
          {
            profile_id: profileId,
            conversation_id: event.conversationId,
            summary_count: summaries.length,
          },
          'Created conversation summaries'
        );
      } catch (error) {
        this.logger.error(
          {
            ...errorLogFields(error),
            profile_id: profileId,
            conversation_id: event.conversationId,
          },
          'Failed to create conversation summaries'
        );
        return {
          success: false,
          eventType: 'summary',
          skipped: false,
          error: `Failed to create summaries: ${error instanceof Error ? error.message : String(error)}`,
          createdCount,
        };
      }
    }

    return {
      success: true,
      eventType: 'summary',
      skipped: false,
      createdCount,
    };
  }
}
