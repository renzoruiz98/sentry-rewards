use aiken/cbor
use aiken/collection/dict
use aiken/collection/list
use aiken/crypto.{ScriptHash, blake2b_256}
use aiken/interval.{is_entirely_before}
use aiken/interval as iv
use campaign/types.{
  Allocate, Allocation, Burn, CampaignDatum, Close, Create, MintRedeemer,
  SpendRedeemer,
}
use cardano/address.{Address, Script, VerificationKey}
use cardano/assets.{AssetName, Assets, PolicyId}
use cardano/transaction.{
  DatumHash, InlineDatum, Input, NoDatum, Output, OutputReference, Transaction,
  find_input,
}
use contracts_library/authorization.{is_authorized}
use contracts_library/vesting/types.{VestedAsset, VestingDatum} as vesting
use helpers.{
  ada_campaign, alice, allocate_tx, allocations, attacker_key, bob, budget,
  campaign_hash, campaign_input, campaign_output, close_tx, create_tx, day,
  fee_output, nft_name, out_ref, params, reward, seed, settings_input,
  settings_policy as test_settings_policy,
  settings_token_name as test_settings_token_name, sponsor_key, start,
  token_campaign, vesting_hash as test_vesting_hash, vesting_output,
  wallet_input,
}
use protocol_settings as ps
use protocol_settings.{ProtocolParams}

/// Ada locked next to a token reward to meet the min-UTxO rule. Anything above
/// it would be claimable at once instead of vesting, so it is capped.
const max_min_ada = 5_000_000

/// Reward campaigns that pay out through contracts-library linear vesting.
///
/// One script is both the campaign NFT policy and the address that holds the
/// campaign budget. `vesting_hash` is the contracts-library linear-vesting
/// script; allocations are locked there and claimed with the library's own
/// transactions.
validator campaign(
  settings_policy: PolicyId,
  settings_token_name: AssetName,
  vesting_hash: ScriptHash,
) {
  mint(redeemer: MintRedeemer, own_policy: PolicyId, tx: Transaction) {
    when redeemer is {
      Create { seed } -> {
        let params = protocol_settings.read(
          tx,
          settings_policy,
          settings_token_name,
        )
        expect !params.pause_protocol
        expect Some(_) = find_input(tx.inputs, seed)
        let nft_name = blake2b_256(cbor.serialise(seed))
        expect [Pair(name, 1)] = tx.mint
          |> assets.tokens(own_policy)
          |> dict.to_pairs
        expect name == nft_name
        expect [output] = list.filter(
          tx.outputs,
          fn(o) { o.address.payment_credential == Script(own_policy) },
        )
        expect InlineDatum(raw) = output.datum
        expect datum: CampaignDatum = raw
        and {
          (assets.quantity_of(output.value, own_policy, nft_name) == 1)?,
          holds_only(output, datum, own_policy)?,
          valid_terms(datum, params)?,
        }
      }
      Burn ->
        tx.mint
          |> assets.tokens(own_policy)
          |> dict.values
          |> list.all(fn(q) { q < 0 })
    }
  }

  spend(
    datum: Option<CampaignDatum>,
    redeemer: SpendRedeemer,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(datum) = datum
    expect Some(own_input) = find_input(tx.inputs, own_ref)
    expect Script(own_hash) = own_input.output.address.payment_credential
    expect [Pair(nft_name, 1)] = own_input.output.value
      |> assets.tokens(own_hash)
      |> dict.to_pairs
    // One campaign per transaction: outputs are matched to this input alone.
    expect
      1 == list.count(
        tx.inputs,
        fn(i) { i.output.address.payment_credential == Script(own_hash) },
      )
    expect is_authorized(datum.sponsor, tx.extra_signatories, tx.withdrawals)
    when redeemer is {
      Allocate { allocations } -> {
        let params = protocol_settings.read(
          tx,
          settings_policy,
          settings_token_name,
        )
        let total = sum_amounts(allocations)
        let fee = total * params.fee_bps / 10_000
        and {
          (!params.pause_protocol)?,
          is_entirely_before(tx.validity_range, datum.end_time)?,
          (allocations != [])?,
          list.all(
            allocations,
            fn(a) { a.amount > 0 && a.amount <= datum.max_allocation },
          )?,
          vesting_outputs_match(tx.outputs, allocations, datum, vesting_hash)?,
          fee_paid(tx.outputs, params, datum, own_hash, fee)?,
          continues(
            tx.outputs,
            own_input,
            datum,
            own_hash,
            nft_name,
            total + fee,
          )?,
        }
      }
      Close -> assets.quantity_of(tx.mint, own_hash, nft_name) == -1
    }
  }

  else(_) {
    fail
  }
}

