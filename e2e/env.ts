/**
 * Environment for the live end-to-end suite.
 *
 * The customer side (its number and the credentials of the account it is on)
 * comes from the shell or `e2e/.env`. The file is read, not loaded into
 * `process.env`, so the examples never inherit it. The shell is captured first
 * so the examples' env file can't supply it.
 *
 * The agent side: the examples run with their own env file, as a user would
 * run them, and the tests read the agent number and credentials from it.
 */

import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { config, parse } from 'dotenv';

export const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

const SHELL_ENV: NodeJS.ProcessEnv = { ...process.env };
const customerFile = new URL('.env', import.meta.url);
const CUSTOMER_ENV: Record<string, string> = existsSync(customerFile)
  ? parse(readFileSync(customerFile))
  : {};

config({ path: new URL('../getting_started/examples/.env', import.meta.url), quiet: true });
// Inherited by the examples, so test traffic isn't reported as real usage.
process.env.TAC_ANALYTICS_DISABLED ??= 'true';

function required(name: string, value: string | undefined): string {
  if (!value) {
    throw new Error(`${name} is not set. See e2e/README.md.`);
  }
  return value;
}

/** A variable of the agent side, from the shell or `getting_started/examples/.env`. */
export function agentVar(name: string): string {
  return required(name, process.env[name]);
}

/** An optional variable of the agent side. */
export function optionalAgentVar(name: string): string | undefined {
  return process.env[name] || undefined;
}

/** A variable of the customer side. One set in the shell wins over `e2e/.env`, as with dotenv. */
export function customerVar(name: string): string {
  return required(name, SHELL_ENV[name] || CUSTOMER_ENV[name]);
}
