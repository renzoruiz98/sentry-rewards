import { BrowserWallet, deserializeAddress, type UTxO } from "@meshsdk/core";
import {
  CampaignContract,
  type CampaignTerms,
  chainTime,
  decodeCampaignDatum,
  decodeSettings,
  findSettingsUtxo,
  type ProtocolParams,
  settingsRefFor,
} from "sentry-rewards-off-chain";
import type { Credential } from "@contracts-library/meshjs";

import { createProvider, type DeploymentRecord, network } from "./config";

export type Provider = NonNullable<ReturnType<typeof createProvider>>;

export type Session = {
  wallet: BrowserWallet;
  address: string;
  credential: Credential;
  contract: CampaignContract;
};

export type CampaignView = {
  utxo: UTxO;
  id: string;
  terms: CampaignTerms;
  budget: bigint;
};

export function keyCredential(address: string): Credential {
  const { pubKeyHash } = deserializeAddress(address);
  if (!pubKeyHash) throw new Error("This address has no payment key");
  return { kind: "key", hash: pubKeyHash };
}

export async function connect(
  name: string,
  provider: Provider,
  deployment: DeploymentRecord,
): Promise<Session> {
  const wallet = await BrowserWallet.enable(name);
  if ((await wallet.getNetworkId()) !== 0) throw new Error(`Switch the wallet to ${network}`);
  const address = await wallet.getChangeAddress();
  const contract = new CampaignContract({
    provider,
    network,
    // The raw CIP-30 API signs; the provider reads and submits.
    wallet: wallet.walletInstance,
    settings: settingsRefFor(deployment.settings, 0),
  });
  if (contract.policyId !== deployment.campaign.policyId) {
    throw new Error("The bundled validator does not match the deployment record; rebuild");
  }
  return { wallet, address, credential: keyCredential(address), contract };
}

export async function readParams(
  provider: Provider,
  deployment: DeploymentRecord,
): Promise<{ params: ProtocolParams; pending: { applyAfter: number } | null }> {
  const utxo = await findSettingsUtxo(provider, settingsRefFor(deployment.settings, 0));
  if (!utxo?.output.plutusData) throw new Error("Settings UTxO not found");
  return decodeSettings(utxo.output.plutusData, 0).state;
}

export async function listCampaigns(
  provider: Provider,
  deployment: DeploymentRecord,
): Promise<CampaignView[]> {
  const { policyId, address } = deployment.campaign;
  const utxos = await provider.fetchAddressUTxOs(address);
  return utxos.flatMap((utxo) => {
    const nft = utxo.output.amount.find((a) => a.unit.startsWith(policyId));
    if (!nft || !utxo.output.plutusData) return [];
    try {
      const terms = decodeCampaignDatum(utxo.output.plutusData);
      const budget = BigInt(
        utxo.output.amount.find((a) => a.unit === terms.rewardUnit)?.quantity ?? "0",
      );
      return [{ utxo, id: nft.unit.slice(56), terms, budget }];
    } catch {
      return [];
    }
  });
}

export const now = (provider: Provider) => chainTime(provider);

/** Sign with the connected wallet and submit. Returns the tx hash. */
export async function send(built: {
  sign(): Promise<unknown>;
  submit(): Promise<unknown>;
  txHash: string;
}): Promise<string> {
  await built.sign();
  await built.submit();
  return built.txHash;
}