fn valid_terms(datum: CampaignDatum, params: ProtocolParams) -> Bool {
  and {
    (datum.start_time < datum.end_time)?,
    (datum.recovery_time - datum.end_time >= params.min_claim_window)?,
    (datum.max_allocation > 0)?,
  }
}

fn is_ada(datum: CampaignDatum) -> Bool {
  datum.reward_policy == assets.ada_policy_id
}

/// No reference script, and no asset other than ada, the reward and the
/// campaign NFT policy.
fn holds_only(
  output: Output,
  datum: CampaignDatum,
  own_policy: PolicyId,
) -> Bool {
  output.reference_script == None && list.all(
    assets.flatten(output.value),
    fn(entry) {
      let (policy, name, _) = entry
      or {
        policy == assets.ada_policy_id,
        policy == own_policy,
        policy == datum.reward_policy && name == datum.reward_name,
      }
    },
  )
}

fn reward_of(value: Assets, datum: CampaignDatum) -> Int {
  assets.quantity_of(value, datum.reward_policy, datum.reward_name)
}

fn sum_amounts(allocations: List<Allocation>) -> Int {
  list.foldl(allocations, 0, fn(a, acc) { acc + a.amount })
}

/// The vesting outputs of the transaction are exactly the allocations, in
/// order. Each one is enterprise-addressed at the vesting script, carries the
/// campaign schedule inline (an inline datum and `start < end < recovery` are
/// what the vesting validator needs for the funds to be claimable at all), and
/// holds the allocated amount and nothing the beneficiary could take early.
fn vesting_outputs_match(
  outputs: List<Output>,
  allocations: List<Allocation>,
  datum: CampaignDatum,
  vesting_hash: ScriptHash,
) -> Bool {
  let vesting_outputs = list.filter(
    outputs,
    fn(o) { o.address.payment_credential == Script(vesting_hash) },
  )
  list.length(vesting_outputs) == list.length(allocations) && list.all(
    list.zip(vesting_outputs, allocations),
    fn(pair) {
      let (output, allocation) = pair
      let expected: Data = VestingDatum {
        beneficiary: allocation.beneficiary,
        locker: datum.sponsor,
        vesting: [
          VestedAsset {
            policy: datum.reward_policy,
            name: datum.reward_name,
            total: allocation.amount,
          },
        ],
        start_time: datum.start_time,
        end_time: datum.end_time,
        recovery_time: datum.recovery_time,
      }
      let lovelace = assets.lovelace_of(output.value)
      and {
        (output.address == Address(Script(vesting_hash), None))?,
        (output.datum == InlineDatum(expected))?,
        (output.reference_script == None)?,
        list.length(assets.flatten(output.value)) == if is_ada(datum) {
          1
        } else {
          2
        },
        reward_of(output.value, datum) == allocation.amount,
        is_ada(datum) || lovelace <= max_min_ada,
      }
    },
  )
}

/// The fee reaches the fee address in the reward asset. Outputs at the campaign
/// script never count, so a misconfigured fee address cannot let the
/// continuation pay the fee to itself.
fn fee_paid(
  outputs: List<Output>,
  params: ProtocolParams,
  datum: CampaignDatum,
  own_hash: ScriptHash,
  fee: Int,
) -> Bool {
  if fee == 0 {
    True
  } else {
    let paid = outputs
      |> list.filter(
          fn(o) {
            o.address == params.fee_address && o.address.payment_credential != Script(
              own_hash,
            )
          },
        )
      |> list.foldl(0, fn(o, acc) { acc + reward_of(o.value, datum) })
    paid >= fee
  }
}

