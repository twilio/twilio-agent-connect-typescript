import { describe, it, expect } from 'vitest';
import { TACConfig } from '@twilio/tac-core';
import { TwiMLBuilderConversationRelay } from '../packages/core/src/channels/voice/conversation-relay/twiml';
import { TwiMLBuilderMediaStreams } from '../packages/core/src/channels/voice/media-streams/twiml';
import type { Logger } from '../packages/core/src/lib/logger';
import { tagCallbackUrl } from '../packages/core/src/lib/config';

const ACCOUNT_SID = 'AC' + 'a'.repeat(32);

const noopLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
} as unknown as Logger;

function makeConfig(overrides: Record<string, unknown> = {}, tagged = false): TACConfig {
  const config = new TACConfig({
    accountSid: ACCOUNT_SID,
    authToken: 'token',
    apiKey: 'SKkey',
    apiSecret: 'secret',
    phoneNumber: '+15555550100',
    voicePublicDomain: 'agents.example.com',
    ...overrides,
  });
  // What TAC.enableAccountSidInCallbackUrls() sets (covered in multi-tenant-tac.test.ts).
  if (tagged) config.accountSidInCallbackUrls = true;
  return config;
}

function relayTwiml(config: TACConfig, perCall?: Record<string, unknown>): string {
  const builder = new TwiMLBuilderConversationRelay(config, {}, noopLogger);
  const merged = builder.resolveOptions(undefined, perCall);
  return builder.buildResolved('test', merged);
}

