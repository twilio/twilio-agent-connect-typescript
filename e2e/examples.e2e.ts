/**
 * The examples in `getting_started/examples`, run unchanged against real Twilio.
 *
 * Each test starts one example, named by its path from the repo root, as the
 * agent. They talk to real Twilio: they text and call the agent number from a
 * customer number (a few cents a run) and wait for the agent's reply. See
 * `e2e/README.md` for the setup.
 */

import { randomUUID } from 'node:crypto';
import twilio from 'twilio';
import { afterEach, describe, expect, it } from 'vitest';
import { agentVar, customerVar, optionalAgentVar } from './env';
import { AgentAccount } from './harness/agent';
import { Customer } from './harness/customer';
import { ExampleServer } from './harness/example';

/** TACServer's default port, which the examples use. */
const EXAMPLE_PORT = 8000;

const started: ExampleServer[] = [];

afterEach(async () => {
  await Promise.all(started.splice(0).map(server => server.stop()));
});

/** Start an example as the agent, by its path from the repo root; stopped after the test. */
async function runExample(example: string): Promise<ExampleServer> {
  const server = new ExampleServer(example, EXAMPLE_PORT);
  started.push(server);
  await server.start();
  return server;
}

/**
 * The customer side: a number driven with its own account's credentials from
 * `e2e/.env`. It may be on the agent's account or another one; on the agent's
 * account the agent replies twice (see "Known behavior" in `e2e/README.md`).
 */
function customer(): Customer {
  const client = twilio(
    customerVar('E2E_CUSTOMER_API_KEY'),
    customerVar('E2E_CUSTOMER_API_SECRET'),
    {
      accountSid: customerVar('E2E_CUSTOMER_ACCOUNT_SID'),
    }
  );
  return new Customer(client, customerVar('E2E_CUSTOMER_NUMBER'), agentVar('TWILIO_PHONE_NUMBER'));
}

/** The agent's account, read with the examples' credentials: calls and CO conversations. */
function agentAccount(): AgentAccount {
  const apiKey = agentVar('TWILIO_API_KEY');
  const apiSecret = agentVar('TWILIO_API_SECRET');
  const client = twilio(apiKey, apiSecret, { accountSid: agentVar('TWILIO_ACCOUNT_SID') });
  return new AgentAccount(client, apiKey, apiSecret, optionalAgentVar('TWILIO_REGION'));
}

/** A short unique token so a test only matches its own replies. */
function nonce(): string {
  return randomUUID().replace(/-/g, '').slice(0, 8);
}

describe('getting_started/examples/overview.ts', () => {
  it('overview over SMS: an SMS gets its simulated LLM reply', async () => {
    const cust = customer();
    const token = nonce();
    await runExample('getting_started/examples/overview.ts');
    await cust.sendSms(`hello ${token}`);

    const reply = await cust.waitForSms(`Received: hello ${token}`);

    expect(reply.body.endsWith(`Received: hello ${token}`)).toBe(true);
    expect(reply.from).toBe(cust.agentNumber);
  });

  it('overview over voice: speech on a call gets its simulated LLM reply', async () => {
    const cust = customer();
    const agent = agentAccount();
    await runExample('getting_started/examples/overview.ts');
    const since = new Date();
    const customerCall = await cust.call('Hello from the end to end test.');
    let turns;
    try {
      // The call is this test's own, so it scopes the turns; speech can't carry a nonce.
      const agentCall = await agent.waitForInboundCall(cust.number, cust.agentNumber, since);
      turns = await agent.waitForVoiceTurns(agentCall, cust.agentNumber, 'Received:');
    } finally {
      await cust.hangUp(customerCall);
    }

    // Speech recognition may vary in case and punctuation, so match loosely.
    const said = turns.filter(t => t.address === cust.number).map(t => t.text);
    const replies = turns
      .filter(t => t.address === cust.agentNumber && t.text.includes('Received:'))
      .map(t => t.text);
    expect(
      said.some(text => text.toLowerCase().includes('hello')),
      JSON.stringify(turns)
    ).toBe(true);
    expect(
      replies.some(text => (text.split('Received:').pop() ?? '').toLowerCase().includes('hello')),
      JSON.stringify(turns)
    ).toBe(true);
  });
});
