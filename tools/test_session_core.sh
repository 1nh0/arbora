#!/usr/bin/env bash
# Shared library checks (packages/session-core): bundles up to date, then its tests.
set -Eeuo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
printf '\n== session-core browser bundles are current ==\n'
node tools/build_session_core_browser.cjs --check
printf '\n== session-core tests ==\n'
node --test packages/session-core/tests/*.test.cjs
printf '\nsession-core checks passed.\n'
