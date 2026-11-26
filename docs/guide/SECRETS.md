# Passwords, login screens and secrets

The rule is that the agent never sees a secret value, and it cannot type one anywhere you did not allow. What the code enforces and what is only a rule are listed separately, because the difference matters.

## Enforced in code

- **The KVM's own password** is read from `~/.kvm/pass.txt`. The loader refuses a file that is not mode 0600. There is no flag or environment variable for it, and errors are scrubbed before they are returned.
- **Typing a secret** is `kvm_type_secret {receipt, ref}`. The `ref` is a name that matches `[A-Za-z0-9][A-Za-z0-9._-]{0,63}`, never a value. The server resolves it on its own side.
- **A secret without a policy is refused.** Each secret needs `<ref>.policy.json`, mode 0600, with a non-empty `requireText` list. The secret is typed only if at least one of those words is visible on the screen at that moment, read by OCR from a fresh frame whose hash matches your receipt. Typing a password into the wrong window fails this check.
- **The value never comes back.** The result is `{sent, ref}`. Screen-change notifications are muted while it types.
- **Every use is logged** to `secret-audit.jsonl` with the time, the ref and the session, and never the value.
- **Input needs a window.** Physical input is closed unless the server was started with `--allow-hid` and a deadline. Receipts are single-use and expire after 30 seconds.
- **Time-based codes:** a stored seed is typed as the current code.

## Only a rule, not code

- **Logging in to the KVM's web page is yours.** An agent may navigate to it and must then ask you to sign in. It may not type the password into the page by any route.
- **No power control.** The client library exposes no power function, and a test asserts that. The unit's ATX header is unwired anyway.
- **Never send input while a dialog may be pending.** This is written guidance. There is no dialog detector.

## Not yet covered

- `kvm_type_secret` does not prove that the focused field is masked. It needs the detector to find a password field. Until then the `requireText` check is the guard.
- A password screen that shows no text (for example an Apple logo and a progress bar) gives OCR nothing. The tool reports brightness and whether the screen is dark or only silent.
- The release plan adds a refusal to `type` into a password-like field. That is planned and not built.

## What to do on a login screen

1. Observe, and read the screen with `kvm_ocr`.
2. Store the password once as a secret with a policy that requires text that only the real prompt shows, for example the user name.
3. Call `kvm_type_secret` with the receipt from that same observation.
4. Read the next frame to confirm the login happened. A click or a typed key being accepted does not prove it.