/// Exactly one continuation at the same address, with the NFT, the same datum,
/// and the budget reduced by exactly what was allocated plus the fee.
fn continues(
  outputs: List<Output>,
  own_input: Input,
  datum: CampaignDatum,
  own_hash: ScriptHash,
  nft_name: AssetName,
  spent: Int,
) -> Bool {
  expect [output] = list.filter(
    outputs,
    fn(o) { o.address == own_input.output.address },
  )
  and {
    (output.datum == own_input.output.datum)?,
    (assets.quantity_of(output.value, own_hash, nft_name) == 1)?,
    holds_only(output, datum, own_hash)?,
    (reward_of(output.value, datum) == reward_of(own_input.output.value, datum) - spent)?,
  }
}

// --------------------------------- TESTS --------------------------------------

fn allocate(tx: Transaction, datum: CampaignDatum, allocs: List<Allocation>) {
  campaign.spend(
    test_settings_policy,
    test_settings_token_name,
    test_vesting_hash,
    Some(datum),
    Allocate { allocations: allocs },
    out_ref(0),
    tx,
  )
}

fn close(tx: Transaction, datum: CampaignDatum) {
  campaign.spend(
    test_settings_policy,
    test_settings_token_name,
    test_vesting_hash,
    Some(datum),
    Close,
    out_ref(0),
    tx,
  )
}

fn create(tx: Transaction, s: OutputReference) {
  campaign.mint(
    test_settings_policy,
    test_settings_token_name,
    test_vesting_hash,
    Create { seed: s },
    campaign_hash,
    tx,
  )
}

fn burn(tx: Transaction) {
  campaign.mint(
    test_settings_policy,
    test_settings_token_name,
    test_vesting_hash,
    Burn,
    campaign_hash,
    tx,
  )
}

fn with_params(tx: Transaction, p: ProtocolParams) -> Transaction {
  Transaction { ..tx, reference_inputs: [settings_input(p)] }
}

fn with_outputs(tx: Transaction, outputs: List<Output>) -> Transaction {
  Transaction { ..tx, outputs }
}

/// Allocation outputs for the default allocations, with one replaced.
fn alloc_outputs(datum: CampaignDatum, first: Output) -> List<Output> {
  [
    first,
    vesting_output(datum, Allocation(VerificationKey(bob), 300_000)),
    fee_output(datum, 8_000),
    campaign_output(datum, budget - 808_000),
  ]
}

fn first_vesting(datum: CampaignDatum) -> Output {
  vesting_output(datum, Allocation(VerificationKey(alice), 500_000))
}

// Allocate: happy paths

test allocate_token_reward() {
  allocate(allocate_tx(token_campaign()), token_campaign(), allocations())
}

test allocate_ada_reward() {
  allocate(allocate_tx(ada_campaign()), ada_campaign(), allocations())
}

