import pino from 'pino';
import { scrubObject, scrubPii } from '../util/log-redaction';

/**
 * Logger type that can be either Pino logger or Fastify's logger
 */
export type Logger = pino.Logger;

const scrubArg = (arg: unknown): unknown => scrubObject(arg);

function scrubLogMethod(this: pino.Logger, args: unknown[], method: pino.LogFn): void {
  return method.apply(this, args.map(scrubArg) as Parameters<pino.LogFn>);
}

interface LoggedRequest {
  method?: string;
  url?: string;
  headers?: Record<string, string | string[] | undefined>;
  host?: string;
  ip?: string;
  socket?: { remotePort?: number };
}

/** The URL's path, decoded and with addresses masked, or `undefined` if it can't be decoded. */
function maskedPath(url: string): string | undefined {
  try {
    return scrubPii(decodeURIComponent(url.split('?')[0] ?? ''));
  } catch {
    return undefined;
  }
}

/** Fastify's default `req` serializer, without the query string and with addresses masked. */
function serializeRequest(req: LoggedRequest): Record<string, unknown> {
  return {
    method: req.method,
    url: maskedPath(req.url ?? ''),
    version: req.headers?.['accept-version'],
    host: req.host,
    remoteAddress: req.ip,
    remotePort: req.socket?.remotePort,
  };
}

const LOG_METHODS = new Set(['trace', 'debug', 'info', 'warn', 'error', 'fatal']);
const scrubbingLoggers = new WeakSet<object>();

/**
 * Wrap a logger so its log calls, and those of its children, are scrubbed
 * the same way as a logger from {@link createLogger}.
 *
 * @internal
 */
export function withScrubbing(logger: Logger): Logger {
  if (scrubbingLoggers.has(logger)) return logger;
  const hooks = (logger as unknown as Record<symbol, pino.LoggerOptions['hooks']>)[
    pino.symbols.hooksSym
  ];
  if (hooks?.logMethod === scrubLogMethod) return logger;
  const wrapped = new Proxy(logger, {
    get(target, prop): unknown {
      const value: unknown = Reflect.get(target, prop, target);
      if (typeof value !== 'function') return value;
      const fn = value as (...args: unknown[]) => unknown;
      if (typeof prop === 'string' && LOG_METHODS.has(prop)) {
        if (!target.isLevelEnabled(prop)) return value;
        return (...args: unknown[]): unknown => fn.apply(target, args.map(scrubArg));
      }
      if (prop === 'child') {
        return (bindings: unknown, ...rest: unknown[]): Logger =>
          withScrubbing(fn.call(target, scrubObject(bindings), ...rest) as Logger);
      }
      return value;
    },
  });
  scrubbingLoggers.add(wrapped);
  return wrapped;
}

/**
 * Wrap a logger so its records, and those of its children, carry `tags`,
 * read when each record is logged. A key the logger is already bound to
 * keeps its bound value.
 *
 * @internal
 */
export function withLogTags(logger: Logger, tags: Readonly<Record<string, unknown>>): Logger {
  let boundKeys: Set<string> | undefined;
  const unboundTags = (target: Logger): Record<string, unknown> | undefined => {
    const keys = Object.keys(tags);
    if (keys.length === 0) return undefined;
    boundKeys ??= new Set(Object.keys(target.bindings()));
    const unbound = keys.filter(key => !boundKeys!.has(key));
    if (unbound.length === 0) return undefined;
    return Object.fromEntries(unbound.map(key => [key, tags[key]]));
  };
  return new Proxy(logger, {
    get(target, prop): unknown {
      const value: unknown = Reflect.get(target, prop, target);
      if (typeof value !== 'function') return value;
      const fn = value as (...args: unknown[]) => unknown;
      if (typeof prop === 'string' && LOG_METHODS.has(prop)) {
        if (!target.isLevelEnabled(prop)) return value;
        return (...args: unknown[]): unknown => {
          const extra = unboundTags(target);
          if (!extra) return fn.apply(target, args);
          const [first, ...rest] = args;
          if (first instanceof Error) return fn.call(target, { ...extra, err: first }, ...rest);
          if (typeof first === 'object' && first !== null) {
            return fn.call(target, { ...extra, ...first }, ...rest);
          }
          return fn.call(target, extra, ...args);
        };
      }
      if (prop === 'child') {
        return (...args: unknown[]): Logger => withLogTags(fn.apply(target, args) as Logger, tags);
      }
      return value;
    },
  });
}

