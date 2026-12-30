#!/usr/bin/env bash
# The gate: installs dependencies, then runs the type checker, linter and tests.
# It calls the tools directly, so that editing package.json scripts can't weaken it.
set -euo pipefail
cd "$(dirname "$0")/.."

npm ci --ignore-scripts --no-audit --no-fund
node node_modules/typescript/bin/tsc --project tsconfig.json
node node_modules/eslint/bin/eslint.js --config eslint.config.js --max-warnings 0 .
node node_modules/vitest/vitest.mjs run --config vitest.config.ts
