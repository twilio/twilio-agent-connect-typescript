import { TAC } from './tac';
import { TACConfig } from './config';
import { createLogger, withScrubbing, type Logger } from './logger';
import { shutdownAnalytics } from './analytics';
import type { TACConfigInput } from '../types/config';
import { ZodError } from 'zod';
import { errorLogFields } from '../util/error-log-fields';
import { redactErrorForLog } from '../util/log-redaction';

/**
 * Rejects a lookup while the account backs off after a failed build. The server
 * logs it as a one-line warning: the failure itself was already logged once.
 *
 * @internal
 */
export class TACBuildBackoffError extends Error {
  override name = 'TACBuildBackoffError';
}

/**
 * What {@link TACInstanceCacheOptions.getTACConfigurationForAccountSid} returns
 * for a known account.
 *
 * @typeParam TContext - The app's own data for the tenant, passed as-is to
 *   {@link TACInstanceCacheOptions.configureTACInstance}.
 */
export type TACConfigurationResult<TContext> = {
  /**
   * The tenant's TAC configuration, as a `TACConfig` or its fields. `accountSid`
   * may be left out; it is filled in with the requested Account SID, and a
   * different value is rejected. It is validated when the TAC is built, after
   * the request's signature check.
   */
  config: TACConfig | (Omit<TACConfigInput, 'accountSid'> & { accountSid?: string });
} & (undefined extends TContext ? { context?: TContext } : { context: TContext });

/**
 * Checks a request's Twilio signature against a tenant's auth token. `TACServer`
 * passes one to {@link TACInstanceCache.getTAC} so a forged request builds nothing.
 */
export type SignatureCheck = (authToken: string) => boolean;

/** Options for {@link createTACInstanceCache}. */
export interface TACInstanceCacheOptions<TContext = undefined> {
  /**
   * Look up a tenant by Account SID. Return `{ config, context }`, or
   * `undefined` (or `null`) for an account that is not a tenant; the server
   * then answers its requests with 403. Anything else fails the request with a
   * `TypeError`. An account reported as not a tenant loses any build backoff.
   * Called once per build, not per request.
   */
  getTACConfigurationForAccountSid: (
    accountSid: string
  ) =>
    | Promise<TACConfigurationResult<TContext> | null | undefined>
    | TACConfigurationResult<TContext>
    | null
    | undefined;

  /**
   * Wire up a newly built TAC: register its channels and its `onMessageReady`
   * handler. Runs once per build, before the TAC serves any request. A throw
   * fails the build.
   */
  configureTACInstance: (tac: TAC, accountSid: string, context: TContext) => void | Promise<void>;

  /**
   * Most TACs kept at once (default 500). Past it, the least recently used
   * idle TAC is evicted. A TAC with a live call or a request in progress is
   * never evicted, so the cache can briefly hold more.
   */
  maxTenants?: number;

  /** Evict a TAC idle this long, in milliseconds (default 30 minutes). */
  idleTimeoutMs?: number;

  /**
   * How long to remember that an Account SID is not a tenant, in milliseconds
   * (default 60 seconds), so requests naming it don't each hit the resolver.
   * Call {@link TACInstanceCache.invalidate} after adding a tenant to skip the wait.
   */
  unknownAccountTtlMs?: number;

  /**
   * After a failed build, requests for that account fail fast for `initial`
   * milliseconds (default 1 second), doubling on each further failure up to
   * `max` (default 60 seconds). Left unset, either one moves only to resolve a
   * conflict with the other: `initial` drops to `max`, `max` rises to
   * `initial`. Each wait is randomly shortened by up to half, so tenants that
   * failed together don't all retry at once. A failure is forgotten at the
   * first sweep after it has been quiet for one backoff period past its retry
   * time, and a successful build resets it.
   */
  buildRetryBackoffMs?: { initial?: number; max?: number };

  /**
   * How often idle TACs are looked for, in milliseconds (default 60 seconds,
   * at most 2147483647).
   */
  sweepIntervalMs?: number;

  /**
   * Logger for the cache. Each TAC gets a child tagged with its `accountSid`.
   * Phone numbers and email addresses are masked in its records, as with
   * {@link createLogger}.
   */
  logger?: Logger;
}

