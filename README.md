# Sentry Rewards

Reward campaigns on Cardano that pay out through on-chain vesting.

A sponsor (a project, DAO or stake pool) locks a reward budget in a campaign contract and allocates it to participants. Each allocation becomes a linear-vesting position owned by the participant, who claims the vested part from any CIP-30 wallet. The platform takes a fee on every allocation, collected in the same transaction.

The protocol is specified in [spec/campaign.md](spec/campaign.md). The pitch is in [docs/pitch/sentry-rewards-pitch.pdf](docs/pitch/sentry-rewards-pitch.pdf).

## Preprod deployment

<!-- Filled from deployments/preprod.json -->

| Script | Hash / policy id | Address |
| --- | --- | --- |
| Campaign validator (mint + spend) | `TBD` | `TBD` |
| Linear vesting (contracts-library) | `TBD` | `TBD` |
| Settings (contracts-library) | `TBD` | `TBD` |

Full record, including the Settings seed and the demo campaign transactions: [deployments/preprod.json](deployments/preprod.json).

## How it works

1. **Create.** The sponsor funds a campaign. A one-shot NFT marks the genuine campaign UTxO. The validator checks the terms: start before end, recovery at least the platform's minimum claim window after end, a positive cap per participant.
2. **Allocate.** The sponsor spends the campaign and creates one vesting output per participant with the campaign's schedule. The fee goes to the platform's fee address. The campaign balance must drop by exactly the allocations plus the fee.
3. **Claim.** Participants claim through the contracts-library vesting contract.
4. **Close.** The sponsor burns the NFT and takes back the unallocated budget. After the recovery time the sponsor can also recover what participants left unclaimed.

The contracts-library vesting contract checks nothing when a position is created, so a bad datum or schedule would lock funds forever. The campaign validator is what guarantees that every allocation is claimable, holds exactly the allocated amount and gives the participant the full claim window. The invariants are listed in the spec.

Platform parameters (fee, fee address, minimum claim window, pause switch) live in a contracts-library Settings instance. Changes go through its propose/apply flow with a delay.

## Requirements

- Node.js 22 or later
- [just](https://just.systems) 1.59
- [Aiken](https://aiken-lang.org) 1.1.24
- [Yaci DevKit](https://devkit.yaci.xyz) 0.12 (`npm i -g @bloxbean/yaci-devkit@0.12.0`) and Docker, for the devnet tests
- [gitleaks](https://github.com/gitleaks/gitleaks) 8.19 or later, for the pre-commit hook

## Build and test

```bash
just build    # validator, blueprint, off-chain library, frontend
just test     # validator tests, off-chain unit tests, devnet end-to-end test
```

The end-to-end test starts a Yaci devnet, launches Settings, creates a campaign, checks that an over-cap allocation and an allocation while paused are rejected, allocates, verifies the fee, claims as a participant and closes the campaign. Set `CARDANO_INIT_REQUIRE_DEVNET=1` (CI does) to make it fail instead of skipping when no devnet is available.

## Frontend

```bash
cp frontend/.env.example frontend/.env.local   # set VITE_BLOCKFROST_PROJECT_ID or VITE_DEMETER_API_KEY
just frontend                                   # http://localhost:5173
```

The app reads `deployments/<network>.json` and works with any CIP-30 wallet set to preprod. Sponsors create campaigns, allocate from a list of `address amount` lines and close them. Participants see each allocation, how much has vested, and claim. The Protocol tab shows the Settings parameters and the script addresses.

Vite inlines `VITE_*` variables into the bundle, so the key is visible to anyone who loads the page. Use a separate preprod key with a low quota.

## Command line

The off-chain component has a CLI for every transaction. Secrets go in `off-chain/.env.local` (see `off-chain/.env.example`): `MNEMONIC` always, and `DEMETER_API_KEY` for a public network. With a devnet running (`just -f devnet/Justfile dev`), `INDEXER_URL` in the root `.env` points the CLI at it instead.

```bash
just -f off-chain/Justfile wallet                       # address and balance
just -f off-chain/Justfile settings-init 100 30         # 1% fee, 30-day claim window
just -f off-chain/Justfile create lovelace 100000000 5 10080 43200 20000000
just -f off-chain/Justfile allocate <campaignId> addr_test1...:10000000
just -f off-chain/Justfile rewards                      # my allocations
just -f off-chain/Justfile claim
just -f off-chain/Justfile close <campaignId>
just -f off-chain/Justfile pause                        # platform only
just -f off-chain/Justfile deploy                       # testnet: Settings + demo campaign, writes deployments/
```

Amounts are in lovelace (or token units), times in minutes.

## Layout

```
on-chain/     Aiken validator (validators/campaign.ak) and its tests
off-chain/    MeshJS library and CLI (src/campaign.ts, src/settings.ts)
frontend/     Vite + React web app
devnet/       Yaci DevKit scripts for local runs
blueprint/    CIP-57 blueprint, written by the on-chain build
deployments/  Addresses and policy ids per network
spec/         Protocol specification
docs/pitch/   Pitch deck (HTML source and PDF)
```

## Security

See [SECURITY.md](SECURITY.md). After cloning, enable the secret-scanning pre-commit hook:

```bash
git config core.hooksPath .githooks
```

Secrets go only in `off-chain/.env.local` and `frontend/.env.local`, both gitignored. The root `.env` is committed and holds no secrets. CI scans the full history with gitleaks, audits dependencies, pins actions by commit SHA and requires the devnet test to run.

Everything here targets preprod. The contracts-library is a preview release and is not audited, and neither is this validator.

## Credits

Generated with [cardano-init](https://github.com/input-output-hk/cardano-init) and built on IOG's [contracts-library](https://github.com/input-output-hk/contracts-library) (Apache-2.0): the linear vesting and Settings contracts are used unchanged. Off-chain code uses [MeshJS](https://meshjs.dev).
