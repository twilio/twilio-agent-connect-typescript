import {
  OperatorResultEvent,
  OperatorResultEventSchema,
  OperatorResult,
  OperatorProcessingResult,
  ConversationIntelligenceConfig,
} from '../types/index';
import { MemoryClient } from '../clients/memory';
import { Logger, createLogger, withScrubbing } from './logger';

/**
 * Extract the Memory profile IDs a summary is written to: CUSTOMER participants'
 * only, so agents never get customer conversation summaries.
 *
 * @param operatorResult - The operator result to extract profile IDs from
 * @returns Profile IDs of the customer participants
 */
function extractProfileIds(operatorResult: OperatorResult): string[] {
  const profileIds: string[] = [];

  if (operatorResult.executionDetails?.participants) {
    for (const participant of operatorResult.executionDetails.participants) {
      if (participant.type === 'CUSTOMER' && participant.profileId) {
        profileIds.push(participant.profileId);
      }
    }
  }

  return profileIds;
}

/** The `outputFormat` values of the Intelligence v3 API, matched exactly. */
const OUTPUT_FORMATS: ReadonlySet<string> = new Set([
  'TEXT',
  'JSON',
  'CLASSIFICATION',
  'EXTRACTION',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

/**
 * Read summaries from a JSON result, whose fields are the operator's `outputSchema`:
 * `{ "summaries": [...] }` (strings or `{ "summary": "..." }` objects) gives one
 * summary per entry and `{ "summary": "..." }` one summary; blank entries and a
 * blank `summary` give none. Any other non-empty object is stored whole, as its
 * JSON text.
 */
function summariesFromJson(result: Record<string, unknown>): string[] {
  if (Array.isArray(result.summaries)) {
    return result.summaries
      .map(item => nonEmptyString(isRecord(item) ? item.summary : item))
      .filter((s): s is string => s !== undefined);
  }

  if (typeof result.summary === 'string') {
    const single = nonEmptyString(result.summary);
    return single ? [single] : [];
  }

  return Object.keys(result).length > 0 ? [JSON.stringify(result)] : [];
}

/**
 * Extract the summaries to store from an operator result. `result` takes the
 * shape its `outputFormat` gives it in the Intelligence v3 API:
 *
 * - `TEXT`: `{ text }`, stored as one summary
 * - `JSON`: an object following the operator's `outputSchema` (see `summariesFromJson`)
 * - `CLASSIFICATION`: `{ label }`, stored as one summary
 * - `EXTRACTION`: `{ entities: [{ text, label }] }`, stored as the entities' JSON text
 *
 * @param operatorResult - The operator result to read
 * @returns The summaries to store; empty when the result has no content
 */
function extractSummaries(operatorResult: OperatorResult): string[] {
  const { result } = operatorResult;
  if (!isRecord(result)) {
    return [];
  }

  let content: string | undefined;
  switch (operatorResult.outputFormat) {
    case 'TEXT':
      content = nonEmptyString(result.text);
      break;
    case 'JSON':
      return summariesFromJson(result);
    case 'CLASSIFICATION':
      content = nonEmptyString(result.label);
      break;
    case 'EXTRACTION':
      content =
        Array.isArray(result.entities) && result.entities.length > 0
          ? JSON.stringify(result.entities)
          : undefined;
      break;
  }

  return content ? [content] : [];
}

/**
 * Processor for Conversation Intelligence operator result webhooks
 *
 * Processes operator results from CI and creates conversation summaries in the
 * Memory service based on the operator configuration.
 */
export class OperatorResultProcessor {
  private readonly memoryClient: MemoryClient;
  private readonly config: ConversationIntelligenceConfig;
  private readonly logger: Logger;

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
    // Validate the payload
    const parseResult = OperatorResultEventSchema.safeParse(payload);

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

    // Process each operator result. Rule Execution webhooks carry no memory store ID,
    // so summaries are written to the Memory client's own store.
    const results: OperatorProcessingResult[] = [];

    for (const operatorResult of event.operatorResults) {
      const result = await this.processOperatorResult(event, operatorResult);
      results.push(result);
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
   * Process an individual operator result
   */
  private async processOperatorResult(
    event: OperatorResultEvent,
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

    if (!OUTPUT_FORMATS.has(operatorResult.outputFormat)) {
      this.logger.warn(
        { operator_sid: operatorSid, output_format: operatorResult.outputFormat },
        'Skipping operator result with an unsupported output format'
      );
      return {
        success: true,
        eventType: 'summary',
        skipped: true,
        skipReason: `Unsupported output format: ${operatorResult.outputFormat}`,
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

    // Extract profile IDs from execution details
    const profileIds = extractProfileIds(operatorResult);

    if (profileIds.length === 0) {
      this.logger.warn(
        { operator_sid: operatorSid, conversation_id: event.conversationId },
        'No profile IDs found in operator result'
      );
      return {
        success: true,
        skipped: true,
        skipReason: 'No profile IDs found in operator result execution details',
        createdCount: 0,
      };
    }

    return this.processSummaryEvent(event, operatorResult, summaries, profileIds);
  }

  /**
   * Process a summary operator result
   */
  private async processSummaryEvent(
    event: OperatorResultEvent,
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
            err: error,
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
