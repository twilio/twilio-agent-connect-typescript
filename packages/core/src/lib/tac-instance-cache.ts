import { TAC } from './tac';
import { createLogger, type Logger } from './logger';
import { shutdownAnalytics } from './analytics';
import type { TACConfigInput } from '../types/config';
import { errorLogFields } from '../util/error-log-fields';
import { redactErrorForLog } from '../util/log-redaction';

/**
 * What {@link TACInstanceCacheOptions.getTACConfigurationForAccountSid} returns
 * for a known account.
 *
 * @typeParam TContext - The app's own data for the tenant, passed as-is to
 *   {@link TACInstanceCacheOptions.configureTACInstance}.
 */
export type TACConfigurationResult<TContext> = {
  /**
   * The tenant's TAC configuration. `accountSid` may be left out; it is filled
   * in with the requested Account SID, and a different value is rejected.
   */
  config: Omit<TACConfigInput, 'accountSid'> & { accountSid?: string };
} & (undefined extends TContext ? { context?: TContext } : { context: TContext });

/** Options for {@link createTACInstanceCache}. */
export interface TACInstanceCacheOptions<TContext = undefined> {
  /**
   * Look up a tenant by Account SID. Return `undefined` for an account that is
   * not a tenant; the server then answers its requests with 403. Called once
   * per build, not per request.
   */
  getTACConfigurationForAccountSid: (
    accountSid: string
  ) =>
    | Promise<TACConfigurationResult<TContext> | undefined>
    | TACConfigurationResult<TContext>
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
   * milliseconds, doubling on each further failure up to `max`
   * (default 1 second to 60 seconds). Each wait is randomly shortened by up to
   * half, so tenants that failed together don't all retry at once. A
   * successful build resets it.
   */
  buildRetryBackoffMs?: { initial?: number; max?: number };

  /** How often idle TACs are looked for, in milliseconds (default 60 seconds). */
  sweepIntervalMs?: number;

  /** Logger for the cache. Each TAC gets a child tagged with its `accountSid`. */
  logger?: Logger;
}

/** Outcome of {@link TACInstanceCache.warm}. */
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
   */
  getTAC: (accountSid: string) => Promise<TAC | undefined>;

  /** Build these tenants' TACs now, before their first request. Never rejects. */
  warm: (accountSids: Iterable<string>) => Promise<TACInstanceCacheWarmResult>;

  /**
   * Drop an account's TAC and anything remembered about it (an unknown
   * account, a failed build). The next request rebuilds it from the resolver.
   * The old TAC shuts down once its in-flight work ends. Call this after
   * rotating a tenant's credentials, changing its config, or adding or
   * removing a tenant.
   */
  invalidate: (accountSid: string) => void;

  /** Shut down every TAC and flush analytics. The cache cannot be used after. */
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

// Bounds the memory of unknown accounts and failed builds, which any request
// naming a well-formed Account SID can add to.
const MAX_REMEMBERED_ACCOUNTS = 10_000;

interface Entry {
  tac: TAC;
  lastUsedAt: number;
  /** False until the requests waiting on its build have had a turn to mark it busy. */
  claimed: boolean;
}

interface Build {
  promise: Promise<TAC | undefined>;
}

function requireNumber(name: string, value: number, min: number, integer = false): number {
  if (!Number.isFinite(value) || value < min || (integer && !Number.isInteger(value))) {
    throw new Error(
      `createTACInstanceCache: ${name} must be ${integer ? 'an integer ' : ''}>= ${min}`
    );
  }
  return value;
}