/** Outcome of {@link TACInstanceCache.warm}, each list in input order. */
export interface TACInstanceCacheWarmResult {
  /** Accounts whose TAC is built. */
  ready: string[];
  /** Accounts the resolver did not know. */
  unknown: string[];
  /** Accounts whose build failed. */
  failed: Array<{ accountSid: string; error: unknown }>;
}

/** A cache of per-tenant TACs, returned by {@link createTACInstanceCache}. */
export interface TACInstanceCache {
  /**
   * The tenant's TAC, built on first use, or `undefined` for an account that
   * is not a tenant. Rejects when the build fails. Pass it to `TACServer` as
   * `getTAC`, or call it to place outbound calls and messages for a tenant.
   *
   * With `verify`, the tenant is looked up and the request's signature checked
   * against its auth token before a TAC is built; a rejected request gets
   * `undefined` and builds nothing. `TACServer` passes it; leave it out for
   * your own calls. A failed build backs the account off; a failed resolver
   * call does so only for a call made without `verify`.
   */
  getTAC: (accountSid: string, verify?: SignatureCheck) => Promise<TAC | undefined>;

  /**
   * Build these tenants' TACs now, before their first request. Never rejects:
   * each failed build lands in `failed`. Every list keeps the input order.
   */
  warm: (accountSids: Iterable<string>) => Promise<TACInstanceCacheWarmResult>;

  /**
   * Drop an account's TAC and anything remembered about it (an unknown
   * account, a failed build). The next request rebuilds it from the resolver.
   * The old TAC is only forgotten, not shut down: a request or call still
   * using it, or the app holding it, keeps working. Call this after rotating
   * a tenant's credentials, changing its config, or adding or removing a
   * tenant.
   */
  invalidate: (accountSid: string) => void;

  /**
   * Stop the sweep, forget every TAC and flush analytics. `getTAC` rejects
   * afterwards. It does not end live calls: call it only after the server has
   * stopped and open calls have drained. Calling it again does nothing.
   */
  shutdown: () => Promise<void>;

  /** Number of TACs held. */
  readonly size: number;
}

const DEFAULTS = {
  maxTenants: 500,
  idleTimeoutMs: 30 * 60_000,
  unknownAccountTtlMs: 60_000,
  backoffInitialMs: 1_000,
  backoffMaxMs: 60_000,
  sweepIntervalMs: 60_000,
};

// setInterval's limit; a longer delay fires at once.
const MAX_SWEEP_INTERVAL_MS = 2_147_483_647;

const WRONG_RESULT_SHAPE =
  'Tenant resolver must return a result with a config, or nothing for an account that is not a tenant';

// Bounds the memory of unknown accounts and failed builds, which any request
// naming a well-formed Account SID can add to.
const MAX_REMEMBERED_ACCOUNTS = 10_000;

interface Entry {
  tac: TAC;
  lastUsedAt: number;
  /** False until the requests waiting on its build have had a turn to mark it busy. */
  claimed: boolean;
}

interface Lookup {
  generation: number;
  // Validated only at build time, after the request's signature check, so a
  // forged request can't tell a tenant with a broken config from an unknown one.
  config: TACConfigurationResult<unknown>['config'];
  context: unknown;
}

/** One attempt to load an account: a shared lookup, then at most one build. */
interface Slot {
  lookup: Promise<Lookup | undefined>;
  lookupDone: boolean;
  build?: Promise<TAC>;
  waiters: number;
  // Set once a caller that needs no signature check (a direct call or
  // `warm`) joins. Only then may a failed lookup back the account off.
  trusted: boolean;
}

function isNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function positive(name: string, value: unknown): number {
  if (!isNumber(value) || value <= 0) throw new Error(`${name} must be a positive number`);
  return value;
}

/** An unset option takes its default. `null` is not unset: it goes on to the check, which rejects it. */
function orDefault<T>(value: T | undefined, fallback: T): T {
  return value === undefined ? fallback : value;
}

