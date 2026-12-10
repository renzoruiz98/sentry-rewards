# Security

## Reporting a vulnerability

Please open a private security advisory on this repository (Security → Report a vulnerability) instead of a public issue.

## What this repository does to stay safe

- **No secrets in git.** Wallet mnemonics and provider keys live only in `off-chain/.env.local` and `frontend/.env.local`, which are gitignored. Every commit is scanned by gitleaks, both in a pre-commit hook and in CI over the full history.
- **Reproducible dependencies.** Lockfiles are committed, CI installs with `npm ci`, and `npm audit` fails the build on high or critical issues in production dependencies.
- **Pinned toolchain and actions.** GitHub Actions are pinned by commit SHA; Aiken, just and Yaci DevKit by exact version. CI runs with read-only permissions.
- **No vacuous tests.** CI sets `CARDANO_INIT_REQUIRE_DEVNET=1`, so the devnet end-to-end tests fail instead of silently skipping.
- **Test wallets only.** Everything here targets the preprod testnet. Never reuse a wallet that holds mainnet funds.

## Third-party code

This project builds on [cardano-init](https://github.com/input-output-hk/cardano-init) and [ContractsLibrary](https://github.com/input-output-hk/contracts-library) (Apache-2.0). ContractsLibrary is a preview release and is not audited.
