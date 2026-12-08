import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { TACConfig } from '@twilio/tac-core';
import { OperatorResultProcessor } from '../packages/core/src/lib/operator-result-processor';
import { MemoryClient } from '../packages/core/src/clients/memory';
import {
  OperatorResultEventSchema,
  OperatorProcessingResultSchema,
  ConversationIntelligenceConfigSchema,
} from '../packages/core/src/types/cintel';
import MockAdapter from 'axios-mock-adapter';

const STORE_ID = 'mem_service_01kbjqhhdpft0tbp21jt4ktbxg';
const CONVERSATION_ID = 'conv_conversation_123';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

/**
 * One operator result as a Rule Execution webhook carries it: every field the
 * Intelligence v3 OpenAPI spec requires, plus what live payloads send beyond it
 * (`operator.displayName`, an agent with `profileId: null`, `resolvedContext.memory: null`).
 */
function operatorResult(overrides: Json = {}): Json {
  return {
    id: 'intelligence_operatorresult_123',
    operator: { id: 'LY_SUM_789', displayName: 'Summary', version: 6, parameters: {} },
    outputFormat: 'TEXT',
    result: { text: 'The customer asked to change their flight to Friday.' },
    dateCreated: '2026-12-04T10:05:00.123456789Z',
    referenceIds: ['CA123'],
    executionDetails: {
      trigger: { on: 'CONVERSATION_END', timestamp: '2026-12-04T10:04:59Z' },
      communications: { first: 'conv_communication_1', last: 'conv_communication_9' },
      channels: ['SMS', 'VOICE'],
      participants: [
        { id: 'conv_participant_1', profileId: 'profile_123', type: 'CUSTOMER' },
        { id: 'conv_participant_2', profileId: null, type: 'AGENT' },
      ],
      resolvedContext: { memory: null, knowledge: null },
    },
    metadata: {
      system: {
        resolvedModel: 'gpt-6-luna',
        latencyMs: 1842,
        inputCharacters: 3830,
        outputCharacters: 229,
        inputTruncated: false,
      },
    },
    ...overrides,
  };
}

/** `operatorResult()` with some `executionDetails` fields replaced */
function withExecutionDetails(details: Json, overrides: Json = {}): Json {
  const base = operatorResult(overrides);
  return { ...base, executionDetails: { ...base.executionDetails, ...details } };
}

/** A Rule Execution webhook payload */
function ruleExecutionEvent(results: Json[] = [operatorResult()], overrides: Json = {}): Json {
  return {
    accountId: 'AC123',
    conversationId: CONVERSATION_ID,
    intelligenceConfiguration: {
      id: 'LY_CONFIG_123',
      displayName: 'tac-test',
      version: 3,
      ruleId: 'intelligence_configurationrule_123',
    },
    operatorResults: results,
    ...overrides,
  };
}

