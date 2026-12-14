/**
 * The simulated customer: a Twilio number driven through the REST API.
 *
 * The client is for the account the customer number is on, which may differ
 * from the agent's. The number needs no webhook: its inbound messages are read
 * back by polling that account's Messages API, and its calls follow inline TwiML.
 */

import { setTimeout as sleep } from 'node:timers/promises';
import type { Twilio } from 'twilio';

export interface ReceivedMessage {
  body: string;
  from: string;
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** Texts and calls the agent from the customer number, and waits for SMS replies. */
export class Customer {
  constructor(
    private readonly client: Twilio,
    readonly number: string,
    readonly agentNumber: string
  ) {}

  async sendSms(body: string): Promise<void> {
    await this.client.messages.create({ from: this.number, to: this.agentNumber, body });
  }

  /**
   * Call the agent, say `say` once its greeting is over, listen, then hang up.
   *
   * Returns the customer side's call SID. The call follows inline TwiML, so the
   * customer number needs no voice webhook either.
   */
  async call(say: string, listenSeconds = 15): Promise<string> {
    const twiml =
      `<Response><Pause length="4"/><Say>${escapeXml(say)}</Say>` +
      `<Pause length="${listenSeconds}"/></Response>`;
    const call = await this.client.calls.create({
      from: this.number,
      to: this.agentNumber,
      twiml,
    });
    return call.sid;
  }

  /**
   * End the call if it is still going; a call that already ended is left alone.
   *
   * Meant for a `finally`, so a failure here only warns: it must not hide the
   * test's own error. The call ends by itself after its TwiML anyway.
   */
  async hangUp(callSid: string): Promise<void> {
    try {
      const call = await this.client.calls(callSid).fetch();
      if (['queued', 'ringing', 'in-progress'].includes(call.status)) {
        await this.client.calls(callSid).update({ status: 'completed' });
      }
    } catch (error) {
      console.warn(`Could not hang up call ${callSid}: ${String(error)}`);
    }
  }

  /**
   * Wait for a message from the agent to this customer whose body contains `contains`.
   *
   * Only the customer side's `inbound` record counts, so a match means the reply
   * was delivered, not just sent. Pass a per-test nonce so a reply from an
   * earlier run never matches.
   */
  async waitForSms(
    contains: string,
    timeoutMs = 60_000,
    pollIntervalMs = 2_000
  ): Promise<ReceivedMessage> {
    // DateSent filtering is coarse, so look back a little and match on the body.
    const since = new Date(Date.now() - 5 * 60_000);
    const deadline = Date.now() + timeoutMs;
    let latest: string[] = [];
    while (Date.now() < deadline) {
      // Newest first, as the Messages API lists them.
      const messages = await this.client.messages.list({
        from: this.agentNumber,
        to: this.number,
        dateSentAfter: since,
        limit: 50,
      });
      const match = messages.find(m => m.direction === 'inbound' && m.body?.includes(contains));
      if (match) {
        return { body: match.body, from: match.from };
      }
      // No bodies: other messages between these numbers may be listed too. With
      // the direction, a reply sent but never delivered shows as outbound only.
      latest = messages
        .slice(0, 5)
        .map(
          m =>
            `${m.sid} ${m.direction} ${m.status}` +
            (m.body?.includes(contains) ? ' (this test)' : '')
        );
      await sleep(pollIntervalMs);
    }
    throw new Error(
      `No SMS from ${this.agentNumber} to ${this.number} containing ${JSON.stringify(contains)} ` +
        `within ${timeoutMs / 1000}s. Latest messages, newest first: ${JSON.stringify(latest)}`
    );
  }
}