/** An unset value moves only to resolve a conflict with the one that was set. */
function resolveBackoff(given: { initial?: number; max?: number } | undefined): {
  initial: number;
  max: number;
} {
  if (given !== undefined && (typeof given !== 'object' || given === null)) {
    throw new Error('buildRetryBackoffMs must be an object');
  }
  const initial =
    given?.initial === undefined
      ? undefined
      : positive('buildRetryBackoffMs.initial', given.initial);
  const max = given?.max === undefined ? undefined : positive('buildRetryBackoffMs.max', given.max);
  if (initial !== undefined && max !== undefined && initial > max) {
    throw new Error('buildRetryBackoffMs.initial must not be greater than buildRetryBackoffMs.max');
  }
  const resolvedInitial =
    initial ?? Math.min(DEFAULTS.backoffInitialMs, max ?? DEFAULTS.backoffMaxMs);
  return { initial: resolvedInitial, max: max ?? Math.max(DEFAULTS.backoffMaxMs, resolvedInitial) };
}

function checkOptions<TContext>(options: TACInstanceCacheOptions<TContext>): {
  maxTenants: number;
  idleTimeoutMs: number;
  unknownAccountTtlMs: number;
  backoffInitialMs: number;
  backoffMaxMs: number;
  sweepIntervalMs: number;
} {
  if (typeof options.getTACConfigurationForAccountSid !== 'function') {
    throw new TypeError('getTACConfigurationForAccountSid must be callable');
  }
  if (typeof options.configureTACInstance !== 'function') {
    throw new TypeError('configureTACInstance must be callable');
  }
  const maxTenants = orDefault(options.maxTenants, DEFAULTS.maxTenants);
  if (!isNumber(maxTenants) || maxTenants < 1 || !Number.isInteger(maxTenants)) {
    throw new Error('maxTenants must be an integer of at least 1');
  }
  const idleTimeoutMs = positive(
    'idleTimeoutMs',
    orDefault(options.idleTimeoutMs, DEFAULTS.idleTimeoutMs)
  );
  const unknownAccountTtlMs = orDefault(options.unknownAccountTtlMs, DEFAULTS.unknownAccountTtlMs);
  if (!isNumber(unknownAccountTtlMs) || unknownAccountTtlMs < 0) {
    throw new Error('unknownAccountTtlMs must be a non-negative number');
  }
  const sweepIntervalMs = orDefault(options.sweepIntervalMs, DEFAULTS.sweepIntervalMs);
  if (
    !isNumber(sweepIntervalMs) ||
    sweepIntervalMs <= 0 ||
    sweepIntervalMs > MAX_SWEEP_INTERVAL_MS
  ) {
    throw new Error(
      `sweepIntervalMs must be a positive number of at most ${MAX_SWEEP_INTERVAL_MS} milliseconds`
    );
  }
  const backoff = resolveBackoff(options.buildRetryBackoffMs);
  return {
    maxTenants,
    idleTimeoutMs,
    unknownAccountTtlMs,
    backoffInitialMs: backoff.initial,
    backoffMaxMs: backoff.max,
    sweepIntervalMs,
  };
}

/**
 * The config to build from. A `TACConfig` is copied, so tagging the TAC's
 * callback URLs doesn't change the app's object. A validation error names each
 * failed field and its schema message, never the values, so it can't log the
 * tenant's credentials.
 */
