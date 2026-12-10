# Reward campaigns

A sponsor (a Cardano protocol, project or stake pool) funds a campaign with a
reward asset. Rewards are not paid out directly: each allocation is locked in
the contracts-library linear-vesting contract, so participants receive them
gradually between `start_time` and `end_time` and the sponsor's token is not
dumped on day one. The platform charges a fee on every allocation.

## Actors

| Actor | Role |
| --- | --- |
| Sponsor | Funds the campaign, allocates rewards, closes it. A key, or a script credential such as a contracts-library smart wallet (M-of-N). |
| Participant | Beneficiary of one or more allocations. Claims through the vesting contract. |
| Platform | Owns the Settings instance: fee, fee address, minimum claim window, pause switch. |

## Assets

- **Campaign NFT**: one per campaign, minted by the campaign script. Name:
  `blake2b_256(cbor(seed))`, where `seed` is an output reference spent at
  creation. It marks the one genuine campaign UTxO.
- **Reward asset**: one native asset or ada (empty policy id and name),
  fixed per campaign.
- **Settings NFT**: identifies the platform's Settings UTxO (contracts-library
  `settings_typed`).

## Contracts

### `campaign` (this repository)

Multi-validator: the same hash is the NFT policy and the payment credential
of the campaign address.

Parameters: `settings_policy`, `settings_token_name` (the Settings instance)
and `vesting_hash` (the contracts-library linear-vesting script).

Datum (`CampaignDatum`, inline, immutable):

| Field | Meaning |
| --- | --- |
| `sponsor` | Credential that authorizes `Allocate` and `Close`. |
| `reward_policy`, `reward_name` | Reward asset. |
| `start_time`, `end_time` | Vesting schedule of every allocation (POSIX ms). |
| `recovery_time` | After it, the sponsor may recover unclaimed rewards. |
| `max_allocation` | Upper bound for one allocation. |

### Linear vesting (contracts-library)

Used unchanged. Allocations are ordinary vesting UTxOs with
`locker = sponsor`. Participants claim with the library's `Claim`; after
`recovery_time` the sponsor can `Cancel` what is left.

### Settings (contracts-library)

Value: `ProtocolSettings { params: ProtocolParams }` with `pause_protocol`,
`fee_bps`, `fee_address` and `min_claim_window`. Changes go through the
library's propose/apply flow with its apply delay.

## Transactions

### Create

- Spends `seed`; mints exactly one campaign NFT with the derived name.
- One output at the campaign script with the NFT, the budget and an inline
  `CampaignDatum`.
- Requires: protocol not paused; `start_time < end_time`;
  `recovery_time - end_time >= min_claim_window`; `max_allocation > 0`; the
  output holds only ada, the reward asset and the NFT, and no reference script.

### Allocate { allocations }

- Spends the campaign UTxO. Signed or authorized by `sponsor`.
- For allocation *i*, the *i*-th output at the vesting script must:
  - be at the vesting script with no stake credential;
  - carry inline
    `VestingDatum { beneficiary, locker: sponsor, vesting: [reward, amount], start_time, end_time, recovery_time }`
    copied from the campaign;
  - hold exactly `amount` of the reward asset and nothing else, except up to
    5 ada of min-UTxO when the reward is a token.
- The number of vesting outputs equals the number of allocations.
- `fee = total * fee_bps / 10000` (rounded down), paid in the reward asset to
  `fee_address`. Outputs at the campaign script never count towards it.
- Exactly one continuation at the same address, with the NFT, the same datum
  and a reward balance reduced by exactly `total + fee`.
- Requires: protocol not paused; validity range entirely before `end_time`;
  at least one allocation; `0 < amount <= max_allocation` for each.

### Close

- Spends the campaign UTxO and burns its NFT. Authorized by `sponsor`.
- Allowed while paused, so a sponsor can always withdraw an unallocated budget.

### Claim and Cancel

The contracts-library vesting transactions, unchanged.

## Invariants

1. **Allocations are claimable.** Every vesting output has an inline datum and
   `start < end < recovery`. The vesting contract does not check either at lock
   time, and a violation locks the funds forever.
2. **Nothing vests early.** A vesting output holds no value beyond the
   allocated amount other than bounded min-UTxO ada, so the first claim cannot
   sweep a surplus.
3. **Participants get a claim window.** `recovery_time - end_time` is at least
   the platform's `min_claim_window`, so a sponsor cannot recover fully vested
   rewards right after they vest.
4. **The schedule cannot be changed.** Allocations copy the campaign datum, and
   the continuation must carry the same datum.
5. **Budget conservation.** The campaign balance decreases by exactly what is
   allocated plus the fee.
6. **No double satisfaction.** One campaign input per transaction.
7. **Settings are authentic.** The Settings UTxO is found by an NFT whose
   policy is a validator parameter, never by a datum or redeemer.
8. **Pause.** While paused, no campaign can be created or allocate.

## Known limits

- After `recovery_time` the sponsor recovers everything a participant left
  unclaimed. This is the intended expiry and is shown to participants.
- Allocation is trusted to the sponsor: the protocol does not verify
  eligibility. Eligibility (snapshots, Merkle proofs) is off-chain in this
  version.
- contracts-library is a preview release and is not audited.