describe('accountSid in callback URLs', () => {
  it('defaults to off, so single-tenant URLs are unchanged', () => {
    const config = makeConfig();
    expect(config.accountSidInCallbackUrls).toBe(false);
    expect(config.callEventUrl('status')).toBe(
      'https://agents.example.com/twilio/call-events/status'
    );
    const twiml = relayTwiml(config);
    expect(twiml).toContain('url="wss://agents.example.com/ws"');
    expect(twiml).toContain('action="https://agents.example.com/conversation-relay-callback"');
  });

  it('adds accountSid to call-event callback URLs', () => {
    const config = makeConfig({}, true);
    for (const kind of ['status', 'amd', 'recording'] as const) {
      expect(config.callEventUrl(kind)).toBe(
        `https://agents.example.com/twilio/call-events/${kind}?accountSid=${ACCOUNT_SID}`
      );
    }
  });

  it('adds accountSid to the ConversationRelay WebSocket and action URLs', () => {
    const twiml = relayTwiml(makeConfig({}, true));
    expect(twiml).toContain(`url="wss://agents.example.com/ws?accountSid=${ACCOUNT_SID}"`);
    expect(twiml).toContain(
      `action="https://agents.example.com/conversation-relay-callback?accountSid=${ACCOUNT_SID}"`
    );
  });

  it('tags URLs built on instancePublicDomain', () => {
    const config = makeConfig({ instancePublicDomain: 'replica-1.example.com' }, true);
    expect(config.callEventUrl('amd')).toBe(
      `https://replica-1.example.com/twilio/call-events/amd?accountSid=${ACCOUNT_SID}`
    );
    expect(relayTwiml(config)).toContain(
      `url="wss://replica-1.example.com/ws?accountSid=${ACCOUNT_SID}"`
    );
  });

  it('leaves app-supplied WebSocket and action URLs alone', () => {
    const twiml = relayTwiml(makeConfig({}, true), {
      websocketUrl: 'wss://custom.example.com/socket',
      actionUrl: 'https://custom.example.com/action',
    });
    expect(twiml).toContain('url="wss://custom.example.com/socket"');
    expect(twiml).toContain('action="https://custom.example.com/action"');
  });

  it('does not tag the Media Streams <Stream> URL, which rejects query strings', () => {
    const config = makeConfig({}, true);
    const builder = new TwiMLBuilderMediaStreams(config, {}, noopLogger);
    const twiml = builder.build('test');
    expect(twiml).toContain('url="wss://agents.example.com/ws"');
    expect(twiml).not.toContain('accountSid=');
  });

  it('returns undefined for call-event URLs without a public domain', () => {
    const config = makeConfig({ voicePublicDomain: undefined }, true);
    expect(config.callEventUrl('status')).toBeUndefined();
  });

  it('cannot be turned on from config', () => {
    const config = makeConfig({ accountSidInCallbackUrls: true });
    expect(config.callEventUrl('status')).toBe(
      'https://agents.example.com/twilio/call-events/status'
    );
  });

  it('does not tag the Studio handoff action URL', () => {
    const twiml = relayTwiml(makeConfig({ studioHandoffFlowSid: 'FW' + '0'.repeat(32) }, true));
    expect(twiml.split('<ConversationRelay')[0]).not.toContain('accountSid=');
  });

  it('keeps blank query params when tagging', () => {
    const config = makeConfig({}, true);
    expect(tagCallbackUrl(config, 'wss://agents.example.com/ws?flag=&mode=voice')).toBe(
      `wss://agents.example.com/ws?flag=&mode=voice&accountSid=${ACCOUNT_SID}`
    );
  });

  it('replaces accountSid in place', () => {
    const config = makeConfig({}, true);
    expect(tagCallbackUrl(config, 'wss://agents.example.com/ws?accountSid=AC1&mode=voice')).toBe(
      `wss://agents.example.com/ws?accountSid=${ACCOUNT_SID}&mode=voice`
    );
  });

  it('leaves host, port, path and fragment as written', () => {
    const config = makeConfig({}, true);
    expect(tagCallbackUrl(config, 'wss://Agents.Example.com:443/a%7Eb/ws?x=a%20b&flag#f')).toBe(
      `wss://Agents.Example.com:443/a%7Eb/ws?x=a%20b&flag&accountSid=${ACCOUNT_SID}#f`
    );
  });

  it.each([
    ['wss://agents.example.com/ws', 'wss://agents.example.com/ws?accountSid={sid}'],
    ['wss://agents.example.com/ws?', 'wss://agents.example.com/ws?accountSid={sid}'],
    ['wss://agents.example.com/ws#', 'wss://agents.example.com/ws?accountSid={sid}#'],
    ['wss://agents.example.com/ws?#f', 'wss://agents.example.com/ws?accountSid={sid}#f'],
    [
      'wss://agents.example.com/ws?a=1#f?accountSid=AC1',
      'wss://agents.example.com/ws?a=1&accountSid={sid}#f?accountSid=AC1',
    ],
    [
      'wss://agents.example.com/ws?accountSid&a=1',
      'wss://agents.example.com/ws?accountSid={sid}&a=1',
    ],
    [
      'wss://agents.example.com/ws?a=1&accountSid=AC1&b=2&accountSid=AC2',
      'wss://agents.example.com/ws?a=1&accountSid={sid}&b=2',
    ],
    [
      'wss://agents.example.com/ws?accountsid=AC1&a=1&&b',
      'wss://agents.example.com/ws?accountsid=AC1&a=1&&b&accountSid={sid}',
    ],
    [
      'wss://agents.example.com/ws?%61ccountSid=AC1&a=1',
      'wss://agents.example.com/ws?accountSid={sid}&a=1',
    ],
    [
      'wss://agents.example.com/ws?a=1&accountSid=AC1&%61ccount%53id=AC2',
      'wss://agents.example.com/ws?a=1&accountSid={sid}',
    ],
    [
      'wss://agents.example.com/ws?%E0%A4%A=1&%zzaccountSid=2',
      'wss://agents.example.com/ws?%E0%A4%A=1&%zzaccountSid=2&accountSid={sid}',
    ],
  ])('changes only the accountSid in the query of %s', (url, tagged) => {
    const config = makeConfig({}, true);
    expect(tagCallbackUrl(config, url)).toBe(tagged.replace('{sid}', ACCOUNT_SID));
  });

  it('leaves the URL unchanged when tagging is off', () => {
    const url = 'wss://Agents.Example.com/ws?x=a%20b&accountSid=AC1#f';
    expect(tagCallbackUrl(makeConfig(), url)).toBe(url);
  });
});