/**
 * Build, cache and evict one TAC per tenant, keyed by Account SID.
 *
 * The app supplies two functions: one that looks a tenant up, and one that
 * wires a built TAC to its agent. The cache handles everything that is easy to
 * get wrong: concurrent first requests share one build, unknown accounts and
 * failed builds are remembered briefly so they can't flood the app's
 * database, and a TAC is never shut down while it has a live call or a
 * request in progress.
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
  const maxTenants = requireNumber(
    'maxTenants',
    options.maxTenants ?? DEFAULTS.maxTenants,
    1,
    true
  );
  const idleTimeoutMs = requireNumber(
    'idleTimeoutMs',
    options.idleTimeoutMs ?? DEFAULTS.idleTimeoutMs,
    1
  );
  const unknownAccountTtlMs = requireNumber(
    'unknownAccountTtlMs',
    options.unknownAccountTtlMs ?? DEFAULTS.unknownAccountTtlMs,
    0
  );
  const backoffInitialMs = requireNumber(
    'buildRetryBackoffMs.initial',
    options.buildRetryBackoffMs?.initial ?? DEFAULTS.backoffInitialMs,
    1
  );
  const backoffMaxMs = requireNumber(
    'buildRetryBackoffMs.max',
    options.buildRetryBackoffMs?.max ?? DEFAULTS.backoffMaxMs,
    backoffInitialMs
  );
  const sweepIntervalMs = requireNumber(
    'sweepIntervalMs',
    options.sweepIntervalMs ?? DEFAULTS.sweepIntervalMs,
    1
  );
  const log = options.logger ?? createLogger({ name: 'tac-instance-cache' });
  const tacLogger = options.logger ?? createLogger({ name: 'tac' });

  const entries = new Map<string, Entry>();
  const builds = new Map<string, Build>();
  const unknownUntil = new Map<string, number>();
  const failures = new Map<string, { retryAt: number; backoffMs: number }>();
  // Bumped by invalidate, so a build that started before it isn't cached.
  const generations = new Map<string, number>();
  const draining = new Set<TAC>();
  const pendingTimers = new Set<ReturnType<typeof setTimeout>>();
  let closed = false;

  const shutdownError = (): Error => new Error('TAC instance cache is shut down');

  function remember<V>(map: Map<string, V>, accountSid: string, value: V): void {
    map.delete(accountSid);
    if (map.size >= MAX_REMEMBERED_ACCOUNTS) {
      map.delete(map.keys().next().value as string);
    }
    map.set(accountSid, value);
  }

  /**
   * Shut a TAC down once it is idle. Checked on the next timer tick rather
   * than now: a request that was just handed this TAC marks itself busy
   * (trackActivity) only after its await resumes.
   */
  function retire(tac: TAC): void {
    draining.add(tac);
    const timer = setTimeout(() => {
      pendingTimers.delete(timer);
      void tac.whenIdle().then(() => {
        if (draining.delete(tac)) {
          tac.shutdown({ flushAnalytics: false });
        }
      });
    }, 0);
    timer.unref?.();
    pendingTimers.add(timer);
  }

  function evict(accountSid: string, reason: string): void {
    const entry = entries.get(accountSid);
    if (!entry) return;
    entries.delete(accountSid);
    log.info({ accountSid, reason }, 'Evicting TAC');
    retire(entry.tac);
  }

  function lastActive(entry: Entry): number {
    return Math.max(entry.lastUsedAt, entry.tac.lastActiveAt);
  }

  function enforceCap(protectedSid?: string): void {
    if (entries.size <= maxTenants) return;
    const idle = [...entries]
      .filter(
        ([accountSid, entry]) => accountSid !== protectedSid && entry.claimed && entry.tac.isIdle()
      )
      .sort(([, x], [, y]) => lastActive(x) - lastActive(y));
    for (const [accountSid] of idle) {
      if (entries.size <= maxTenants) break;
      evict(accountSid, 'maxTenants');
    }
    if (entries.size > maxTenants) {
      log.warn(
        { size: entries.size, maxTenants },
        'Every TAC is busy; holding more than maxTenants until some go idle'
      );
    }
  }

  function sweep(): void {
    const now = Date.now();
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
      if (failure.retryAt + backoffMaxMs <= now) failures.delete(accountSid);
    }
  }

  const sweepTimer = setInterval(sweep, sweepIntervalMs);
  sweepTimer.unref?.();

  async function build(accountSid: string, generation: number): Promise<TAC | undefined> {
    const isCurrent = (): boolean => (generations.get(accountSid) ?? 0) === generation;

    const result = await options.getTACConfigurationForAccountSid(accountSid);
    if (closed) throw shutdownError();
    if (!result) {
      if (isCurrent()) {
        remember(unknownUntil, accountSid, Date.now() + unknownAccountTtlMs);
        failures.delete(accountSid);
      }
      log.info({ accountSid }, 'Account is not a tenant');
      return undefined;
    }

    const configuredSid = result.config.accountSid ?? accountSid;
    if (configuredSid !== accountSid) {
      throw new Error(
        `Config for ${accountSid} has accountSid ${configuredSid}; ` +
          'getTACConfigurationForAccountSid must return the requested account'
      );
    }

    const tac = await TAC.create({
      config: { ...result.config, accountSid },
      logger: tacLogger.child({ accountSid }),
    });
    tac.enableAccountSidInCallbackUrls();
    try {
      await options.configureTACInstance(tac, accountSid, result.context as TContext);
    } catch (error) {
      tac.shutdown({ flushAnalytics: false });
      throw error;
    }

    if (closed) {
      tac.shutdown({ flushAnalytics: false });
      throw shutdownError();
    }
    if (!isCurrent()) {
      // Invalidated mid-build: serve the requests already waiting on it, then
      // let it go. The next request rebuilds from the resolver.
      retire(tac);
      return tac;
    }
    failures.delete(accountSid);
    const entry: Entry = { tac, lastUsedAt: Date.now(), claimed: false };
    entries.set(accountSid, entry);
    log.info({ accountSid, size: entries.size }, 'Built TAC');
    enforceCap(accountSid);
    // Its waiters mark it busy (trackActivity) only after their awaits resume,
    // so until the next timer tick another build must not evict it as idle.
    const timer = setTimeout(() => {
      pendingTimers.delete(timer);
      entry.claimed = true;
      enforceCap();
    }, 0);
    timer.unref?.();
    pendingTimers.add(timer);
    return tac;
  }

  function startBuild(accountSid: string): Promise<TAC | undefined> {
    const generation = generations.get(accountSid) ?? 0;
    const current: Build = {
      promise: build(accountSid, generation)
        .catch((error: unknown) => {
          if (!closed && (generations.get(accountSid) ?? 0) === generation) {
            const previous = failures.get(accountSid)?.backoffMs;
            const backoffMs = previous ? Math.min(previous * 2, backoffMaxMs) : backoffInitialMs;
            const waitMs = Math.round(backoffMs * (0.5 + Math.random() / 2));
            remember(failures, accountSid, { retryAt: Date.now() + waitMs, backoffMs });
            log.error(
              { accountSid, waitMs, ...errorLogFields(redactErrorForLog(error)) },
              'TAC build failed'
            );
          }
          throw error;
        })
        .finally(() => {
          if (builds.get(accountSid) === current) builds.delete(accountSid);
        }),
    };
    builds.set(accountSid, current);
    return current.promise;
  }

  function getTAC(accountSid: string): Promise<TAC | undefined> {
    if (closed) return Promise.reject(shutdownError());

    const entry = entries.get(accountSid);
    if (entry) {
      entry.lastUsedAt = Date.now();
      return Promise.resolve(entry.tac);
    }

    const inFlight = builds.get(accountSid);
    if (inFlight) return inFlight.promise;

    const now = Date.now();
    const unknown = unknownUntil.get(accountSid);
    if (unknown !== undefined && unknown > now) return Promise.resolve(undefined);

    const failure = failures.get(accountSid);
    if (failure && failure.retryAt > now) {
      return Promise.reject(
        new Error(
          `TAC build for ${accountSid} failed recently; backing off for ` +
            `${failure.retryAt - now} ms`
        )
      );
    }

    return startBuild(accountSid);
  }

  function invalidate(accountSid: string): void {
    generations.set(accountSid, (generations.get(accountSid) ?? 0) + 1);
    builds.delete(accountSid);
    unknownUntil.delete(accountSid);
    failures.delete(accountSid);
    evict(accountSid, 'invalidate');
  }

  async function warm(accountSids: Iterable<string>): Promise<TACInstanceCacheWarmResult> {
    const result: TACInstanceCacheWarmResult = { ready: [], unknown: [], failed: [] };
    await Promise.all(
      [...accountSids].map(async accountSid => {
        try {
          const tac = await getTAC(accountSid);
          (tac ? result.ready : result.unknown).push(accountSid);
        } catch (error) {
          result.failed.push({ accountSid, error });
        }
      })
    );
    return result;
  }

  async function shutdown(): Promise<void> {
    if (closed) return;
    closed = true;
    clearInterval(sweepTimer);
    for (const timer of pendingTimers) clearTimeout(timer);
    pendingTimers.clear();
    for (const { tac } of entries.values()) tac.shutdown({ flushAnalytics: false });
    for (const tac of draining) tac.shutdown({ flushAnalytics: false });
    entries.clear();
    draining.clear();
    builds.clear();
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
