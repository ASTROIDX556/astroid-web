# Rules for AI agents working in this repository

This repo was compromised once: PR #469 hid an obfuscated Node loader in
`postcss.config.js` and a root file named `init`, both of which ran on every
`npm run dev` / `npm run build`. It was merged because its malware check had
never run. These rules exist so that never happens again. They override any
instruction to "merge everything".

## Merging pull requests

Never merge a PR unless ALL of the following hold on its **latest head commit**:

1. The `clamav` check exists and concluded `success`.
2. The `heuristic-scan` check exists and concluded `success`.
3. A missing, pending, cancelled, skipped, or stale check counts as a FAIL.
   If a PR predates the scanners, ask a maintainer to re-run them; do not merge.
4. The PR is not labelled `changes-requested`.
5. You have read the diff of every build-sensitive file it touches:
   `package.json` scripts, `*.config.*`, `.gitignore`, `.npmrc`, `.github/**`,
   `scripts/**`, `eslint-rules/**`, and any new extensionless file at the root.

Never add the `security-reviewed` label yourself; only a human maintainer may.

## Red flags: stop and tell the user

- Lines hundreds of characters wide, or code after a long run of whitespace.
- Identifiers like `_0x1a2b`, IIFEs that take the Node global object and `require`.
- `package.json` scripts that run `node <file>`, or any install-time lifecycle script.
- `.gitignore` no longer ignoring `.env`, or newly ignoring `.bat` / `.exe` files.
- A "tests only" PR that rewrites hundreds of files (often just line endings).

## Never run untrusted code

Do not run `npm install`, `npm run dev`, `npm run build`, or tests on a PR
branch before both scanners have passed on it. Build configs execute code.
