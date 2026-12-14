#!/usr/bin/env bash
set -Eeuo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
mkdir -p artifacts/screenshots
printf '\n== Arbora Android Manager and session tests ==\n'
node --test apps/android/tests/*.test.cjs
printf '\n== Arbora Android Full Dashboard Tree/settings UI smoke ==\n'
python apps/android/tests/manager_browser_smoke.py
printf '\n== Arbora Android real extension runtime (disposable headed Chromium) ==\n'
if [ -n "${TAB_TREE_CHROMIUM:-}" ]; then
  MANAGER_RUNTIME_RESULTS="${TAB_TREE_ARTIFACTS:-artifacts/screenshots}/manager-runtime" xvfb-run -a -s '-screen 0 1280x1024x24' python apps/android/tests/manager_runtime_smoke.py
else
  echo 'Skipped: TAB_TREE_CHROMIUM is not set; the headed real-extension runtime smoke is opt-in.'
fi
printf '\n== Android package isolation and integrity ==\n'
python apps/android/tests/package_android_test.py
python tools/package_android.py --check
printf '\nArbora Android checks passed.\n'
