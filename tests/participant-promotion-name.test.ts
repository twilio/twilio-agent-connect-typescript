import { describe, it, expect, vi } from 'vitest';
import { SMSChannel, type ConversationParticipant } from '@twilio/tac-core';
import { createTestTAC } from './helpers/tac';

const config = {
  accountSid: 'ACtest123',
  authToken: 'test_token_123',
  apiKey: 'test_api_key',
  apiSecret: 'test_api_token',
  phoneNumber: '+15551234567',
  conversationConfigurationId: 'conv_configuration_01kbjqhn79f0fvwfsxqzd5nqhd',
};

describe('participant promotion', () => {
  // `name` is nullable in the Conversations v2 spec; a null name has nothing to
  // carry over, so it isn't sent on the update.
  it.each([
    ['null', null, {}],
    ['absent', undefined, {}],
    ['set', 'Dana', { name: 'Dana' }],
  ])('forwards a %s name only when it is set', async (_label, name, expected) => {
    const tac = await createTestTAC(config);
    const channel = new SMSChannel(tac);
    const client = (channel as any).conversationClient;
    const updateParticipant = vi.spyOn(client, 'updateParticipant').mockResolvedValue({
      id: 'part_1',
      conversationId: 'CH123',
      accountId: 'ACtest123',
      type: 'CUSTOMER',
      addresses: [],
    });
    const participant: ConversationParticipant = {
      id: 'part_1',
      conversationId: 'CH123',
      accountId: 'ACtest123',
      name,
      type: 'UNKNOWN',
      addresses: [{ channel: 'SMS', address: '+12025551234' }],
    };

    await (channel as any).promoteParticipant('CH123', participant, 'CUSTOMER');

    expect(updateParticipant).toHaveBeenCalledTimes(1);
    const options = updateParticipant.mock.calls[0]?.at(-1) as Record<string, unknown>;
    expect(options).not.toHaveProperty('name', null);
    if ('name' in expected) {
      expect(options).toHaveProperty('name', expected.name);
    } else {
      expect(options).not.toHaveProperty('name');
    }
  });
});
