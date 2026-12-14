/**
 * What the agent's account recorded: its side of a call, and the call's turns in CO.
 *
 * A voice reply is speech, so the test can't read it back the way it reads an
 * SMS. ConversationRelay records each turn in the Conversation Orchestrator
 * conversation as a `TRANSCRIPTION` communication instead: what the customer
 * said, as transcribed, and what the agent answered. The communications carry
 * the agent side's call SID, which differs from the customer side's.
 */

import { setTimeout as sleep } from 'node:timers/promises';
import axios, { type AxiosInstance } from 'axios';
import type { Twilio } from 'twilio';

export interface VoiceTurn {
  address: string;
  text: string;
}

/** A transient CO failure: poll again. */
class TransientCOError extends Error {}

interface Communication {
  createdAt?: string;
  author?: { address?: string };
  content?: { type?: string; text?: string };
}

/** Reads the agent's account: its calls and its Conversation Orchestrator conversations. */
export class AgentAccount {
  private readonly http: AxiosInstance;

  constructor(
    private readonly client: Twilio,
    apiKey: string,
    apiSecret: string,
    region?: string
  ) {
    const host = region ? `conversations.${region}.twilio.com` : 'conversations.twilio.com';
    this.http = axios.create({
      baseURL: `https://${host}/v2`,
      auth: { username: apiKey, password: apiSecret },
      timeout: 20_000,
    });
  }

  /** Wait for the agent side of a call from `from` to `to` made after `since`. Returns its call SID. */
  async waitForInboundCall(
    from: string,
    to: string,
    since: Date,
    timeoutMs = 30_000
  ): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      // Newest first. The list filters by date only, so compare the time here.
      const calls = await this.client.calls.list({ from, to, limit: 5 });
      for (const call of calls) {
        // Only the agent side: with the customer number on this account, the
        // customer side's `outbound-api` call has the same From and To.
        if (call.direction !== 'inbound') continue;
        if (call.dateCreated && call.dateCreated.getTime() >= since.getTime() - 5_000) {
          return call.sid;
        }
      }
      await sleep(1_000);
    }
    throw new Error(`No call from ${from} to ${to} reached the agent within ${timeoutMs / 1000}s`);
  }

  /**
   * Wait until the call's turns in CO include one by `agentNumber` containing `agentReply`.
   *
   * Returns every turn of the call, oldest first.
   */
  async waitForVoiceTurns(
    callSid: string,
    agentNumber: string,
    agentReply: string,
    timeoutMs = 60_000,
    pollIntervalMs = 2_000
  ): Promise<VoiceTurn[]> {
    const deadline = Date.now() + timeoutMs;
    let turns: VoiceTurn[] = [];
    let conversationId: string | undefined;
    while (Date.now() < deadline) {
      try {
        conversationId ??= await this.conversationFor(callSid);
        if (conversationId) {
          turns = await this.turns(conversationId, callSid);
        }
      } catch (error) {
        if (!(error instanceof TransientCOError)) throw error;
      }
      if (turns.some(t => t.address === agentNumber && t.text.includes(agentReply))) {
        return turns;
      }
      await sleep(pollIntervalMs);
    }
    throw new Error(
      `No turn by ${agentNumber} containing ${JSON.stringify(agentReply)} for call ${callSid} ` +
        `within ${timeoutMs / 1000}s (conversation ${conversationId}). ` +
        `Turns so far: ${JSON.stringify(turns)}`
    );
  }

  private async get<T>(path: string, params: Record<string, string>): Promise<T> {
    try {
      const response = await this.http.get<T>(path, { params });
      return response.data;
    } catch (error) {
      // No response, or a 5xx, is CO having a moment: the caller polls again. A
      // 4xx is a real error (credentials, permissions, a bad request) and fails
      // the test.
      if (axios.isAxiosError(error)) {
        const status = error.response?.status;
        if (status === undefined || status >= 500) throw new TransientCOError();
        throw new Error(
          `CO GET ${path} failed with ${status}: ${JSON.stringify(error.response?.data)}`
        );
      }
      throw error;
    }
  }

  private async conversationFor(callSid: string): Promise<string | undefined> {
    const data = await this.get<{ conversations?: { id: string }[] }>('/Conversations', {
      channelId: callSid,
    });
    return data.conversations?.[0]?.id;
  }

  private async turns(conversationId: string, callSid: string): Promise<VoiceTurn[]> {
    const data = await this.get<{ communications?: Communication[] }>(
      `/Conversations/${conversationId}/Communications`,
      { channelId: callSid }
    );
    return (data.communications ?? [])
      .filter(item => item.content?.type === 'TRANSCRIPTION')
      .sort((a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? ''))
      .map(item => ({ address: item.author?.address ?? '', text: item.content?.text ?? '' }));
  }
}