/**
 * Accepted level names, upper-cased, mapped to pino levels: pino's own names
 * plus `WARNING` and `CRITICAL`, the names the Twilio Python SDK documents for
 * the same `TWILIO_LOG_LEVEL` variable.
 */
const LOG_LEVELS: Readonly<Record<string, pino.LevelWithSilent>> = {
  TRACE: 'trace',
  DEBUG: 'debug',
  INFO: 'info',
  WARN: 'warn',
  WARNING: 'warn',
  ERROR: 'error',
  FATAL: 'fatal',
  CRITICAL: 'fatal',
  SILENT: 'silent',
};

const LEVEL_NAMES = 'trace, debug, info, warn (or warning), error, fatal (or critical), silent';

/** `TWILIO_LOG_LEVEL` values already warned about, so each is reported once per process. */
const warnedEnvLevels = new Set<string>();

/**
 * Forget which `TWILIO_LOG_LEVEL` values were warned about, so tests can
 * expect a warning regardless of order.
 *
 * @internal
 */
export function resetLogLevelWarnings(): void {
  warnedEnvLevels.clear();
}

/**
 * Parse a log level name, case-insensitive and ignoring surrounding whitespace.
 *
 * @returns The pino level, or `undefined` if the name isn't one.
 * @internal
 */
export function parseLogLevel(name: string): pino.LevelWithSilent | undefined {
  return LOG_LEVELS[name.trim().toUpperCase()];
}

/**
 * The level set by `TWILIO_LOG_LEVEL`, or `info` when it's unset or empty.
 * The variable is deployment config, so an unrecognized value falls back to
 * `info` with a process warning (code `TAC_INVALID_LOG_LEVEL`, once per value)
 * rather than stopping the app from starting. The setup wizard uses it too.
 *
 * @internal
 */
export function logLevelFromEnv(): pino.LevelWithSilent {
  const fromEnv = process.env.TWILIO_LOG_LEVEL;
  if (!fromEnv?.trim()) return 'info';
  const level = parseLogLevel(fromEnv);
  if (level !== undefined) return level;

  if (!warnedEnvLevels.has(fromEnv)) {
    warnedEnvLevels.add(fromEnv);
    process.emitWarning(
      `TWILIO_LOG_LEVEL="${fromEnv}" is not a log level, so logging falls back to info. Use one of: ${LEVEL_NAMES}.`,
      { code: 'TAC_INVALID_LOG_LEVEL' }
    );
  }
  return 'info';
}

/**
 * The level for a new logger. An explicit level must be valid: a bad one is a
 * bug in the calling code. Otherwise the level comes from `TWILIO_LOG_LEVEL`.
 */
function loggerLevel(explicit: string | undefined): pino.LevelWithSilent {
  if (!explicit?.trim()) return logLevelFromEnv();
  const level = parseLogLevel(explicit);
  if (level === undefined) {
    throw new Error(`Invalid log level "${explicit}". Use one of: ${LEVEL_NAMES}.`);
  }
  return level;
}

/**
 * Create a pino logger that masks phone numbers and email addresses.
 *
 * The level is `options.level` if given, else `TWILIO_LOG_LEVEL`, else `info`.
 * Level names are case-insensitive: pino's names, plus `WARNING` and
 * `CRITICAL` as aliases of `warn` and `fatal`.
 *
 * @throws If `options.level` isn't a level name. An unrecognized
 * `TWILIO_LOG_LEVEL` doesn't throw: the logger uses `info` and a process
 * warning (code `TAC_INVALID_LOG_LEVEL`) names the bad value.
 */
export function createLogger(options?: { level?: string; name?: string }): Logger {
  const level = loggerLevel(options?.level);

  return pino({
    level,
    ...(options?.name && { name: options.name }),
    hooks: { logMethod: scrubLogMethod },
    serializers: { req: serializeRequest },
  });
}