function tenantConfig(accountSid: string, config: Lookup['config']): TACConfig {
  if (config instanceof TACConfig) {
    return Object.assign(Object.create(TACConfig.prototype) as TACConfig, config);
  }
  try {
    return new TACConfig({ ...config, accountSid });
  } catch (error) {
    if (!(error instanceof ZodError)) throw error;
    const issues = error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`);
    throw new Error(`Invalid configuration: ${issues.join('; ')}`);
  }
}

/**
 * Build, cache and evict one TAC per tenant, keyed by Account SID.
 *
 * The app supplies two functions: one that looks a tenant up, and one that
 * wires a built TAC to its agent. The cache handles everything that is easy to
 * get wrong: concurrent first requests share one build, unknown accounts and
 * failed builds are remembered briefly so they can't flood the app's
 * database, and a TAC with a live call or a request in progress is never
 * evicted. An evicted or invalidated TAC is only forgotten, not shut down, so
 * one the app still holds keeps working.
 *
 * ```ts
 * const tenants = createTACInstanceCache<Tenant>({
 *   getTACConfigurationForAccountSid: async accountSid => {
 *     const tenant = await db.tenants.findByAccountSid(accountSid);
 *     if (!tenant) return undefined;
 *     return { config: { ...tenant.tacConfig }, context: tenant };
 *   },
 *   configureTACInstance: (tac, accountSid, tenant) => {
 *     tac.registerChannel(new SMSChannel(tac));
 *     tac.onMessageReady(({ message }) => agents[tenant.agentId].reply(message));
 *   },
 * });
 * const server = new TACServer({ getTAC: tenants.getTAC });
 * ```
 *
 * Every TAC it builds tags its callback URLs with `accountSid`, so the URLs
 * it hands Twilio route back to the right tenant.
 */
export function createTACInstanceCache<TContext = undefined>(
  options: TACInstanceCacheOptions<TContext>
): TACInstanceCache {
  const {
    maxTenants,
    idleTimeoutMs,
    unknownAccountTtlMs,
    backoffInitialMs,
    backoffMaxMs,
    sweepIntervalMs,
  } = checkOptions(options);
  const appLogger = options.logger && withScrubbing(options.logger);
  const log = appLogger ?? createLogger({ name: 'tac-instance-cache' });
  const tacLogger = appLogger ?? createLogger({ name: 'tac' });

  const entries = new Map<string, Entry>();
  // Warn once per stretch over the cap, not on every build and sweep.
  let warnedAllBusy = false;
  // The current generation's slot per account. Held until its build
  // finishes, or until its last waiter leaves without starting one.
  const slots = new Map<string, Slot>();
  const unknownUntil = new Map<string, number>();
  const failures = new Map<string, { retryAt: number; backoffMs: number }>();
  // Bumped by invalidate, so a build that started before it isn't cached.
  const generations = new Map<string, number>();
  const claimTimers = new Set<ReturnType<typeof setTimeout>>();
  let closed = false;

  const shutdownError = (): Error => new Error('TAC instance cache is shut down');

  function remember<V>(map: Map<string, V>, accountSid: string, value: V): void {
    map.delete(accountSid);
    if (map.size >= MAX_REMEMBERED_ACCOUNTS) {
      map.delete(map.keys().next().value as string);
    }
    map.set(accountSid, value);
  }

  function evict(accountSid: string, reason: string): void {
    if (!entries.delete(accountSid)) return;
    if (entries.size <= maxTenants) warnedAllBusy = false;
    log.info({ accountSid, reason }, 'Evicting TAC');
  }

  function lastActive(entry: Entry): number {
    return Math.max(entry.lastUsedAt, entry.tac.lastActiveAt);
  }

  function enforceCap(protectedSid?: string): void {
    if (entries.size <= maxTenants) {
      warnedAllBusy = false;
      return;
    }
    const idle = [...entries]
      .filter(
        ([accountSid, entry]) => accountSid !== protectedSid && entry.claimed && entry.tac.isIdle()
      )
      .sort(([, x], [, y]) => lastActive(x) - lastActive(y));
    for (const [accountSid] of idle) {
      if (entries.size <= maxTenants) break;
      evict(accountSid, 'maxTenants');
    }
    if (entries.size <= maxTenants) {
      warnedAllBusy = false;
    } else if (!warnedAllBusy) {
      warnedAllBusy = true;
      log.warn(
        { size: entries.size, maxTenants },
        'Every cached TAC is busy; holding more than the tenant limit until some go idle'
      );
    }
  }

  function sweep(): void {
    const now = performance.now();
    for (const [accountSid, entry] of entries) {
      if (entry.tac.isIdle() && now - lastActive(entry) >= idleTimeoutMs) {
        evict(accountSid, 'idle');
      }
    }
    enforceCap();
    for (const [accountSid, until] of unknownUntil) {
      if (until <= now) unknownUntil.delete(accountSid);
    }
    for (const [accountSid, failure] of failures) {
      // Kept for one more backoff period so a failure soon after doubles it.
      if (failure.retryAt + failure.backoffMs <= now) failures.delete(accountSid);
    }
  }

  const sweepTimer = setInterval(() => {
    try {
      sweep();
    } catch (error) {
      log.error(errorLogFields(error), 'TAC instance cache sweep failed');
    }
  }, sweepIntervalMs);
  sweepTimer.unref?.();

  const isCurrent = (accountSid: string, generation: number): boolean =>
    (generations.get(accountSid) ?? 0) === generation;

  /** Run a lookup or build, backing the account off if it fails. */
  function guarded<T>(
    accountSid: string,
    generation: number,
    step: Promise<T>,
    backsOff: () => boolean = () => true
  ): Promise<T> {
    return step.catch((error: unknown) => {
      if (!closed && isCurrent(accountSid, generation) && backsOff()) {
        const previous = failures.get(accountSid)?.backoffMs;
        const backoffMs = previous ? Math.min(previous * 2, backoffMaxMs) : backoffInitialMs;
        const waitMs = Math.round(backoffMs * (0.5 + Math.random() / 2));
        remember(failures, accountSid, { retryAt: performance.now() + waitMs, backoffMs });
        log.error(
          { accountSid, waitMs, ...errorLogFields(redactErrorForLog(error)) },
          'TAC build failed'
        );
      }
      throw error;
    });
  }

  async function lookUp(accountSid: string, generation: number): Promise<Lookup | undefined> {
    const result: unknown = await options.getTACConfigurationForAccountSid(accountSid);
    if (closed) throw shutdownError();
    if (result === undefined || result === null) {
      if (isCurrent(accountSid, generation)) {
        remember(unknownUntil, accountSid, performance.now() + unknownAccountTtlMs);
        failures.delete(accountSid);
        log.info({ accountSid }, 'Account is not a tenant');
      }
      return undefined;
    }
    if (
      typeof result !== 'object' ||
      result instanceof TACConfig ||
      typeof (result as { config?: unknown }).config !== 'object' ||
      (result as { config?: unknown }).config === null ||
      Array.isArray((result as { config?: unknown }).config)
    ) {
      throw new TypeError(WRONG_RESULT_SHAPE);
    }

    const { config, context } = result as TACConfigurationResult<unknown>;
    const named = config.accountSid ?? accountSid;
    if (named !== accountSid) {
      throw new Error(
        `Tenant resolver returned a config for ${named} when asked for ${accountSid}`
      );
    }
    return { generation, config, context };
  }

  function closeSlot(accountSid: string, slot: Slot): void {
    if (slots.get(accountSid) === slot) slots.delete(accountSid);
  }

  /** Close a slot no request can still build from: lookup done, no waiters, no build. */
  function closeIfUnused(accountSid: string, slot: Slot): void {
    if (slot.waiters === 0 && !slot.build && slot.lookupDone) closeSlot(accountSid, slot);
  }

  function openSlot(accountSid: string): Slot {
    const generation = generations.get(accountSid) ?? 0;
    // A lookup runs before any signature check, so a forged request can
    // trigger one. Its failure backs the account off only for a trusted
    // caller; otherwise forged traffic could lock out the real tenant.
    const slot: Slot = {
      lookup: guarded(
        accountSid,
        generation,
        lookUp(accountSid, generation),
        () => slot.trusted
      ).finally(() => {
        slot.lookupDone = true;
        closeIfUnused(accountSid, slot);
      }),
      lookupDone: false,
      waiters: 0,
      trusted: false,
    };
    slots.set(accountSid, slot);
    return slot;
  }

  async function build(accountSid: string, lookup: Lookup): Promise<TAC> {
    const tac = await TAC.create({
      config: tenantConfig(accountSid, lookup.config),
      logger: tacLogger.child({ accountSid }),
    });
    tac.enableAccountSidInCallbackUrls();
    await options.configureTACInstance(tac, accountSid, lookup.context as TContext);

    if (closed) throw shutdownError();
    if (!isCurrent(accountSid, lookup.generation)) {
      // Invalidated mid-build: serve the requests already waiting on it, but
      // don't cache it. The next request rebuilds from the resolver.
      return tac;
    }
    failures.delete(accountSid);
    const entry: Entry = { tac, lastUsedAt: performance.now(), claimed: false };
    entries.set(accountSid, entry);
    log.info({ accountSid, size: entries.size }, 'Built TAC');
    enforceCap(accountSid);
    // Its waiters mark it busy (trackActivity) only after their awaits resume,
    // so until the next timer tick another build must not evict it as idle.
    const timer = setTimeout(() => {
      claimTimers.delete(timer);
      entry.claimed = true;
      enforceCap();
    }, 0);
    timer.unref?.();
    claimTimers.add(timer);
    return tac;
  }

  function startBuild(accountSid: string, slot: Slot, lookup: Lookup): Promise<TAC> {
    return guarded(accountSid, lookup.generation, build(accountSid, lookup)).finally(() =>
      closeSlot(accountSid, slot)
    );
  }

  /** Wait on the slot's lookup, check the request against it, then join or start its build. */
  async function joinSlot(
    accountSid: string,
    slot: Slot,
    verify: SignatureCheck | undefined
  ): Promise<TAC | undefined> {
    slot.waiters++;
    if (!verify) slot.trusted = true;
    try {
      const lookup = await slot.lookup;
      if (!lookup) return undefined;
      // Per request, so a forged request can't fail a real one sharing the lookup.
      if (verify) {
        const authToken: unknown = lookup.config.authToken;
        if (typeof authToken !== 'string' || !verify(authToken)) return undefined;
      }
      slot.build ??= startBuild(accountSid, slot, lookup);
      return await slot.build;
    } finally {
      slot.waiters--;
      closeIfUnused(accountSid, slot);
    }
  }

  function getTAC(accountSid: string, verify?: SignatureCheck): Promise<TAC | undefined> {
    if (closed) return Promise.reject(shutdownError());

    const now = performance.now();
    const entry = entries.get(accountSid);
    if (entry) {
      entry.lastUsedAt = now;
      return Promise.resolve(entry.tac);
    }

    const unknown = unknownUntil.get(accountSid);
    if (unknown !== undefined && unknown > now) return Promise.resolve(undefined);

    const failure = failures.get(accountSid);
    if (failure && failure.retryAt > now) {
      return Promise.reject(
        new TACBuildBackoffError(
          `TAC build for ${accountSid} failed recently; backing off for ` +
            `${Math.round(failure.retryAt - now)} ms`
        )
      );
    }

    return joinSlot(accountSid, slots.get(accountSid) ?? openSlot(accountSid), verify);
  }

  function invalidate(accountSid: string): void {
    generations.set(accountSid, (generations.get(accountSid) ?? 0) + 1);
    // Requests already waiting keep the old slot and share its build,
    // which isn't cached.
    slots.delete(accountSid);
    unknownUntil.delete(accountSid);
    failures.delete(accountSid);
    evict(accountSid, 'invalidate');
  }

  async function warm(accountSids: Iterable<string>): Promise<TACInstanceCacheWarmResult> {
    const sids = [...accountSids];
    const settled = await Promise.allSettled(sids.map(accountSid => getTAC(accountSid)));
    const result: TACInstanceCacheWarmResult = { ready: [], unknown: [], failed: [] };
    settled.forEach((outcome, i) => {
      const accountSid = sids[i]!;
      if (outcome.status === 'rejected') {
        result.failed.push({ accountSid, error: outcome.reason });
      } else {
        (outcome.value ? result.ready : result.unknown).push(accountSid);
      }
    });
    return result;
  }

  async function shutdown(): Promise<void> {
    if (closed) return;
    closed = true;
    clearInterval(sweepTimer);
    for (const timer of claimTimers) clearTimeout(timer);
    claimTimers.clear();
    entries.clear();
    slots.clear();
    unknownUntil.clear();
    failures.clear();
    await shutdownAnalytics();
  }

  return {
    getTAC,
    warm,
    invalidate,
    shutdown,
    get size(): number {
      return entries.size;
    },
  };
}