describe('Conversation Intelligence Types', () => {
  describe('OperatorResultEventSchema', () => {
    it('accepts a Rule Execution webhook payload', () => {
      const result = OperatorResultEventSchema.safeParse(ruleExecutionEvent());
      expect(result.success).toBe(true);
    });

    it('accepts each spec result format', () => {
      const event = ruleExecutionEvent([
        operatorResult({ outputFormat: 'TEXT', result: { text: 'summary' } }),
        operatorResult({ outputFormat: 'JSON', result: { anyField: ['any', 'value'] } }),
        operatorResult({ outputFormat: 'CLASSIFICATION', result: { label: 'billing' } }),
        operatorResult({
          outputFormat: 'EXTRACTION',
          result: { entities: [{ text: 'Friday', label: 'date' }] },
        }),
      ]);

      expect(OperatorResultEventSchema.safeParse(event).success).toBe(true);
    });

    it('accepts a resolved memory and knowledge context', () => {
      const event = ruleExecutionEvent([
        withExecutionDetails({
          resolvedContext: {
            memory: { profileId: 'profile_123', memoryStoreId: STORE_ID },
            knowledge: { sources: [{ baseId: 'know_base_1', sourceId: 'know_source_1' }] },
          },
        }),
      ]);

      expect(OperatorResultEventSchema.safeParse(event).success).toBe(true);
    });

    it('accepts payloads without the webhook-only displayName fields', () => {
      const event = ruleExecutionEvent(
        [operatorResult({ operator: { id: 'LY_SUM_789', version: 6, parameters: {} } })],
        {
          intelligenceConfiguration: {
            id: 'LY_CONFIG_123',
            version: 3,
            ruleId: 'intelligence_configurationrule_123',
          },
        }
      );

      expect(OperatorResultEventSchema.safeParse(event).success).toBe(true);
    });

    it('rejects an event missing required fields', () => {
      expect(OperatorResultEventSchema.safeParse({ accountId: 'AC123' }).success).toBe(false);
    });

    it.each([
      ['metadata', { metadata: undefined }],
      ['referenceIds', { referenceIds: undefined }],
      ['executionDetails', { executionDetails: undefined }],
      ['operator.version', { operator: { id: 'LY_SUM_789', parameters: {} } }],
    ])('rejects a result missing the spec-required %s', (_field, overrides) => {
      const event = ruleExecutionEvent([operatorResult(overrides)]);
      expect(OperatorResultEventSchema.safeParse(event).success).toBe(false);
    });

    it('rejects a participant without an id', () => {
      const event = ruleExecutionEvent([
        withExecutionDetails({ participants: [{ profileId: 'profile_123', type: 'CUSTOMER' }] }),
      ]);
      expect(OperatorResultEventSchema.safeParse(event).success).toBe(false);
    });

    it('rejects a result that does not match its outputFormat', () => {
      const event = ruleExecutionEvent([
        operatorResult({ outputFormat: 'TEXT', result: { summaries: ['not text'] } }),
      ]);
      expect(OperatorResultEventSchema.safeParse(event).success).toBe(false);
    });

    it('rejects an output format the spec does not define', () => {
      const event = ruleExecutionEvent([operatorResult({ outputFormat: 'GENERATION' })]);
      expect(OperatorResultEventSchema.safeParse(event).success).toBe(false);
    });
  });

  describe('OperatorProcessingResultSchema', () => {
    it('should validate a success result', () => {
      const successResult = {
        success: true,
        eventType: 'observation',
        skipped: false,
        createdCount: 3,
      };

      const result = OperatorProcessingResultSchema.safeParse(successResult);
      expect(result.success).toBe(true);
    });

    it('should validate a skipped result', () => {
      const skippedResult = {
        success: true,
        skipped: true,
        skipReason: 'Operator not configured',
        createdCount: 0,
      };

      const result = OperatorProcessingResultSchema.safeParse(skippedResult);
      expect(result.success).toBe(true);
    });

    it('should validate an error result', () => {
      const errorResult = {
        success: false,
        skipped: false,
        error: 'Failed to create observation',
        createdCount: 0,
      };

      const result = OperatorProcessingResultSchema.safeParse(errorResult);
      expect(result.success).toBe(true);
    });
  });

  describe('ConversationIntelligenceConfigSchema', () => {
    it('should validate full config', () => {
      const config = {
        configurationId: 'LY123',
        summaryOperatorSid: 'LY789',
      };

      const result = ConversationIntelligenceConfigSchema.safeParse(config);
      expect(result.success).toBe(true);
    });

    it('should validate minimal config', () => {
      const config = {
        configurationId: 'LY123',
      };

      const result = ConversationIntelligenceConfigSchema.safeParse(config);
      expect(result.success).toBe(true);
    });
  });
});

