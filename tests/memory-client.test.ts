import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { TACConfig } from '@twilio/tac-core';
import { MemoryClient } from '../packages/core/src/clients/memory';
import { ProfileLookupResponse, ProfileResponse } from '@twilio/tac-core';
import MockAdapter from 'axios-mock-adapter';

describe('MemoryClient', () => {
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
    mockAdapter.restore();
  });

  describe('lookupProfile()', () => {
    it('should lookup profile successfully', async () => {
      const mockResponse: ProfileLookupResponse = {
        normalizedValue: '+13175556789',
        profiles: ['mem_profile_00000000000000000000000001'],
      };

      mockAdapter
        .onPost('/v1/Stores/mem_service_01kbjqhhdpft0tbp21jt4ktbxg/Profiles/Lookup')
        .reply(200, mockResponse);

      const result = await memoryClient.lookupProfile('phone', '+1 (317) 555-6789');

      expect(result).toEqual(mockResponse);
    });

    it('should handle API errors', async () => {
      mockAdapter
        .onPost('/v1/Stores/mem_service_01kbjqhhdpft0tbp21jt4ktbxg/Profiles/Lookup')
        .reply(500);

      await expect(memoryClient.lookupProfile('phone', '+1234567890')).rejects.toThrow(
        /Failed to lookup profile/
      );
    });
  });

  describe('getProfile()', () => {
    it('should fetch profile successfully', async () => {
      const mockResponse: ProfileResponse = {
        id: 'mem_profile_00000000000000000000000001',
        createdAt: '2024-01-01T00:00:00Z',
        traits: {},
      };

      mockAdapter
        .onGet(
          '/v1/Stores/mem_service_01kbjqhhdpft0tbp21jt4ktbxg/Profiles/mem_profile_00000000000000000000000001'
        )
        .reply(200, mockResponse);

      const result = await memoryClient.getProfile('mem_profile_00000000000000000000000001');

      expect(result).toEqual(mockResponse);
    });

    it('should work with traitGroups', async () => {
      const mockResponse: ProfileResponse = {
        id: 'mem_profile_00000000000000000000000001',
        createdAt: '2024-01-01T00:00:00Z',
        traits: { group1: { key: 'value' } },
      };

      mockAdapter
        .onGet(
          '/v1/Stores/mem_service_01kbjqhhdpft0tbp21jt4ktbxg/Profiles/mem_profile_00000000000000000000000001',
          { params: { traitGroups: 'group1' } }
        )
        .reply(200, mockResponse);

      const result = await memoryClient.getProfile('mem_profile_00000000000000000000000001', [
        'group1',
      ]);

      expect(result).toEqual(mockResponse);
    });

    it('should handle API errors', async () => {
      mockAdapter
        .onGet(
          '/v1/Stores/mem_service_01kbjqhhdpft0tbp21jt4ktbxg/Profiles/mem_profile_00000000000000000000000001'
        )
        .reply(404);

      await expect(
        memoryClient.getProfile('mem_profile_00000000000000000000000001')
      ).rejects.toThrow(/Failed to get profile/);
    });
  });

  describe('createProfile()', () => {
    it('should POST traits to /Profiles and return the id', async () => {
      mockAdapter
        .onPost('/v1/Stores/mem_service_01kbjqhhdpft0tbp21jt4ktbxg/Profiles')
        .reply(202, { id: 'mem_profile_00000000000000000000000001', message: 'Accepted' });

      const result = await memoryClient.createProfile({
        Contact: { phone: '+13175551234' },
      });

      expect(result).toBe('mem_profile_00000000000000000000000001');

      const body = JSON.parse(mockAdapter.history.post[0]!.data);
      expect(body).toEqual({
        traits: { Contact: { phone: '+13175551234' } },
      });
    });

    it('should throw when response body has no id field', async () => {
      mockAdapter
        .onPost('/v1/Stores/mem_service_01kbjqhhdpft0tbp21jt4ktbxg/Profiles')
        .reply(202, { foo: 'bar' });

      await expect(
        memoryClient.createProfile({ Contact: { phone: '+13175551234' } })
      ).rejects.toThrow(/Invalid CreateProfile response: id:/);
    });

    it('should surface HTTP errors', async () => {
      mockAdapter.onPost('/v1/Stores/mem_service_01kbjqhhdpft0tbp21jt4ktbxg/Profiles').reply(500);

      await expect(
        memoryClient.createProfile({ Contact: { phone: '+13175551234' } })
      ).rejects.toThrow(/Failed to create profile/);
    });
  });

  describe('createObservation()', () => {
    const observationsUrl =
      '/v1/Stores/mem_service_01kbjqhhdpft0tbp21jt4ktbxg/Profiles/mem_profile_00000000000000000000000001/Observations';

    it('should wrap the observation in an observations array with occurredAt', async () => {
      mockAdapter.onPost(observationsUrl).reply(201, { message: 'Observations created' });

      const result = await memoryClient.createObservation(
        'mem_profile_00000000000000000000000001',
        'Customer prefers email contact',
        'conversation-intelligence',
        ['conv_conversation_00000000000000000000000001'],
        '2024-01-01T00:00:00Z'
      );

      expect(result).toEqual({ message: 'Observations created' });

      const body = JSON.parse(mockAdapter.history.post[0]!.data);
      expect(body).toEqual({
        observations: [
          {
            content: 'Customer prefers email contact',
            source: 'conversation-intelligence',
            occurredAt: '2024-01-01T00:00:00Z',
            conversationIds: ['conv_conversation_00000000000000000000000001'],
          },
        ],
      });
    });

    it('should default occurredAt to the current time when omitted', async () => {
      mockAdapter.onPost(observationsUrl).reply(201, { message: 'Observations created' });

      await memoryClient.createObservation(
        'mem_profile_00000000000000000000000001',
        'Customer mentioned a billing issue'
      );

      const body = JSON.parse(mockAdapter.history.post[0]!.data);
      expect(body.observations).toHaveLength(1);
      const observation = body.observations[0];
      expect(observation.content).toBe('Customer mentioned a billing issue');
      expect(observation.source).toBe('conversation-intelligence');
      expect(typeof observation.occurredAt).toBe('string');
      expect(new Date(observation.occurredAt).toISOString()).toBe(observation.occurredAt);
      expect(observation.conversationIds).toBeUndefined();
    });

    it('should default occurredAt to the current time when blank', async () => {
      mockAdapter.onPost(observationsUrl).reply(201, { message: 'Observations created' });

      await memoryClient.createObservation(
        'mem_profile_00000000000000000000000001',
        'Customer mentioned a billing issue',
        'conversation-intelligence',
        undefined,
        ''
      );

      const body = JSON.parse(mockAdapter.history.post[0]!.data);
      const observation = body.observations[0];
      expect(observation.occurredAt).not.toBe('');
      expect(observation.occurredAt.trim()).not.toBe('');
      expect(new Date(observation.occurredAt).toISOString()).toBe(observation.occurredAt);
    });

    it('should preserve a non-empty occurredAt unchanged', async () => {
      mockAdapter.onPost(observationsUrl).reply(201, { message: 'Observations created' });

      await memoryClient.createObservation(
        'mem_profile_00000000000000000000000001',
        'Customer mentioned a billing issue',
        'conversation-intelligence',
        undefined,
        '2024-01-01T00:00:00Z'
      );

      const body = JSON.parse(mockAdapter.history.post[0]!.data);
      expect(body.observations[0].occurredAt).toBe('2024-01-01T00:00:00Z');
    });

    it('should handle API errors', async () => {
      mockAdapter.onPost(observationsUrl).reply(500);

      await expect(
        memoryClient.createObservation('mem_profile_00000000000000000000000001', 'Some observation')
      ).rejects.toThrow(/Failed to create observation/);
    });
  });

  describe('retrieveMemories()', () => {
    const recallUrl =
      '/v1/Stores/mem_service_01kbjqhhdpft0tbp21jt4ktbxg/Profiles/mem_profile_00000000000000000000000001/Recall';

    const ttid = (n: number) => String(n).padStart(26, '0');
    const meta = { queryTime: 12 };

    const makeCommunication = (n: number, authorType: string) => ({
      id: `conv_communication_${ttid(n)}`,
      author: {
        id: `conv_participant_${ttid(n)}`,
        name: 'Participant',
        address: 'someone@example.com',
        channel: 'EMAIL',
        type: authorType,
      },
      content: { text: `content ${n}` },
      recipients: [],
      createdAt: '2024-01-01T00:00:00Z',
    });

    it.each([
      ['an HTTP error', 503, { message: 'Service unavailable' }],
      ['a non-JSON body', 200, 'not json'],
      ['a non-object body', 200, ['not', 'an', 'object']],
      ['a body without meta', 200, { observations: [], summaries: [], communications: [] }],
      ['a body without summaries', 200, { observations: [], communications: [], meta }],
      [
        'a body with more than 100 observations',
        200,
        {
          observations: Array.from({ length: 101 }, () => ({})),
          summaries: [],
          communications: [],
          meta,
        },
      ],
    ])('should reject on %s', async (_name, status, body) => {
      mockAdapter.onPost(recallUrl).reply(status, body);

      await expect(
        memoryClient.retrieveMemories('mem_profile_00000000000000000000000001')
      ).rejects.toThrow(/Failed to retrieve memories/);
    });

    it('should parse a communication whose participant type is UNKNOWN', async () => {
      const mockResponse = {
        observations: [],
        summaries: [],
        communications: [makeCommunication(1, 'UNKNOWN')],
        meta,
      };

      mockAdapter.onPost(recallUrl).reply(200, mockResponse);

      const result = await memoryClient.retrieveMemories('mem_profile_00000000000000000000000001');

      expect(result.communications).toHaveLength(1);
      expect(result.communications[0]!.author.type).toBe('UNKNOWN');
    });

    it('should return valid items when some items fail validation', async () => {
      const mockResponse = {
        observations: [
          {
            id: `mem_observation_${ttid(1)}`,
            content: 'valid observation',
            source: 'conversation-intelligence',
            occurredAt: '2024-01-01T00:00:00+00:00',
            createdAt: '2024-01-01T00:00:00Z',
            updatedAt: '2024-01-01T00:00:00Z',
            score: 0.9,
          },
          { id: `mem_observation_${ttid(2)}`, createdAt: 'not-a-date' },
        ],
        summaries: [
          {
            id: `mem_summary_${ttid(1)}`,
            content: 'valid summary',
            conversationId: `conv_conversation_${ttid(1)}`,
            occurredAt: '2024-01-01T00:00:00Z',
            createdAt: '2024-01-01T00:00:00Z',
            updatedAt: '2024-01-01T00:00:00Z',
          },
          // Not in the spec: summaries carry a single conversationId.
          {
            id: `mem_summary_${ttid(2)}`,
            content: 'summary with conversationIds',
            conversationIds: [`conv_conversation_${ttid(1)}`],
            occurredAt: '2024-01-01T00:00:00Z',
            createdAt: '2024-01-01T00:00:00Z',
            updatedAt: '2024-01-01T00:00:00Z',
          },
        ],
        communications: [
          makeCommunication(1, 'CUSTOMER'),
          { ...makeCommunication(2, 'CUSTOMER'), id: 'comm_not_a_ttid' },
          { id: `conv_communication_${ttid(3)}`, author: null },
        ],
        meta,
      };

      mockAdapter.onPost(recallUrl).reply(200, mockResponse);

      const result = await memoryClient.retrieveMemories('mem_profile_00000000000000000000000001');

      expect(result.observations).toHaveLength(1);
      expect(result.observations[0]!.id).toBe(`mem_observation_${ttid(1)}`);
      expect(result.observations[0]!.score).toBe(0.9);
      expect(result.summaries).toHaveLength(1);
      expect(result.summaries[0]!.conversationId).toBe(`conv_conversation_${ttid(1)}`);
      expect(result.communications).toHaveLength(1);
      expect(result.communications[0]!.id).toBe(`conv_communication_${ttid(1)}`);
    });

    it('should reject when a field the spec requires is not an array', async () => {
      const mockResponse = {
        observations: { unexpected: 'shape' },
        summaries: [],
        communications: [],
        meta,
      };

      mockAdapter.onPost(recallUrl).reply(200, mockResponse);

      await expect(
        memoryClient.retrieveMemories('mem_profile_00000000000000000000000001')
      ).rejects.toThrow(/expected an array of observation items, got object/);
    });

    it('should cap per-item warnings and emit an invalid_count summary', async () => {
      const warnSpy = vi.spyOn((memoryClient as any).logger, 'warn');
      const invalidObservations = Array.from({ length: 15 }, (_, i) => ({
        id: `obs_${i}`,
        createdAt: 'not-a-date',
      }));
      const mockResponse = {
        observations: invalidObservations,
        summaries: [],
        communications: [],
        meta,
      };

      mockAdapter.onPost(recallUrl).reply(200, mockResponse);

      const result = await memoryClient.retrieveMemories('mem_profile_00000000000000000000000001');

      expect(result.observations).toHaveLength(0);

      const perItemWarnings = warnSpy.mock.calls.filter(
        ([, msg]) => msg === 'Dropping invalid memory item'
      );
      expect(perItemWarnings).toHaveLength(10);

      expect(warnSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          item_type: 'observation',
          invalid_count: 15,
          total_count: 15,
        }),
        'Dropped invalid memory items'
      );
    });
  });

  describe('region support', () => {
    it('should use region in base URL when configured', () => {
      const config = new TACConfig({ ...getTestConfig(), region: 'test-region' });
      const regionClient = new MemoryClient(config, 'mem_service_01kbjqhhdpft0tbp21jt4ktbxg');

      expect((regionClient as any).baseUrl).toBe('https://memory.test-region.twilio.com');
    });

    it('should use default base URL when region is not configured', () => {
      expect((memoryClient as any).baseUrl).toBe('https://memory.twilio.com');
    });
  });
});
