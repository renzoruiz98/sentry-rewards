use cardano/address.{Credential}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{OutputReference}

/// State of a reward campaign, held inline at the campaign script together with
/// the campaign NFT and the unallocated budget. It never changes after creation.
/// Times are POSIX milliseconds.
pub type CampaignDatum {
  /// Authorizes allocations and closing. A key signs; a script (for example a
  /// contracts-library smart wallet) authorizes through a withdraw-0.
  sponsor: Credential,
  /// Reward asset. Ada is the empty policy id and empty asset name.
  reward_policy: PolicyId,
  reward_name: AssetName,
  /// Vesting schedule written into every allocation.
  start_time: Int,
  end_time: Int,
  /// After this time the sponsor may recover what a participant left unclaimed.
  recovery_time: Int,
  /// Upper bound on a single allocation.
  max_allocation: Int,
}

pub type Allocation {
  beneficiary: Credential,
  amount: Int,
}

pub type MintRedeemer {
  /// Mint the campaign NFT. Its name is blake2b_256 of the CBOR of `seed`,
  /// which the transaction must spend.
  Create { seed: OutputReference }
  /// Burn campaign NFTs; only together with `Close`.
  Burn
}

pub type SpendRedeemer {
  /// Lock one linear-vesting output per allocation, in order, and pay the fee.
  Allocate { allocations: List<Allocation> }
  /// Burn the NFT and release the remaining budget to the sponsor.
  Close
}