test allocate_with_script_sponsor() {
  let datum = CampaignDatum { ..token_campaign(), sponsor: Script(#"5a5a") }
  let tx = Transaction {
    ..allocate_tx(datum),
    extra_signatories: [],
    withdrawals: [Pair(Script(#"5a5a"), 0)],
  }
  allocate(tx, datum, allocations())
}

test allocate_without_fee() {
  let datum = token_campaign()
  let tx = allocate_tx(datum)
    |> with_params(ps.ProtocolParams { ..params(), fee_bps: 0 })
    |> with_outputs(
        [
          first_vesting(datum),
          vesting_output(datum, Allocation(VerificationKey(bob), 300_000)),
          campaign_output(datum, budget - 800_000),
        ],
      )
  allocate(tx, datum, allocations())
}

// Allocate: authorization and protocol state

test allocate_fails_when_paused() fail {
  let datum = token_campaign()
  allocate(
    allocate_tx(datum)
      |> with_params(ps.ProtocolParams { ..params(), pause_protocol: True }),
    datum,
    allocations(),
  )
}

test allocate_fails_without_settings() fail {
  let datum = token_campaign()
  allocate(
    Transaction { ..allocate_tx(datum), reference_inputs: [] },
    datum,
    allocations(),
  )
}

test allocate_fails_without_sponsor() fail {
  let datum = token_campaign()
  allocate(
    Transaction { ..allocate_tx(datum), extra_signatories: [attacker_key] },
    datum,
    allocations(),
  )
}

test allocate_fails_after_end() fail {
  let datum = token_campaign()
  allocate(
    Transaction {
      ..allocate_tx(datum),
      validity_range: iv.between(start, datum.end_time + 1),
    },
    datum,
    allocations(),
  )
}

test allocate_fails_with_unbounded_validity() fail {
  let datum = token_campaign()
  allocate(
    Transaction { ..allocate_tx(datum), validity_range: iv.everything },
    datum,
    allocations(),
  )
}

// Allocate: amounts

test allocate_fails_over_max() fail {
  let datum = CampaignDatum { ..token_campaign(), max_allocation: 400_000 }
  allocate(allocate_tx(datum), datum, allocations())
}

test allocate_fails_with_zero_amount() fail {
  let datum = token_campaign()
  let allocs = [Allocation(VerificationKey(alice), 0)]
  let tx = allocate_tx(datum)
    |> with_outputs(
        [
          vesting_output(datum, Allocation(VerificationKey(alice), 0)),
          campaign_output(datum, budget),
        ],
      )
  allocate(tx, datum, allocs)
}

test allocate_fails_with_no_allocations() fail {
  let datum = token_campaign()
  allocate(
    allocate_tx(datum) |> with_outputs([campaign_output(datum, budget)]),
    datum,
    [],
  )
}

// Allocate: vesting outputs

test allocate_fails_with_missing_vesting_output() fail {
  let datum = token_campaign()
  allocate(
    allocate_tx(datum)
      |> with_outputs(
          [
            first_vesting(datum),
            fee_output(datum, 8_000),
            campaign_output(datum, budget - 808_000),
          ],
        ),
    datum,
    allocations(),
  )
}

test allocate_fails_with_swapped_order() fail {
  let datum = token_campaign()
  allocate(
    allocate_tx(datum),
    datum,
    [
      Allocation(VerificationKey(bob), 300_000),
      Allocation(VerificationKey(alice), 500_000),
    ],
  )
}

test allocate_fails_with_datum_hash() fail {
  // A hashed datum makes the vesting UTxO unclaimable forever.
  let datum = token_campaign()
  let o = Output { ..first_vesting(datum), datum: DatumHash(#"00") }
  allocate(
    allocate_tx(datum) |> with_outputs(alloc_outputs(datum, o)),
    datum,
    allocations(),
  )
}

test allocate_fails_with_wrong_beneficiary() fail {
  let datum = token_campaign()
  let o = vesting_output(
    datum,
    Allocation(VerificationKey(attacker_key), 500_000),
  )
  allocate(
    allocate_tx(datum) |> with_outputs(alloc_outputs(datum, o)),
    datum,
    allocations(),
  )
}

test allocate_fails_with_early_recovery() fail {
  // The sponsor shortens the claim window to take rewards back sooner.
  let datum = token_campaign()
  let o = vesting_output(
    CampaignDatum { ..datum, recovery_time: datum.end_time + 1 },
    Allocation(VerificationKey(alice), 500_000),
  )
  allocate(
    allocate_tx(datum) |> with_outputs(alloc_outputs(datum, o)),
    datum,
    allocations(),
  )
}

test allocate_fails_with_inverted_schedule() fail {
  // start >= end locks the funds forever in the vesting contract.
  let datum = token_campaign()
  let o = vesting_output(
    CampaignDatum { ..datum, start_time: datum.end_time },
    Allocation(VerificationKey(alice), 500_000),
  )
  allocate(
    allocate_tx(datum) |> with_outputs(alloc_outputs(datum, o)),
    datum,
    allocations(),
  )
}

test allocate_fails_with_foreign_locker() fail {
  let datum = token_campaign()
  let o = vesting_output(
    CampaignDatum { ..datum, sponsor: VerificationKey(attacker_key) },
    Allocation(VerificationKey(alice), 500_000),
  )
  allocate(
    allocate_tx(datum) |> with_outputs(alloc_outputs(datum, o)),
    datum,
    allocations(),
  )
}

test allocate_fails_with_less_than_allocated() fail {
  let datum = token_campaign()
  let o = Output { ..first_vesting(datum), value: reward(datum, 400_000) }
  allocate(
    allocate_tx(datum) |> with_outputs(alloc_outputs(datum, o)),
    datum,
    allocations(),
  )
}

test allocate_fails_with_extra_reward() fail {
  // Surplus above the vested total is claimable immediately.
  let datum = token_campaign()
  let o = Output { ..first_vesting(datum), value: reward(datum, 600_000) }
  allocate(
    allocate_tx(datum) |> with_outputs(alloc_outputs(datum, o)),
    datum,
    allocations(),
  )
}

test allocate_fails_with_extra_ada() fail {
  let datum = token_campaign()
  let o = Output {
    ..first_vesting(datum),
    value: assets.add(reward(datum, 500_000), "", "", 10_000_000),
  }
  allocate(
    allocate_tx(datum) |> with_outputs(alloc_outputs(datum, o)),
    datum,
    allocations(),
  )
}

test allocate_fails_with_foreign_token() fail {
  let datum = token_campaign()
  let o = Output {
    ..first_vesting(datum),
    value: assets.add(reward(datum, 500_000), #"99", "junk", 1),
  }
  allocate(
    allocate_tx(datum) |> with_outputs(alloc_outputs(datum, o)),
    datum,
    allocations(),
  )
}

test allocate_fails_with_stake_credential() fail {
  let datum = token_campaign()
  let base = first_vesting(datum)
  let o = Output {
    ..base,
    address: address.from_script(test_vesting_hash)
      |> address.with_delegation_key(attacker_key),
  }
  allocate(
    allocate_tx(datum) |> with_outputs(alloc_outputs(datum, o)),
    datum,
    allocations(),
  )
}

// Allocate: fee

test allocate_fails_with_fee_underpaid() fail {
  let datum = token_campaign()
  allocate(
    allocate_tx(datum)
      |> with_outputs(
          [
            first_vesting(datum),
            vesting_output(datum, Allocation(VerificationKey(bob), 300_000)),
            fee_output(datum, 7_999),
            campaign_output(datum, budget - 807_999),
          ],
        ),
    datum,
    allocations(),
  )
}

test allocate_fails_with_fee_in_wrong_asset() fail {
  let datum = token_campaign()
  let fee_in_ada = Output {
    ..fee_output(datum, 0),
    value: assets.from_lovelace(8_000),
  }
  allocate(
    allocate_tx(datum)
      |> with_outputs(
          [
            first_vesting(datum),
            vesting_output(datum, Allocation(VerificationKey(bob), 300_000)),
            fee_in_ada,
            campaign_output(datum, budget - 800_000),
          ],
        ),
    datum,
    allocations(),
  )
}

test allocate_fails_when_fee_address_is_the_campaign() fail {
  // Misconfigured Settings: the continuation must not count as the fee.
  let datum = token_campaign()
  let p = ps.ProtocolParams {
    ..params(),
    fee_address: helpers.campaign_address(),
  }
  allocate(
    allocate_tx(datum)
      |> with_params(p)
      |> with_outputs(
          [
            first_vesting(datum),
            vesting_output(datum, Allocation(VerificationKey(bob), 300_000)),
            campaign_output(datum, budget - 800_000),
          ],
        ),
    datum,
    allocations(),
  )
}

// Allocate: continuation

test allocate_fails_when_budget_leaks() fail {
  let datum = token_campaign()
  allocate(
    allocate_tx(datum)
      |> with_outputs(
          alloc_outputs(datum, first_vesting(datum))
            |> list.map(
                fn(o) {
                  if o.address == helpers.campaign_address() {
                    campaign_output(datum, budget - 900_000)
                  } else {
                    o
                  }
                },
              ),
        ),
    datum,
    allocations(),
  )
}

test allocate_fails_when_terms_change() fail {
  let datum = token_campaign()
  let changed = CampaignDatum { ..datum, max_allocation: 9_999_999 }
  allocate(
    allocate_tx(datum)
      |> with_outputs(
          [
            first_vesting(datum),
            vesting_output(datum, Allocation(VerificationKey(bob), 300_000)),
            fee_output(datum, 8_000),
            campaign_output(changed, budget - 808_000),
          ],
        ),
    datum,
    allocations(),
  )
}

test allocate_fails_without_nft_in_continuation() fail {
  let datum = token_campaign()
  let cont = Output {
    ..campaign_output(datum, budget - 808_000),
    value: reward(datum, budget - 808_000),
  }
  allocate(
    allocate_tx(datum)
      |> with_outputs(
          [
            first_vesting(datum),
            vesting_output(datum, Allocation(VerificationKey(bob), 300_000)),
            fee_output(datum, 8_000),
            cont,
          ],
        ),
    datum,
    allocations(),
  )
}

test allocate_fails_with_two_campaign_inputs() fail {
  // Double satisfaction: one set of outputs must not settle two campaigns.
  let datum = token_campaign()
  let tx = allocate_tx(datum)
  let other = Input { ..campaign_input(datum), output_reference: out_ref(5) }
  allocate(
    Transaction { ..tx, inputs: [other, ..tx.inputs] },
    datum,
    allocations(),
  )
}

// Close

test close_by_sponsor() {
  let datum = token_campaign()
  let tx = close_tx(datum)
  close(tx, datum) && burn(tx)
}

test close_works_while_paused() {
  let datum = token_campaign()
  close(
    close_tx(datum)
      |> with_params(ps.ProtocolParams { ..params(), pause_protocol: True }),
    datum,
  )
}

test close_fails_without_sponsor() fail {
  let datum = token_campaign()
  close(
    Transaction { ..close_tx(datum), extra_signatories: [attacker_key] },
    datum,
  )
}

test close_fails_without_burn() fail {
  let datum = token_campaign()
  close(Transaction { ..close_tx(datum), mint: assets.zero }, datum)
}

test burn_fails_when_minting() fail {
  burn(
    Transaction {
      ..close_tx(token_campaign()),
      mint: assets.from_asset(campaign_hash, "x", 1),
    },
  )
}

// Create

test create_campaign() {
  create(create_tx(token_campaign()), seed())
}

test create_fails_without_seed() fail {
  let tx = create_tx(token_campaign())
  create(Transaction { ..tx, inputs: [wallet_input(1, sponsor_key)] }, seed())
}

test create_fails_with_other_seed() fail {
  // The name must be derived from the seed actually named.
  let tx = create_tx(token_campaign())
  create(
    Transaction { ..tx, inputs: [wallet_input(1, sponsor_key), ..tx.inputs] },
    out_ref(1),
  )
}

test create_fails_with_two_nfts() fail {
  let tx = create_tx(token_campaign())
  create(
    Transaction { ..tx, mint: assets.from_asset(campaign_hash, nft_name(), 2) },
    seed(),
  )
}

test create_fails_when_paused() fail {
  create(
    create_tx(token_campaign())
      |> with_params(ps.ProtocolParams { ..params(), pause_protocol: True }),
    seed(),
  )
}

test create_fails_with_short_claim_window() fail {
  let datum = CampaignDatum {
    ..token_campaign(),
    recovery_time: start + 10 * day + day,
  }
  create(create_tx(datum), seed())
}

test create_fails_with_inverted_schedule() fail {
  let datum = CampaignDatum { ..token_campaign(), start_time: start + 10 * day }
  create(create_tx(datum), seed())
}

test create_fails_with_zero_max() fail {
  let datum = CampaignDatum { ..token_campaign(), max_allocation: 0 }
  create(create_tx(datum), seed())
}

test create_fails_with_foreign_token() fail {
  let datum = token_campaign()
  let o = campaign_output(datum, budget)
  let tx = create_tx(datum)
  create(
    Transaction {
      ..tx,
      outputs: [Output { ..o, value: assets.add(o.value, #"99", "junk", 1) }],
    },
    seed(),
  )
}

test create_fails_without_datum() fail {
  let o = Output { ..campaign_output(token_campaign(), budget), datum: NoDatum }
  create(Transaction { ..create_tx(token_campaign()), outputs: [o] }, seed())
}
