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

/**
 * Create a mock Response object with proper clone() support
 */
function createMockResponse(
  data: unknown,
  options: { ok: boolean; status?: number; statusText?: string }
) {
  const body = JSON.stringify(data);
  return {
    ok: options.ok,
    status: options.status ?? (options.ok ? 200 : 500),
    statusText: options.statusText ?? (options.ok ? 'OK' : 'Error'),
    json: async () => data,
    text: async () => body,
    clone: function () {
      return this;
    },
  };
}

describe('Conversation Intelligence Types', () => {
  describe('OperatorResultEventSchema', () => {
    it('should validate a valid operator result event', () => {
      const validEvent = {
        accountId: 'AC123',
        conversationId: 'conv_123',
        memoryStoreId: 'mem_service_01kbjqhhdpft0tbp21jt4ktbxg',
        intelligenceConfiguration: {
          id: 'LY123',
          friendlyName: 'Test Config',
        },
        operatorResults: [
          {
            id: 'result_123',
            operator: {
              id: 'LY456',
              name: 'Observation Operator',
            },
            outputFormat: 'JSON',
            result: { observations: ['User prefers email communication'] },
            dateCreated: '2024-01-15T10:00:00Z',
            referenceIds: ['ref_1'],
            executionDetails: {
              participants: [
                {
                  type: 'CUSTOMER',
                  profileId: 'profile_123',
                },
              ],
            },
          },
        ],
      };

      const result = OperatorResultEventSchema.safeParse(validEvent);
      expect(result.success).toBe(true);
    });

    it('should reject invalid operator result event', () => {
      const invalidEvent = {
        accountId: 'AC123',
        // Missing required fields
      };

      const result = OperatorResultEventSchema.safeParse(invalidEvent);
      expect(result.success).toBe(false);
    });

    it('should handle optional fields', () => {
      const minimalEvent = {
        accountId: 'AC123',
        conversationId: 'conv_123',
        intelligenceConfiguration: {
          id: 'LY123',
        },
        operatorResults: [
          {
            id: 'result_123',
            operator: {
              id: 'LY456',
            },
            outputFormat: 'JSON',
            result: null,
            dateCreated: '2024-01-15T10:00:00Z',
          },
        ],
      };

      const result = OperatorResultEventSchema.safeParse(minimalEvent);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.operatorResults[0].referenceIds).toEqual([]);
      }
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
    memoryStoreId: 'mem_service_01kbjqhhdpft0tbp21jt4ktbxg',
    conversationConfigurationId: 'conv_configuration_01kbjqhn79f0fvwfsxqzd5nqhd',
  });

  let memoryClient: MemoryClient;
  let processor: OperatorResultProcessor;
  let mockAdapter: MockAdapter;

  const cintelConfig = {
    configurationId: 'LY_CONFIG_123',
    summaryOperatorSid: 'LY_SUM_789',
  };

  beforeEach(() => {
    const config = new TACConfig(getTestConfig());
    memoryClient = new MemoryClient(config, 'mem_service_01kbjqhhdpft0tbp21jt4ktbxg');
    processor = new OperatorResultProcessor(memoryClient, cintelConfig);
    mockAdapter = new MockAdapter((memoryClient as any).axiosInstance);
  });

  afterEach(() => {
    mockAdapter?.restore();
    vi.restoreAllMocks();
  });

  describe('processEvent()', () => {
    it('should reject invalid payload', async () => {
      const result = await processor.processEvent({ invalid: 'payload' });

      expect(result.success).toBe(false);
      expect(result.error).toContain('Invalid payload');
    });

    it('should skip events from different CI configuration', async () => {
      const event = {
        accountId: 'AC123',
        conversationId: 'conv_123',
        memoryStoreId: 'mem_service_01kbjqhhdpft0tbp21jt4ktbxg',
        intelligenceConfiguration: {
          id: 'DIFFERENT_CONFIG',
        },
        operatorResults: [],
      };

      const result = await processor.processEvent(event);

      expect(result.success).toBe(true);
      expect(result.skipped).toBe(true);
      expect(result.skipReason).toContain('different CI configuration');
    });

    it('should skip unconfigured operators', async () => {
      const event = {
        accountId: 'AC123',
        conversationId: 'conv_123',
        memoryStoreId: 'mem_service_01kbjqhhdpft0tbp21jt4ktbxg',
        intelligenceConfiguration: {
          id: 'LY_CONFIG_123',
        },
        operatorResults: [
          {
            id: 'result_123',
            operator: {
              id: 'UNCONFIGURED_OPERATOR',
            },
            outputFormat: 'JSON',
            result: { observations: ['test'] },
            dateCreated: '2024-01-15T10:00:00Z',
            executionDetails: {
              participants: [{ type: 'CUSTOMER', profileId: 'profile_123' }],
            },
          },
        ],
      };

      const result = await processor.processEvent(event);

      expect(result.success).toBe(true);
      expect(result.skipped).toBe(true);
      expect(result.skipReason).toBe('All operator results were skipped');
    });

    it('should skip operator results with empty content', async () => {
      const event = {
        accountId: 'AC123',
        conversationId: 'conv_123',
        memoryStoreId: 'mem_service_01kbjqhhdpft0tbp21jt4ktbxg',
        intelligenceConfiguration: {
          id: 'LY_CONFIG_123',
        },
        operatorResults: [
          {
            id: 'result_123',
            operator: {
              id: 'LY_SUM_789',
            },
            outputFormat: 'JSON',
            result: null,
            dateCreated: '2024-01-15T10:00:00Z',
            executionDetails: {
              participants: [{ type: 'CUSTOMER', profileId: 'profile_123' }],
            },
          },
        ],
      };

      const result = await processor.processEvent(event);

      expect(result.success).toBe(true);
      expect(result.skipped).toBe(true);
    });

    it('should skip operator results with no profile IDs', async () => {
      const event = {
        accountId: 'AC123',
        conversationId: 'conv_123',
        memoryStoreId: 'mem_service_01kbjqhhdpft0tbp21jt4ktbxg',
        intelligenceConfiguration: {
          id: 'LY_CONFIG_123',
        },
        operatorResults: [
          {
            id: 'result_123',
            operator: {
              id: 'LY_SUM_789',
            },
            outputFormat: 'JSON',
            result: { summaries: ['test summary'] },
            dateCreated: '2024-01-15T10:00:00Z',
            executionDetails: {
              participants: [{ type: 'CUSTOMER' }], // No profileId
            },
          },
        ],
      };

      const result = await processor.processEvent(event);

      expect(result.success).toBe(true);
      expect(result.skipped).toBe(true);
    });

    it('should skip observation operator results (auto-creation removed)', async () => {
      mockAdapter.onPost(/\/Observations$/).reply(200, {
        message: 'Observations created',
      });

      const event = {
        accountId: 'AC123',
        conversationId: 'conv_123',
        memoryStoreId: 'mem_service_01kbjqhhdpft0tbp21jt4ktbxg',
        intelligenceConfiguration: {
          id: 'LY_CONFIG_123',
        },
        operatorResults: [
          {
            id: 'result_123',
            operator: {
              id: 'LY_OBS_456',
            },
            outputFormat: 'JSON',
            result: { observations: ['User prefers email', 'User is a premium customer'] },
            dateCreated: '2024-01-15T10:00:00Z',
            executionDetails: {
              participants: [{ type: 'CUSTOMER', profileId: 'profile_123' }],
            },
          },
        ],
      };

      const result = await processor.processEvent(event);

      expect(result.success).toBe(true);
      expect(result.skipped).toBe(true);
      expect(result.createdCount).toBe(0);
      expect(mockAdapter.history.post.length).toBe(0);
    });

    it('should process summary operator results successfully', async () => {
      mockAdapter.onPost(/\/ConversationSummaries$/).reply(200, {
        message: 'Summaries created successfully',
      });

      const event = {
        accountId: 'AC123',
        conversationId: 'conv_123',
        memoryStoreId: 'mem_service_01kbjqhhdpft0tbp21jt4ktbxg',
        intelligenceConfiguration: {
          id: 'LY_CONFIG_123',
        },
        operatorResults: [
          {
            id: 'result_123',
            operator: {
              id: 'LY_SUM_789',
            },
            outputFormat: 'JSON',
            result: { summaries: ['Customer requested a refund for order #12345'] },
            dateCreated: '2024-01-15T10:00:00Z',
            executionDetails: {
              participants: [{ type: 'CUSTOMER', profileId: 'profile_123' }],
            },
          },
        ],
      };

      const result = await processor.processEvent(event);

      expect(result.success).toBe(true);
      expect(result.skipped).toBe(false);
      expect(result.eventType).toBe('summary');
      expect(result.createdCount).toBe(1);
    });

    it('should handle API errors gracefully', async () => {
      mockAdapter.onPost(/\/ConversationSummaries$/).reply(500, {
        error: 'Internal Server Error',
      });

      const event = {
        accountId: 'AC123',
        conversationId: 'conv_123',
        memoryStoreId: 'mem_service_01kbjqhhdpft0tbp21jt4ktbxg',
        intelligenceConfiguration: {
          id: 'LY_CONFIG_123',
        },
        operatorResults: [
          {
            id: 'result_123',
            operator: {
              id: 'LY_SUM_789',
            },
            outputFormat: 'JSON',
            result: { summaries: ['test summary'] },
            dateCreated: '2024-01-15T10:00:00Z',
            executionDetails: {
              participants: [{ type: 'CUSTOMER', profileId: 'profile_123' }],
            },
          },
        ],
      };

      const result = await processor.processEvent(event);

      expect(result.success).toBe(false);
      expect(result.error).toContain('Failed to create summaries');
    });

    it('should write summaries only to customer profiles', async () => {
      mockAdapter.onPost(/\/ConversationSummaries$/).reply(200, {
        message: 'Summaries created',
      });

      const event = {
        accountId: 'AC123',
        conversationId: 'conv_123',
        intelligenceConfiguration: {
          id: 'LY_CONFIG_123',
        },
        operatorResults: [
          {
            id: 'result_123',
            operator: {
              id: 'LY_SUM_789',
            },
            outputFormat: 'JSON',
            result: { summaries: ['Customer requested a refund'] },
            dateCreated: '2024-01-15T10:00:00Z',
            executionDetails: {
              participants: [
                { type: 'CUSTOMER', profileId: 'profile_123' },
                { type: 'CUSTOMER', profileId: 'profile_789' },
                { type: 'AGENT', profileId: 'profile_456' },
                { type: 'HUMAN_AGENT', profileId: 'profile_000' },
              ],
            },
          },
        ],
      };

      const result = await processor.processEvent(event);

      expect(result.success).toBe(true);
      expect(result.createdCount).toBe(2); // 1 summary x 2 customer profiles
      expect(mockAdapter.history.post.map(r => r.url)).toEqual([
        '/v1/Stores/mem_service_01kbjqhhdpft0tbp21jt4ktbxg/Profiles/profile_123/ConversationSummaries',
        '/v1/Stores/mem_service_01kbjqhhdpft0tbp21jt4ktbxg/Profiles/profile_789/ConversationSummaries',
      ]);
    });

    it('should process an event without a memory store ID', async () => {
      mockAdapter.onPost(/\/ConversationSummaries$/).reply(200, {
        message: 'Summaries created',
      });

      const event = {
        accountId: 'AC123',
        conversationId: 'conv_123',
        // Rule Execution webhooks carry no memoryStoreId
        intelligenceConfiguration: {
          id: 'LY_CONFIG_123',
        },
        operatorResults: [
          {
            id: 'result_123',
            operator: {
              id: 'LY_SUM_789',
            },
            outputFormat: 'JSON',
            result: { summaries: ['test summary'] },
            dateCreated: '2024-01-15T10:00:00Z',
            executionDetails: {
              participants: [{ type: 'CUSTOMER', profileId: 'profile_123' }],
            },
          },
        ],
      };

      const result = await processor.processEvent(event);

      expect(result.success).toBe(true);
      expect(result.createdCount).toBe(1);
    });

    it('should process a Rule Execution webhook payload', async () => {
      mockAdapter.onPost(/\/ConversationSummaries$/).reply(200, {
        message: 'Summaries created',
      });

      // As Conversation Intelligence sends it: the Summary operator's TEXT result, and
      // an agent participant with a null profileId
      const event = {
        accountId: 'AC123',
        conversationId: 'conv_conversation_123',
        intelligenceConfiguration: {
          id: 'LY_CONFIG_123',
          displayName: 'tac-test',
          version: 3,
          ruleId: 'intelligence_configurationrule_123',
        },
        operatorResults: [
          {
            id: 'intelligence_operatorresult_123',
            operator: { id: 'LY_SUM_789', displayName: 'Summary', version: 6, parameters: {} },
            outputFormat: 'TEXT',
            result: { text: 'The customer asked to move their rental to Friday.' },
            dateCreated: '2026-12-08T16:30:49.050540643Z',
            referenceIds: ['CA123'],
            executionDetails: {
              trigger: { on: 'CONVERSATION_END', timestamp: '2026-12-08T16:30:36.374730850Z' },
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
                latencyMs: 12612,
                resolvedModel: 'gpt-6-luna',
                inputCharacters: 1343,
                outputCharacters: 224,
                inputTruncated: false,
              },
            },
          },
        ],
      };

      const result = await processor.processEvent(event);

      expect(result).toMatchObject({ success: true, skipped: false, createdCount: 1 });
      expect(mockAdapter.history.post[0]!.url).toContain('/Profiles/profile_123/');
      expect(JSON.parse(mockAdapter.history.post[0]!.data as string)).toEqual({
        summaries: [
          {
            content: 'The customer asked to move their rental to Friday.',
            conversationId: 'conv_conversation_123',
            occurredAt: '2026-12-08T16:30:49.050540643Z',
            source: 'conversation-intelligence',
          },
        ],
      });
    });
  });

  describe('summary content by outputFormat', () => {
    const summaryEvent = (outputFormat: string, result: unknown) => ({
      accountId: 'AC123',
      conversationId: 'conv_123',
      intelligenceConfiguration: { id: 'LY_CONFIG_123' },
      operatorResults: [
        {
          id: 'result_123',
          operator: { id: 'LY_SUM_789' },
          outputFormat,
          result,
          dateCreated: '2024-01-15T10:00:00Z',
          executionDetails: {
            participants: [{ type: 'CUSTOMER', profileId: 'profile_123' }],
          },
        },
      ],
    });

    const postedContents = (): string[] =>
      mockAdapter.history.post.flatMap(r =>
        (JSON.parse(r.data as string) as { summaries: Array<{ content: string }> }).summaries.map(
          s => s.content
        )
      );

    beforeEach(() => {
      mockAdapter.onPost(/\/ConversationSummaries$/).reply(200, { message: 'ok' });
    });

    it.each([
      ['TEXT', { text: 'One summary' }, ['One summary']],
      [
        'JSON',
        { summaries: ['First', { summary: 'Second' }, '', { summary: ' ' }] },
        ['First', 'Second'],
      ],
      ['JSON', { summary: 'One summary' }, ['One summary']],
      ['JSON', { topic: 'refund', urgent: true }, ['{"topic":"refund","urgent":true}']],
      ['CLASSIFICATION', { label: 'billing' }, ['billing']],
      [
        'EXTRACTION',
        { entities: [{ text: 'Friday', label: 'date' }] },
        ['[{"text":"Friday","label":"date"}]'],
      ],
    ])('stores a %s result %j as %j', async (outputFormat, result, expected) => {
      const processed = await processor.processEvent(summaryEvent(outputFormat, result));

      expect(processed).toMatchObject({ success: true, createdCount: expected.length });
      expect(postedContents()).toEqual(expected);
    });

    it.each([
      ['TEXT', { text: '  ' }],
      ['TEXT', null],
      ['JSON', {}],
      ['JSON', { summaries: [] }],
      ['JSON', { summary: '' }],
      ['JSON', { summary: '  ' }],
      ['JSON', { summaries: ['', { summary: ' ' }] }],
      ['CLASSIFICATION', { label: '' }],
      ['EXTRACTION', { entities: [] }],
      ['TEXT', 'a bare string'],
    ])('skips a %s result %j with no content', async (outputFormat, result) => {
      const processed = await processor.processEvent(summaryEvent(outputFormat, result));

      expect(processed).toMatchObject({ success: true, skipped: true, createdCount: 0 });
      expect(mockAdapter.history.post.length).toBe(0);
    });

    it.each(['GENERATION', 'text', 'UNKNOWN_FORMAT'])(
      'skips and warns about the unsupported output format %s',
      async outputFormat => {
        const warn = vi.spyOn((processor as any).logger, 'warn');

        const processed = await processor.processEvent(
          summaryEvent(outputFormat, { text: 'Some summary' })
        );

        expect(processed).toMatchObject({ success: true, skipped: true, createdCount: 0 });
        expect(mockAdapter.history.post.length).toBe(0);
        expect(warn).toHaveBeenCalledWith(
          expect.objectContaining({ output_format: outputFormat }),
          'Skipping operator result with an unsupported output format'
        );
      }
    );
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
