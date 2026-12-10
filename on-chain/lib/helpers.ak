//// Fixtures for validator tests. Not used by any validator.

use aiken/cbor
use aiken/crypto.{blake2b_256}
use aiken/interval
use campaign/types.{Allocation, CampaignDatum}
use cardano/address.{Address, Credential, VerificationKey}
use cardano/assets.{AssetName, Assets, PolicyId, add, from_lovelace}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/settings/types.{SettingsDatum} as settings_types
use contracts_library/vesting/types.{VestedAsset, VestingDatum} as vesting_types
use protocol_settings.{ProtocolParams, ProtocolSettings}

pub const settings_policy: PolicyId =
  #"11111111111111111111111111111111111111111111111111111111"

pub const settings_token_name: AssetName = "settings"

pub const vesting_hash: ByteArray =
  #"22222222222222222222222222222222222222222222222222222222"

pub const campaign_hash: ByteArray =
  #"33333333333333333333333333333333333333333333333333333333"

pub const reward_policy: PolicyId =
  #"44444444444444444444444444444444444444444444444444444444"

pub const reward_name: AssetName = "REWARD"

pub const sponsor_key: ByteArray =
  #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

pub const attacker_key: ByteArray =
  #"dddddddddddddddddddddddddddddddddddddddddddddddddddddddd"

pub const fee_key: ByteArray =
  #"fefefefefefefefefefefefefefefefefefefefefefefefefefefefe"

pub const alice: ByteArray =
  #"b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1"

pub const bob: ByteArray =
  #"b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2"

pub const day = 86_400_000

pub const start = 1_000_000

pub const budget = 10_000_000

pub fn out_ref(index: Int) -> OutputReference {
  OutputReference {
    transaction_id: #"0000000000000000000000000000000000000000000000000000000000000000",
    output_index: index,
  }
}

pub fn seed() -> OutputReference {
  out_ref(7)
}

pub fn nft_name() -> AssetName {
  blake2b_256(cbor.serialise(seed()))
}

pub fn params() -> ProtocolParams {
  ProtocolParams {
    pause_protocol: False,
    fee_bps: 100,
    fee_address: address.from_verification_key(fee_key),
    min_claim_window: 30 * day,
  }
}

pub fn token_campaign() -> CampaignDatum {
  CampaignDatum {
    sponsor: VerificationKey(sponsor_key),
    reward_policy,
    reward_name,
    start_time: start,
    end_time: start + 10 * day,
    recovery_time: start + 40 * day,
    max_allocation: 1_000_000,
  }
}

pub fn ada_campaign() -> CampaignDatum {
  CampaignDatum { ..token_campaign(), reward_policy: "", reward_name: "" }
}

pub fn campaign_address() -> Address {
  address.from_script(campaign_hash)
}

pub fn settings_input(p: ProtocolParams) -> Input {
  let current: Data = ProtocolSettings { params: p }
  Input {
    output_reference: out_ref(9),
    output: Output {
      address: address.from_script(settings_policy),
      value: from_lovelace(2_000_000)
        |> add(settings_policy, settings_token_name, 1),
      datum: InlineDatum(
        SettingsDatum { current, next: None, next_apply: None },
      ),
      reference_script: None,
    },
  }
}

pub fn reward(datum: CampaignDatum, quantity: Int) -> Assets {
  if datum.reward_policy == "" {
    from_lovelace(quantity)
  } else {
    from_lovelace(2_000_000)
      |> add(datum.reward_policy, datum.reward_name, quantity)
  }
}

pub fn campaign_output(datum: CampaignDatum, remaining: Int) -> Output {
  Output {
    address: campaign_address(),
    value: reward(datum, remaining) |> add(campaign_hash, nft_name(), 1),
    datum: InlineDatum(datum),
    reference_script: None,
  }
}

pub fn campaign_input(datum: CampaignDatum) -> Input {
  Input { output_reference: out_ref(0), output: campaign_output(datum, budget) }
}

pub fn wallet_input(index: Int, key: ByteArray) -> Input {
  Input {
    output_reference: out_ref(index),
    output: Output {
      address: address.from_verification_key(key),
      value: from_lovelace(50_000_000),
      datum: NoDatum,
      reference_script: None,
    },
  }
}

pub fn vesting_datum(
  datum: CampaignDatum,
  beneficiary: Credential,
  amount: Int,
) -> VestingDatum {
  VestingDatum {
    beneficiary,
    locker: datum.sponsor,
    vesting: [
      VestedAsset {
        policy: datum.reward_policy,
        name: datum.reward_name,
        total: amount,
      },
    ],
    start_time: datum.start_time,
    end_time: datum.end_time,
    recovery_time: datum.recovery_time,
  }
}

pub fn vesting_output(datum: CampaignDatum, allocation: Allocation) -> Output {
  Output {
    address: address.from_script(vesting_hash),
    value: reward(datum, allocation.amount),
    datum: InlineDatum(
      vesting_datum(datum, allocation.beneficiary, allocation.amount),
    ),
    reference_script: None,
  }
}

pub fn fee_output(datum: CampaignDatum, fee: Int) -> Output {
  Output {
    address: address.from_verification_key(fee_key),
    value: reward(datum, fee),
    datum: NoDatum,
    reference_script: None,
  }
}

pub fn allocations() -> List<Allocation> {
  [
    Allocation { beneficiary: VerificationKey(alice), amount: 500_000 },
    Allocation { beneficiary: VerificationKey(bob), amount: 300_000 },
  ]
}

/// A valid allocation of `allocations()` (800_000 plus a 1% fee of 8_000).
pub fn allocate_tx(datum: CampaignDatum) -> Transaction {
  let fee = 8_000
  Transaction {
    ..placeholder,
    inputs: [campaign_input(datum), wallet_input(1, sponsor_key)],
    reference_inputs: [settings_input(params())],
    outputs: [
      vesting_output(datum, Allocation(VerificationKey(alice), 500_000)),
      vesting_output(datum, Allocation(VerificationKey(bob), 300_000)),
      fee_output(datum, fee),
      campaign_output(datum, budget - 800_000 - fee),
    ],
    validity_range: interval.between(start, start + day),
    extra_signatories: [sponsor_key],
  }
}

/// A valid campaign creation spending the seed.
pub fn create_tx(datum: CampaignDatum) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [Input { ..wallet_input(7, sponsor_key), output_reference: seed() }],
    reference_inputs: [settings_input(params())],
    outputs: [campaign_output(datum, budget)],
    mint: assets.from_asset(campaign_hash, nft_name(), 1),
  }
}

/// A valid close: burn the NFT, budget back to the sponsor.
pub fn close_tx(datum: CampaignDatum) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [campaign_input(datum), wallet_input(1, sponsor_key)],
    outputs: [
      Output {
        address: address.from_verification_key(sponsor_key),
        value: reward(datum, budget),
        datum: NoDatum,
        reference_script: None,
      },
    ],
    mint: assets.from_asset(campaign_hash, nft_name(), -1),
    extra_signatories: [sponsor_key],
  }
}
