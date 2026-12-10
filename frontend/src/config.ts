import { BlockfrostProvider } from "@meshsdk/core";
import type { SettingsDeployment } from "sentry-rewards-off-chain";

export type Network = "preview" | "preprod";

/** Shape of ../deployments/<network>.json, written by `just -f off-chain/Justfile deploy`. */
export type DeploymentRecord = {
  network: Network;
  deployedAt: string;
  settings: SettingsDeployment & { policyId: string; tokenName: string; address: string };
  campaign: { scriptHash: string; policyId: string; address: string };
  vesting: { scriptHash: string; address: string };
  demo?: { campaignId: string; createTx: string; allocateTx: string };
};

export const network = (import.meta.env.VITE_CARDANO_NETWORK ?? "preprod") as Network;

// Missing files are skipped at build time, so the app still loads before a deploy.
const records = import.meta.glob<DeploymentRecord>("../../deployments/*.json", {
  eager: true,
  import: "default",
});
export const deployment: DeploymentRecord | null =
  records[`../../deployments/${network}.json`] ?? null;

export function createProvider(): BlockfrostProvider | null {
  const demeter = (import.meta.env.VITE_DEMETER_API_KEY ?? "").trim();
  if (demeter) {
    return new BlockfrostProvider(
      `https://${demeter}.cardano-${network}.blockfrost-m1.demeter.run/api/v0`,
    );
  }
  const projectId = (import.meta.env.VITE_BLOCKFROST_PROJECT_ID ?? "").trim();
  return projectId ? new BlockfrostProvider(projectId) : null;
}

export const explorer = (kind: "transaction" | "address", id: string) =>
  `https://${network}.cardanoscan.io/${kind}/${id}`;
