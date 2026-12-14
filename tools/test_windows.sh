#!/usr/bin/env bash
# Windows app checks (apps/windows). Run from anywhere.
set -Eeuo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

# One full suite per machine: every run shares the disposable-profile root and the CPU.
# The lock is a directory (mkdir is atomic) holding the owner's PID and start time.
case "$(uname -s)" in
  MINGW*|MSYS*|CYGWIN*) LOCK_ROOT=/c/Common/repository/profiles ;;
  *) LOCK_ROOT="${TMPDIR:-/tmp}" ;;
esac
LOCK="${ARBORA_SUITE_LOCK:-$LOCK_ROOT/.arbora-suite.lock}"
LOCK_WAIT="${ARBORA_SUITE_LOCK_WAIT:-900}"
mkdir -p "$(dirname "$LOCK")"
own_pid() { if [ -r /proc/$$/winpid ]; then cat /proc/$$/winpid; else echo $$; fi; }
pid_alive() {
  case "$1" in ''|*[!0-9]*) return 1 ;; esac
  if [ -r /proc/$$/winpid ]; then
    tasklist //FI "PID eq $1" //NH 2>/dev/null | grep -q " $1 "
  else
    kill -0 "$1" 2>/dev/null
  fi
}
PID="$(own_pid)"
locked=0
release_lock() {
  if [ "$locked" -eq 1 ] && [ "$(cat "$LOCK/pid" 2>/dev/null)" = "$PID" ]; then rm -rf "$LOCK"; fi
  locked=0
}
trap release_lock EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
waited=0
announced=0
while :; do
  if mkdir "$LOCK" 2>/dev/null; then
    printf '%s\n' "$PID" > "$LOCK/pid"
    date -u +%Y-%m-%dT%H:%M:%SZ > "$LOCK/since"
    locked=1
    echo "Acquired the Arbora test suite lock ($LOCK, pid $PID)."
    break
  fi
  holder="$(cat "$LOCK/pid" 2>/dev/null || true)"
  since="$(cat "$LOCK/since" 2>/dev/null || echo unknown)"
  # A lock without a pid file is still being written; a pid that no longer runs is stale.
  if [ -z "$holder" ] && [ -d "$LOCK" ] && [ -n "$(find "$LOCK" -maxdepth 0 -mmin +1 2>/dev/null)" ]; then
    holder=none
  fi
  if [ -n "$holder" ] && ! pid_alive "$holder"; then
    stale="$LOCK.stale.$PID"
    if mv "$LOCK" "$stale" 2>/dev/null; then
      if [ "$(cat "$stale/pid" 2>/dev/null || echo none)" = "$holder" ]; then
        echo "Taking over a stale Arbora test suite lock (pid $holder, since $since)."
        rm -rf "$stale"
      elif [ ! -e "$LOCK" ]; then
        mv "$stale" "$LOCK" 2>/dev/null || true
      fi
    fi
    continue
  fi
  if [ "$waited" -ge "$LOCK_WAIT" ]; then
    echo "another Arbora test suite is running (pid ${holder:-unknown}, since $since)" >&2
    exit 75
  fi
  if [ "$announced" -eq 0 ]; then
    echo "Waiting up to ${LOCK_WAIT} s: another Arbora test suite is running (pid ${holder:-unknown}, since $since)."
    announced=1
  fi
  sleep 5
  waited=$((waited + 5))
done
mkdir -p artifacts/test-results
printf '\n== Arbora Windows tests ==\n'
mapfile -t TESTS < <(find apps/windows/tests -name '*.test.cjs' | sort)
NODE_TESTS=()
BROWSER_TESTS=()
for test in "${TESTS[@]}"; do
  case "$test" in
    apps/windows/tests/e2e/*) BROWSER_TESTS+=("$test") ;;
    *) NODE_TESTS+=("$test") ;;
  esac
done

status=0
if [ "${#TESTS[@]}" -eq 0 ]; then echo 'No Windows tests yet.'; fi
if [ "${#NODE_TESTS[@]}" -gt 0 ]; then node --test --test-reporter=tap "${NODE_TESTS[@]}" || status=$?; fi
if [ "${#BROWSER_TESTS[@]}" -gt 0 ]; then node apps/windows/tests/e2e/run.cjs "${BROWSER_TESTS[@]}" || status=$?; fi
if [ "$status" -ne 0 ]; then exit "$status"; fi
printf '\nArbora Windows checks passed.\n'
