import Twilio from 'twilio';
import type { TwiMLRequest } from '../../types/index';

// SIP and Twilio Client calls address the agent with a URI, not a phone
// number, so `phoneNumbers` can't vouch for them either way.
const NON_PHONE_ADDRESS_PREFIXES = ['sip:', 'client:'];

/**
 * Whether `dialed` is a phone number outside the configured `phoneNumbers`.
 *
 * @internal
 */
export function isUnconfiguredDialedNumber(
  dialed: string | undefined,
  phoneNumbers: readonly string[]
): boolean {
  if (!dialed) return false;
  const lower = dialed.toLowerCase();
  if (NON_PHONE_ADDRESS_PREFIXES.some(prefix => lower.startsWith(prefix))) return false;
  return !phoneNumbers.includes(dialed);
}

/**
 * Inbound-call allowlist check for hosts that build their own TwiML. Needs no
 * `TAC` or `VoiceChannel` instance.
 *
 * Returns `<Reject/>` TwiML when the dialed number (`To`) is a phone number
 * outside `phoneNumbers`, and `undefined` when the call is allowed. SIP
 * (`sip:`) and Twilio Client (`client:`) calls, and a request with no `to`,
 * are not checked. Reporting the rejection (logging, `onError`) is left to the
 * caller; {@link VoiceChannel.handleIncomingCall} uses this same check.
 *
 * @param request - Parsed Twilio voice webhook.
 * @param phoneNumbers - The configured inbound allowlist (`TACConfig.phoneNumbers`).
 * @returns The `<Reject/>` TwiML string, or `undefined` if the call is allowed.
 */
export function rejectUnconfiguredInboundCall(
  request: Pick<TwiMLRequest, 'to'>,
  phoneNumbers: readonly string[]
): string | undefined {
  if (!isUnconfiguredDialedNumber(request.to, phoneNumbers)) return undefined;
  const response = new Twilio.twiml.VoiceResponse();
  response.reject();
  return response.toString();
}
