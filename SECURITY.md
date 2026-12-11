# Security

## Reporting a vulnerability

Please open a private security advisory on this repository (Security → Report a vulnerability) instead of a public issue.

## What this repository does to stay safe

- **No secrets in git.** Wallet mnemonics and provider keys live only in `off-chain/.env.local` and `frontend/.env.local`, which are gitignored. Every commit is scanned by gitleaks, both in a pre-commit hook and in CI over the full history.
- **Reproducible dependencies.** Lockfiles are committed, CI installs with `npm ci`, and `npm audit` fails the build on high or critical issues in any dependency, dev tools included.
- **Pinned toolchain and actions.** GitHub Actions are pinned by commit SHA; Aiken, just and Yaci DevKit by exact version. CI runs with read-only permissions.
- **No vacuous tests.** CI sets `CARDANO_INIT_REQUIRE_DEVNET=1`, so the devnet end-to-end tests fail instead of silently skipping.
- **Test wallets only.** Everything here targets the preprod testnet. Never reuse a wallet that holds mainnet funds.

## Third-party code

This project builds on [cardano-init](https://github.com/input-output-hk/cardano-init) and [ContractsLibrary](https://github.com/input-output-hk/contracts-library) (Apache-2.0). ContractsLibrary is a preview release and is not audited.

## Dependency overrides

- `off-chain/package.json` and `frontend/package.json` force `undici@6.29.2` under `@connectrpc/connect-node` (pulled in by `@meshsdk/core` → `@meshsdk/provider` → `@utxorpc/sdk`). The version it pins, `undici@5.29.0`, has 15 high-severity advisories (request smuggling, TLS validation bypass, CRLF injection) and drags in a vulnerable `@fastify/busboy`; upstream has no fix yet. This project does not use the UTxO RPC provider, so the override only removes vulnerable code from the install. Drop it once `@meshsdk/core` ships a patched chain.

## Known advisories

- `frontend`: `elliptic` (low, GHSA-848j-6mx2-7j84) via `vite-plugin-node-polyfills`, which provides the browser `crypto` shim Mesh needs. No patched release exists; the only "fix" npm offers is a downgrade to 0.2.0. Development and production audits run in CI and fail on high or critical findings.
