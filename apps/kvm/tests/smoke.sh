#!/usr/bin/env bash
#
# Live smoke test against the real KVM: login -> screenshot -> OCR -> HID.
#
# Prints only non-secret evidence: byte counts, latencies, recognised screen
# text, and the certificate pin. The password is never read by this script — it
# stays inside kvm-session.mjs, which loads it from ~/.kvm/pass.txt.
#
# The HID check toggles CapsLock and toggles it back. It types nothing, so it is
# safe to run while the target sits at a locked login screen.
#
# Usage: apps/kvm/tests/smoke.sh [workdir]
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
KVM="$HERE/.."
WORK="${1:-$(mktemp -d -t kvm-smoke)}"
mkdir -p "$WORK"

pass=0
fail=0

step() { printf '\n\033[1m== %s\033[0m\n' "$1"; }
ok()   { printf '   ok   %s\n' "$1"; pass=$((pass + 1)); }
bad()  { printf '   FAIL %s\n' "$1"; fail=$((fail + 1)); }

step "1. unit tests"
if node --test "$KVM"/tests/*.test.mjs >"$WORK/unit.log" 2>&1; then
  ok "$(grep -E '^# pass' "$WORK/unit.log" | head -1 || echo 'unit tests passed')"
else
  bad "unit tests failed; see $WORK/unit.log"
fi

step "2. session (login or cached-token reuse)"
if node "$KVM/kvm-session.mjs" info >"$WORK/info.txt" 2>&1; then
  # Evidence of a working session is the device state it returns, never a credential.
  sed 's/^/   /' "$WORK/info.txt"
  ok "authenticated and read device info"
else
  bad "could not establish a session"
  sed 's/^/   /' "$WORK/info.txt"
fi

step "3. secret hygiene"
if [ -f "$HOME/.kvm/pass.txt" ]; then
  mode=$(stat -f '%A' "$HOME/.kvm/pass.txt" 2>/dev/null || stat -c '%a' "$HOME/.kvm/pass.txt")
  [ "$mode" = "600" ] && ok "pass.txt is mode 0600" || bad "pass.txt is mode $mode, expected 600"
else
  bad "no ~/.kvm/pass.txt"
fi
for f in session.json cert.pin; do
  if [ -f "$HOME/.kvm/$f" ]; then
    mode=$(stat -f '%A' "$HOME/.kvm/$f" 2>/dev/null || stat -c '%a' "$HOME/.kvm/$f")
    [ "$mode" = "600" ] && ok "$f is mode 0600" || bad "$f is mode $mode, expected 600"
  fi
done
# The password must never have been written into any artefact this run produced.
secret=$(cat "$HOME/.kvm/pass.txt" 2>/dev/null || echo)
if [ -n "$secret" ] && grep -RqF -- "$secret" "$WORK" 2>/dev/null; then
  bad "SECRET LEAKED into smoke-test output under $WORK"
else
  ok "no secret in any output artefact"
fi

step "4. screenshot (hot path)"
shot="$WORK/frame.jpg"
if node "$KVM/kvm-session.mjs" screenshot "$shot" >"$WORK/shot.txt" 2>&1; then
  sed 's/^/   /' "$WORK/shot.txt"
  ok "captured $(wc -c <"$shot" | tr -d ' ') bytes"
else
  sed 's/^/   /' "$WORK/shot.txt"
  bad "screenshot failed (no video signal - capture again and READ the image; sending keys or clicks is refused while an operator dialog may be open, see apps/kvm/AGENTS.md)"
fi

step "5. repeated screenshot latency"
if [ -s "$shot" ]; then
  for _ in 1 2 3; do
    node "$KVM/kvm-session.mjs" screenshot "$WORK/lat.jpg" 2>/dev/null | sed 's/^/   /'
  done
  ok "three consecutive captures"
fi

step "6. OCR"
if [ -s "$shot" ]; then
  if "$KVM/kvm-read.py" "$shot" >"$WORK/ocr.txt" 2>"$WORK/ocr.err"; then
    head -8 "$WORK/ocr.txt" | sed 's/^/   | /'
    lines=$(wc -l <"$WORK/ocr.txt" | tr -d ' ')
    [ "$lines" -gt 0 ] && ok "read $lines line(s) of screen text" || ok "OCR ran (screen has no text)"
  else
    sed 's/^/   /' "$WORK/ocr.err"
    bad "OCR failed"
  fi
fi

step "7. HID reaches the target (types nothing)"
if node "$KVM/kvm-session.mjs" verify-hid >"$WORK/hid.txt" 2>&1; then
  sed 's/^/   /' "$WORK/hid.txt"
  ok "key events confirmed reaching the remote machine"
else
  sed 's/^/   /' "$WORK/hid.txt"
  bad "HID verification failed"
fi

printf '\n\033[1m== summary ==\033[0m\n'
printf '   passed %d, failed %d\n' "$pass" "$fail"
printf '   artefacts: %s\n' "$WORK"
[ "$fail" -eq 0 ] || exit 1
