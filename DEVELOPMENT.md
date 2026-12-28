# Development Guide

This document explains how to develop the Twilio Agent Connect TypeScript SDK.

## Project Structure

```
twilio-agent-connect-typescript/
├── packages/                 # Source code
│   ├── core/                # Orchestrator, channels, API clients, config, types
│   ├── tools/               # Tool system (defineTool, built-in tools)
│   └── server/              # TACServer (Fastify, webhooks, WebSocket)
├── src/
│   └── index.ts             # Root re-export (single entry point)
├── getting_started/         # Getting started guide and examples
│   ├── README.md            # Step-by-step tutorial
│   ├── twilio-setup/        # Setup wizard (npm run setup)
│   └── examples/            # Examples: overview.ts, features/, partners/
├── tests/                   # Vitest test suite
└── package.json             # Package root (published as twilio-agent-connect)
```

## Local Development Workflow

### 1. Initial Setup

```bash
# Clone and install
git clone https://github.com/twilio/twilio-agent-connect-typescript.git
cd twilio-agent-connect-typescript
npm install
```

### 2. Making Changes to Framework

```bash
# Make your changes in packages/
vim packages/core/src/lib/tac.ts

# Test with examples (they run against the SDK source, so no build is needed)
npm run example:getting-started
```

### 3. Dependency Management

The examples (`getting_started/examples/overview.ts` and those in `features/` and `partners/`) have no `package.json`. Their dependencies are root `devDependencies`, and `getting_started/examples/tsconfig.json` maps `twilio-agent-connect` to `src/index.ts`, so `npm run example -- <path>` runs them against the SDK source with no build. SDK changes show up on the next run.

### 4. Development Commands

```bash
# Install dependencies for all packages
npm install

# Build all packages
npm run build

# Clean all build outputs
npm run clean

# Type checking
npm run typecheck

# Linting
npm run lint
npm run lint:fix

# Formatting
npm run format
npm run format:check

# Testing
npm test
npm run test:coverage
npm run e2e   # Live end-to-end suite against real Twilio; setup in e2e/README.md

# Twilio setup wizard (creates Memory Store + Conversation Configuration)
npm run setup

# Run examples
npm run example:getting-started  # OpenAI example (SMS + Voice), runs partners/openai-chat-completions.ts
npm run example -- getting_started/examples/features/knowledge.ts  # Any features/ or partners/ example
npm run example:overview         # Framework-agnostic example (no LLM SDK), runs overview.ts
```

## API Reference Documentation

The API reference site is generated from the TSDoc comments in the source and
published to GitHub Pages on each release. [TypeDoc](https://typedoc.org) builds
the site with the [Material theme](https://github.com/dmnsgn/typedoc-material-theme),
and [`@shipgirl/typedoc-plugin-versions`](https://github.com/shipgirlproject/typedoc-plugin-versions)
adds a version dropdown, publishing each release into its own `docs/<version>/`
folder. The tooling is entirely in the Node/npm ecosystem — no extra runtimes.

TSDoc comments are treated as published documentation — keep them accurate and
tag internal-only public members with `@internal` so they are excluded from the
reference.

```bash
# Generate the API reference site into docs/
npm run docs

# Regenerate on change
npm run docs:watch
```

Open `docs/index.html` (or `docs/stable/`) in a browser to preview. The generated
`docs/` directory is gitignored; CI publishes it to the `gh-pages` branch on
release, preserving previously published version folders so the dropdown keeps
its history.

## Common Issues

### "Cannot find module 'twilio-agent-connect'"

**Solution**: Run examples with `npm run example -- <path>`, which uses `getting_started/examples/tsconfig.json` to map `twilio-agent-connect` to the SDK source. Plain `node` or `tsx` without that tsconfig can't resolve it.

### "Type errors in examples"

**Solution**: Run type checking from the root

```bash
npm run typecheck
```

### "Changes not reflected in examples"

**Solution**: Restart the example. `npm run example` reads the SDK source on startup; the `example:*` scripts use `tsx watch` and restart on their own.

## Best Practices

1. **Keep examples simple and focused**
2. **Document environment variables in .env.example**
3. **Run linting and formatting before commits**
4. **Write tests for new features**

## Publishing

The SDK is published to npm as `twilio-agent-connect` via CI when a GitHub Release is created.

1. Bump the version with `npm version <major|minor|patch>` and open a PR
2. After merging, go to [Releases](https://github.com/twilio/twilio-agent-connect-typescript/releases/new)
3. Create a new tag matching the version (e.g. `v1.2.3`)
4. Click "Generate release notes" for a changelog
5. Publish the release
6. The workflow runs tests (Node 22/24), then waits for `npm` environment approval
7. After approval, the package is published to npm with provenance