describe('OperatorResultProcessor', () => {
  const getTestConfig = () => ({
    accountSid: 'ACtest123',
    authToken: 'test_token_123',
    apiKey: 'test_api_key',
    apiSecret: 'test_api_token',
    phoneNumber: '+15551234567',
    memoryStoreId: STORE_ID,
    conversationConfigurationId: 'conv_configuration_01kbjqhn79f0fvwfsxqzd5nqhd',
  });

  let processor: OperatorResultProcessor;
  let memoryMock: MockAdapter;

  const cintelConfig = {
    configurationId: 'LY_CONFIG_123',
    summaryOperatorSid: 'LY_SUM_789',
  };

  const summaryPosts = () => memoryMock.history.post;
  const postedContents = (index = 0): string[] =>
    (
      JSON.parse(summaryPosts()[index]!.data as string) as { summaries: Array<{ content: string }> }
    ).summaries.map(s => s.content);

  beforeEach(() => {
    const config = new TACConfig(getTestConfig());
    const memoryClient = new MemoryClient(config, STORE_ID);
    processor = new OperatorResultProcessor(memoryClient, cintelConfig);
    memoryMock = new MockAdapter((memoryClient as any).axiosInstance);

    memoryMock.onPost(/\/ConversationSummaries$/).reply(200, { message: 'ok' });
  });

  afterEach(() => {
    memoryMock?.restore();
    vi.restoreAllMocks();
  });

  describe('filtering', () => {
    it('rejects an invalid payload', async () => {
      const result = await processor.processEvent({ invalid: 'payload' });

      expect(result.success).toBe(false);
      expect(result.error).toContain('Invalid payload');
    });

    it('skips events from a different CI configuration', async () => {
      const event = ruleExecutionEvent([operatorResult()], {
        intelligenceConfiguration: { id: 'DIFFERENT_CONFIG', version: 1, ruleId: 'rule_1' },
      });

      const result = await processor.processEvent(event);

      expect(result).toMatchObject({ success: true, skipped: true });
      expect(result.skipReason).toContain('different CI configuration');
    });

    it('skips operators other than the configured summary operator', async () => {
      const event = ruleExecutionEvent([
        operatorResult({ operator: { id: 'LY_OBS_456', version: 1, parameters: {} } }),
      ]);

      const result = await processor.processEvent(event);

      expect(result).toMatchObject({ success: true, skipped: true, createdCount: 0 });
      expect(result.skipReason).toBe('All operator results were skipped');
      expect(summaryPosts().length).toBe(0);
    });

    it('skips an empty TEXT result', async () => {
      const result = await processor.processEvent(
        ruleExecutionEvent([operatorResult({ result: { text: '  ' } })])
      );

      expect(result).toMatchObject({ success: true, skipped: true, createdCount: 0 });
    });

    it('skips a result with no customer profile', async () => {
      const event = ruleExecutionEvent([
        withExecutionDetails({
          participants: [
            { id: 'conv_participant_1', profileId: null, type: 'CUSTOMER' },
            { id: 'conv_participant_2', profileId: 'profile_agent', type: 'HUMAN_AGENT' },
          ],
        }),
      ]);

      const result = await processor.processEvent(event);

      expect(result).toMatchObject({ success: true, skipped: true, createdCount: 0 });
      expect(summaryPosts().length).toBe(0);
    });
  });

  describe('invalid operator results', () => {
    const otherOperator = { id: 'LY_OBS_456', version: 1, parameters: {} };

    it.each([
      [
        'a refused result with no result body',
        operatorResult({
          operator: otherOperator,
          outputFormat: 'JSON',
          result: undefined,
          refusal: 'Refused for safety reasons',
        }),
      ],
      [
        'an output format the spec does not define',
        operatorResult({ operator: otherOperator, outputFormat: 'GENERATION' }),
      ],
      ['a result without an operator', { id: 'intelligence_operatorresult_456' }],
      ['a result that is not an object', 'not a result'],
    ])('still writes the summary alongside %s', async (_case, invalidResult) => {
      const result = await processor.processEvent(
        ruleExecutionEvent([invalidResult as Json, operatorResult()])
      );

      expect(result).toMatchObject({ success: true, eventType: 'summary', createdCount: 1 });
      expect(summaryPosts().length).toBe(1);
    });

    it('skips an event whose only result is invalid and from another operator', async () => {
      const result = await processor.processEvent(
        ruleExecutionEvent([operatorResult({ operator: otherOperator, metadata: undefined })])
      );

      expect(result).toMatchObject({ success: true, skipped: true, createdCount: 0 });
    });

    it('fails an invalid summary operator result, still writing the valid ones', async () => {
      const result = await processor.processEvent(
        ruleExecutionEvent([
          operatorResult({ id: 'result_1', executionDetails: undefined }),
          operatorResult({ id: 'result_2' }),
        ])
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain('Invalid summary operator result');
      expect(result.createdCount).toBe(1);
      expect(summaryPosts().length).toBe(1);
    });
  });

  describe('summary content', () => {
    it('stores a TEXT result as one summary for the customer', async () => {
      const result = await processor.processEvent(ruleExecutionEvent());

      expect(result).toMatchObject({
        success: true,
        skipped: false,
        eventType: 'summary',
        createdCount: 1,
      });
      expect(summaryPosts().length).toBe(1);
      expect(summaryPosts()[0]!.url).toContain('/Profiles/profile_123/');
      const body = JSON.parse(summaryPosts()[0]!.data as string) as Json;
      expect(body.summaries).toEqual([
        {
          content: 'The customer asked to change their flight to Friday.',
          conversationId: CONVERSATION_ID,
          occurredAt: '2026-12-04T10:05:00.123456789Z',
          source: 'conversation-intelligence',
        },
      ]);
    });

    it('writes summaries only to customer profiles', async () => {
      const event = ruleExecutionEvent([
        withExecutionDetails({
          participants: [
            { id: 'conv_participant_1', profileId: 'profile_123', type: 'CUSTOMER' },
            { id: 'conv_participant_2', profileId: 'profile_456', type: 'AGENT' },
            { id: 'conv_participant_3', profileId: 'profile_789', type: 'HUMAN_AGENT' },
          ],
        }),
      ]);

      const result = await processor.processEvent(event);

      expect(result).toMatchObject({ success: true, createdCount: 1 });
      expect(summaryPosts().length).toBe(1);
      expect(summaryPosts()[0]!.url).toContain('/Profiles/profile_123/');
    });

    it('reads JSON summaries given as strings or { summary } objects', async () => {
      const result = await processor.processEvent(
        ruleExecutionEvent([
          operatorResult({
            outputFormat: 'JSON',
            result: { summaries: ['First summary', { summary: 'Second summary' }, ''] },
          }),
        ])
      );

      expect(result).toMatchObject({ success: true, createdCount: 2 });
      expect(postedContents()).toEqual(['First summary', 'Second summary']);
    });

    it('reads a JSON { summary } result', async () => {
      const result = await processor.processEvent(
        ruleExecutionEvent([
          operatorResult({ outputFormat: 'JSON', result: { summary: 'One summary' } }),
        ])
      );

      expect(result).toMatchObject({ success: true, createdCount: 1 });
      expect(postedContents()).toEqual(['One summary']);
    });

    it('stores a JSON result with custom fields whole, as its JSON text', async () => {
      const result = await processor.processEvent(
        ruleExecutionEvent([
          operatorResult({ outputFormat: 'JSON', result: { topic: 'refund', urgent: true } }),
        ])
      );

      expect(result).toMatchObject({ success: true, createdCount: 1 });
      expect(postedContents()).toEqual(['{"topic":"refund","urgent":true}']);
    });

    it('skips an empty JSON result', async () => {
      const result = await processor.processEvent(
        ruleExecutionEvent([operatorResult({ outputFormat: 'JSON', result: {} })])
      );

      expect(result).toMatchObject({ success: true, skipped: true, createdCount: 0 });
    });

    it('reads a CLASSIFICATION label', async () => {
      const result = await processor.processEvent(
        ruleExecutionEvent([
          operatorResult({ outputFormat: 'CLASSIFICATION', result: { label: 'billing' } }),
        ])
      );

      expect(result).toMatchObject({ success: true, createdCount: 1 });
      expect(postedContents()).toEqual(['billing']);
    });

    it('stores EXTRACTION entities as their JSON text', async () => {
      const result = await processor.processEvent(
        ruleExecutionEvent([
          operatorResult({
            outputFormat: 'EXTRACTION',
            result: { entities: [{ text: 'Friday', label: 'date' }] },
          }),
        ])
      );

      expect(result).toMatchObject({ success: true, createdCount: 1 });
      expect(postedContents()).toEqual(['[{"text":"Friday","label":"date"}]']);
    });

    it('reports a Memory API error', async () => {
      memoryMock.reset();
      memoryMock.onPost(/\/ConversationSummaries$/).reply(500, { error: 'Internal Server Error' });

      const result = await processor.processEvent(ruleExecutionEvent());

      expect(result.success).toBe(false);
      expect(result.error).toContain('Failed to create summaries');
    });
  });

  describe('memory store', () => {
    it("writes to the client's store", async () => {
      await processor.processEvent(ruleExecutionEvent());

      expect(summaryPosts().map(r => r.url)).toEqual([
        `/v1/Stores/${STORE_ID}/Profiles/profile_123/ConversationSummaries`,
      ]);
    });

    it("writes to the client's store even when CI resolved memory from another", async () => {
      const event = ruleExecutionEvent([
        withExecutionDetails({
          resolvedContext: {
            memory: { profileId: 'profile_123', memoryStoreId: 'mem_store_other' },
          },
        }),
      ]);

      const result = await processor.processEvent(event);

      expect(result).toMatchObject({ success: true, createdCount: 1 });
      expect(summaryPosts()[0]!.url).toContain(`/v1/Stores/${STORE_ID}/`);
    });

    it('writes every summary result of an event', async () => {
      const result = await processor.processEvent(
        ruleExecutionEvent([
          operatorResult({ id: 'result_1' }),
          operatorResult({ id: 'result_2', result: { text: 'Second summary' } }),
        ])
      );

      expect(result).toMatchObject({ success: true, createdCount: 2 });
      expect(summaryPosts().length).toBe(2);
    });
  });
});

describe('Memory Client Write Methods', () => {
  const getTestConfig = () => ({
    accountSid: 'ACtest123',
    authToken: 'test_token_123',
    apiKey: 'test_api_key',
    apiSecret: 'test_api_token',
    phoneNumber: '+15551234567',
    memoryStoreId: 'mem_service_01kbjqhhdpft0tbp21jt4ktbxg',
    conversationConfigurationId: 'conv_configuration_01kbjqhn79f0fvwfsxqzd5nqhd',
  });

  let memoryClient: MemoryClient;
  let mockAdapter: MockAdapter;

  beforeEach(() => {
    const config = new TACConfig(getTestConfig());
    memoryClient = new MemoryClient(config, 'mem_service_01kbjqhhdpft0tbp21jt4ktbxg');
    mockAdapter = new MockAdapter((memoryClient as any).axiosInstance);
  });

  afterEach(() => {
    mockAdapter?.restore();
    vi.restoreAllMocks();
  });

  describe('createObservation()', () => {
    it('should create observation successfully with a wrapped body', async () => {
      const mockResponse = { message: 'Observations created' };
      mockAdapter
        .onPost(
          '/v1/Stores/mem_service_01kbjqhhdpft0tbp21jt4ktbxg/Profiles/profile_123/Observations'
        )
        .reply(200, mockResponse);

      const result = await memoryClient.createObservation(
        'profile_123',
        'Test observation',
        'conversation-intelligence',
        ['conv_123'],
        '2024-01-15T10:00:00Z'
      );

      expect(result).toEqual(mockResponse);
      expect(mockAdapter.history.post.length).toBe(1);
      expect(mockAdapter.history.post[0].url).toBe(
        '/v1/Stores/mem_service_01kbjqhhdpft0tbp21jt4ktbxg/Profiles/profile_123/Observations'
      );
      const body = JSON.parse(mockAdapter.history.post[0].data);
      expect(body).toEqual({
        observations: [
          {
            content: 'Test observation',
            source: 'conversation-intelligence',
            occurredAt: '2024-01-15T10:00:00Z',
            conversationIds: ['conv_123'],
          },
        ],
      });
    });

    it('should handle API errors', async () => {
      mockAdapter
        .onPost(
          '/v1/Stores/mem_service_01kbjqhhdpft0tbp21jt4ktbxg/Profiles/profile_123/Observations'
        )
        .reply(500, { error: 'Internal Server Error' });

      await expect(
        memoryClient.createObservation('profile_123', 'Test observation')
      ).rejects.toThrow('Failed to create observation');
    });
  });

  describe('createConversationSummaries()', () => {
    it('should create summaries successfully', async () => {
      const mockResponse = { message: 'Summaries created successfully' };
      mockAdapter
        .onPost(
          '/v1/Stores/mem_service_01kbjqhhdpft0tbp21jt4ktbxg/Profiles/profile_123/ConversationSummaries'
        )
        .reply(200, mockResponse);

      const result = await memoryClient.createConversationSummaries('profile_123', [
        {
          content: 'Customer requested a refund',
          conversationId: 'conv_123',
          occurredAt: '2024-01-15T10:00:00Z',
          source: 'conversation-intelligence',
        },
      ]);

      expect(result).toEqual(mockResponse);
      expect(mockAdapter.history.post.length).toBe(1);
      expect(mockAdapter.history.post[0].url).toBe(
        '/v1/Stores/mem_service_01kbjqhhdpft0tbp21jt4ktbxg/Profiles/profile_123/ConversationSummaries'
      );
    });

    it('should handle API errors', async () => {
      mockAdapter
        .onPost(
          '/v1/Stores/mem_service_01kbjqhhdpft0tbp21jt4ktbxg/Profiles/profile_123/ConversationSummaries'
        )
        .reply(500, { error: 'Internal Server Error' });

      await expect(
        memoryClient.createConversationSummaries('profile_123', [
          {
            content: 'Test summary',
            conversationId: 'conv_123',
            occurredAt: '2024-01-15T10:00:00Z',
          },
        ])
      ).rejects.toThrow('Failed to create conversation summaries');
    });
  });
});
