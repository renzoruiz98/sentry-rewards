use cardano/address.{Address}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{Transaction}
use contracts_library/settings/utils.{get_settings_datum}

// Platform-wide parameters, stored in the contracts-library Settings UTxO and
// read as a reference input. The Settings validator ships precompiled in
// @contracts-library/meshjs; see off-chain/src/settings.ts.

/// The `current` value of the Settings datum. The typed Settings validator only
/// accepts `Constr(0, [_])`, so the parameters are wrapped in one field.
pub type ProtocolSettings {
  params: ProtocolParams,
}

pub type ProtocolParams {
  /// Blocks campaign creation and allocation. Closing stays possible.
  pause_protocol: Bool,
  /// Platform fee on every allocation, in basis points of the allocated total.
  fee_bps: Int,
  /// Receives the fee, paid in the campaign's reward asset.
  fee_address: Address,
  /// Minimum time in ms between a campaign's `end_time` and `recovery_time`:
  /// how long participants keep the right to claim fully vested rewards.
  min_claim_window: Int,
}

/// `settings_policy` and `settings_token_name` must be validator parameters.
pub fn read(
  tx: Transaction,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) -> ProtocolParams {
  let datum = get_settings_datum(tx, settings_policy, settings_token_name)
  expect settings: ProtocolSettings = datum.current
  settings.params
}
