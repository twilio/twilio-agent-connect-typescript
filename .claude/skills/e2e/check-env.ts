/**
 * Check that the env files have every variable the e2e suite needs.
 *
 * Usage:
 *   npx tsx .claude/skills/e2e/check-env.ts
 *
 * The examples under test read `getting_started/examples/.env` (the agent side);
 * `e2e/.env` has the customer side: its number and its account's credentials.
 * Prints variable names, never their values.
 */

import { existsSync, readFileSync } from 'node:fs';
import { parse } from 'dotenv';

const REPO_ROOT = new URL('../../../', import.meta.url);
const REQUIRED: Record<string, string[]> = {
  'getting_started/examples/.env': [
    'TWILIO_ACCOUNT_SID',
    'TWILIO_AUTH_TOKEN',
    'TWILIO_API_KEY',
    'TWILIO_API_SECRET',
    'TWILIO_PHONE_NUMBER',
    'TWILIO_CONVERSATION_CONFIGURATION_ID',
    'TWILIO_VOICE_PUBLIC_DOMAIN',
  ],
  'e2e/.env': [
    'E2E_CUSTOMER_NUMBER',
    'E2E_CUSTOMER_ACCOUNT_SID',
    'E2E_CUSTOMER_API_KEY',
    'E2E_CUSTOMER_API_SECRET',
  ],
};
const HINTS: Record<string, string> = {
  'getting_started/examples/.env': 'set up the examples first (getting_started/README.md)',
  'e2e/.env': 'copy e2e/.env.example to e2e/.env and fill in the customer side',
};

let failed = false;
for (const [name, required] of Object.entries(REQUIRED)) {
  const file = new URL(name, REPO_ROOT);
  if (!existsSync(file)) {
    console.log(`FAIL ${name} not found: ${HINTS[name]}`);
    failed = true;
    continue;
  }
  const values = parse(readFileSync(file));
  const missing = required.filter(variable => !values[variable]);
  if (missing.length > 0) {
    console.log(`FAIL ${name} is missing: ${missing.join(', ')}`);
    failed = true;
  } else {
    console.log(`OK   ${name} has ${required.join(', ')}`);
  }
}
process.exit(failed ? 1 : 0);
