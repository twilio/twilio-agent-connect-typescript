import { Analytics } from '@segment/analytics-node';
import packageJson from '../../../../package.json' with { type: 'json' };
import type { TACConfig } from './config';
import { createLogger, Logger } from './logger';

// The npm package name is unsuffixed, so it can't identify which Agent Connect
// SDK sent an event.
const SDK_PACKAGE = 'twilio-agent-connect-typescript';

let client: Analytics | null = null;
let log: Logger | null = null;
let disabled: boolean | null = null;

function getLog(): Logger {
  return (log ??= createLogger({ name: 'analytics' }));
}

function isDisabled(): boolean {
  if (disabled === null) {
    disabled = process.env.TAC_ANALYTICS_DISABLED === 'true';
  }
  return disabled;
}

function getClient(): Analytics | null {
  if (isDisabled()) return null;
  if (client) return client;
  client = new Analytics({
    writeKey: 'oH5gLNxB4NEg60y81mBxHWZn4RAoXQTN',
    flushAt: 20,
    flushInterval: 10_000,
  });
  // Debug, not warn: telemetry is best-effort and its failures are not the
  // consumer's problem, so they shouldn't surface in an application's logs.
  client.on('error', err => {
    getLog().debug({ err }, 'Segment analytics error');
  });
  return client;
}

/**
 * Record a telemetry event. Never throws.
 *
 * `config` is the config of the TAC the event belongs to. It supplies
 * `account_sid`, also used as the anonymous id, and `multi_tenant_enabled`.
 *
 * @internal
 */
export function trackEvent(
  event: string,
  config: Pick<TACConfig, 'accountSid' | 'accountSidInCallbackUrls'>,
  properties: Record<string, unknown> = {}
): void {
  try {
    const analytics = getClient();
    if (!analytics) return;
    analytics.track({
      anonymousId: config.accountSid,
      event,
      // SDK-owned properties last so a caller-supplied value cannot displace them.
      properties: {
        ...properties,
        account_sid: config.accountSid,
        // Only a multi-tenant server or the instance cache tags callback URLs,
        // so the tag doubles as the multi-tenant marker.
        multi_tenant_enabled: config.accountSidInCallbackUrls,
        sdk_version: packageJson.version,
        sdk_package: SDK_PACKAGE,
      },
    });
    getLog().debug({ event }, 'Analytics event tracked');
  } catch (err) {
    getLog().debug({ err, event }, 'Analytics event failed');
  }
}

/**
 * Flush pending events and close the client. Called by `TAC.shutdown()`.
 *
 * @internal
 */
export async function shutdownAnalytics(): Promise<void> {
  if (client) {
    await client.closeAndFlush({ timeout: 5000 }).catch(() => {});
    client = null;
  }
}

/** Reset internal state — for testing only. */
export function _resetAnalytics(): void {
  client = null;
  disabled = null;
  log = null;
}
