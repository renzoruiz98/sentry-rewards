import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { MeshWallet, YaciProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { deserializeAddress, type BuiltTx } from "@meshsdk/core";

import { CampaignContract, hasBundledBlueprint } from "./campaign.js";
import { faucetTopup, resolveNetwork, waitForTx, waitUntil } from "./node.js";
import { chainTime, launchSettings, ProtocolSettings } from "./settings.js";

// End-to-end test on a local Yaci devnet: launch Settings, create a campaign,
// allocate, check that pausing blocks allocation, claim as a participant, and
// close. Runs only when a devnet is up and the blueprint is built:
//
//   • INDEXER_URL — written to ../.env by `just -f devnet/Justfile dev`, or
//     exported by the devnet component's ephemeral `just test`.
//   • a bundled blueprint — produced by the on-chain `just build`.
//
// Otherwise it skips, so `just test` stays green with no devnet. This file ends
// in `.test.ts`, so it is excluded from the library build (tsconfig) and never
// reaches the importable package.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

// When set (by the end-to-end CI smoke test), a skip is a failure — but only
// once a devnet is actually live (INDEXER_URL set). See the plain MeshJS
// template's integration test for the reasoning.
const requireDevnet = (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "";

if (requireDevnet && indexerUrl !== "" && !hasBundledBlueprint()) {
  describe("Reward campaign on a Yaci devnet", () => {
    it("must run under CARDANO_INIT_REQUIRE_DEVNET (devnet is live)", () => {
      throw new Error(
        "Devnet is live but no bundled blueprint — build the on-chain component first.",
      );
    });
  });
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Sign a built transaction with its payer and submit it. Returns the tx hash. */
async function signAndSubmit(built: BuiltTx): Promise<string> {
  await built.sign();
  await built.submit();
  return built.txHash;
}

/** Poll `fn` until `ok(result)` or we run out of tries. */
async function poll<T>(
  fn: () => Promise<T>,
  ok: (v: T) => boolean,
  tries = 60,
  ms = 1000,
): Promise<T> {
  let last!: T;
  for (let i = 0; i < tries; i++) {
    last = await fn();
    if (ok(last)) return last;
    await wait(ms);
  }
  throw new Error("timed out waiting for the devnet to reach the expected state");
}

const ADA = 1_000_000n;

async function newWallet(provider: YaciProvider): Promise<{ wallet: MeshWallet; address: string }> {
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  await faucetTopup(provider, address, "10"); // collateral
  await faucetTopup(provider, address, "10000");
  await poll(
    () => provider.fetchAddressUTxOs(address),
    (utxos) => utxos.length >= 2,
  );
  return { wallet, address };
}

const keyOf = (address: string) => ({
  kind: "key" as const,
  hash: deserializeAddress(address).pubKeyHash,
});

(canRun ? describe : describe.skip)("Reward campaign on a Yaci devnet", () => {
  it("allocates into vesting, honours the pause, and lets participants claim", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);
    const sponsor = await newWallet(provider);
    const participant = await newWallet(provider);
    const network = await resolveNetwork(
      { network: "preview", networkId: 0, provider: { kind: "yaci", url: indexerUrl, adminUrl }, mnemonic: [] },
      provider,
    );

    // Settings: 1% fee to the sponsor's own address, 60 s minimum claim window.
    const params = {
      paused: false,
      feeBps: 100,
      feeAddress: sponsor.address,
      minClaimWindowMs: 60_000,
    };
    const launch = await launchSettings({ provider, wallet: sponsor.wallet, network, applyDelay: 0, params });
    await waitForTx(provider, await signAndSubmit(launch.built), sponsor.address);
    const settings = new ProtocolSettings({
      provider,
      wallet: sponsor.wallet,
      network,
      deployment: launch.deployment,
      proposeTtlMs: 20_000,
    });
    const setPaused = async (paused: boolean) => {
      const proposal = await settings.propose({ paused });
      await waitForTx(provider, await signAndSubmit(proposal.built), sponsor.address);
      await waitUntil(provider, proposal.applyAfter);
      await waitForTx(provider, await signAndSubmit(await settings.apply()), sponsor.address);
      expect((await settings.read()).params.paused).toBe(paused);
    };

    const contract = new CampaignContract({
      provider,
      network,
      wallet: sponsor.wallet,
      settings: settings.ref,
    });

    // Create an ada campaign: 100 ada, vesting over 2 minutes from now.
    const now = await chainTime(provider);
    const terms = {
      sponsor: keyOf(sponsor.address),
      rewardUnit: "lovelace",
      startTime: now,
      endTime: now + 120_000,
      recoveryTime: now + 120_000 + 60_000,
      maxAllocation: 50n * ADA,
    };
    const created = await contract.create(terms, 100n * ADA);
    await waitForTx(provider, await signAndSubmit(created.built), sponsor.address);
    let campaign = await poll(
      () => contract.findCampaign(created.campaignId),
      (u) => u !== undefined,
    );

    const allocations = [
      { beneficiary: keyOf(participant.address), amount: 20n * ADA },
      { beneficiary: keyOf(sponsor.address), amount: 5n * ADA },
    ];
    const allocate = async () =>
      contract.allocate({
        campaign: campaign!,
        allocations,
        feeBps: params.feeBps,
        feeAddress: params.feeAddress,
        now: await chainTime(provider),
      });

    // Over the per-participant cap: the validator rejects it.
    await expect(
      contract.allocate({
        campaign: campaign!,
        allocations: [{ beneficiary: keyOf(participant.address), amount: 60n * ADA }],
        feeBps: params.feeBps,
        feeAddress: params.feeAddress,
        now: await chainTime(provider),
      }),
    ).rejects.toThrow();

    // Paused: allocation is rejected.
    await setPaused(true);
    await expect(allocate()).rejects.toThrow();
    await setPaused(false);

    await waitForTx(provider, await signAndSubmit(await allocate()), sponsor.address);
    campaign = await poll(
      () => contract.findCampaign(created.campaignId),
      (u) => u !== undefined && u.input.txHash !== campaign!.input.txHash,
    );
    const left = BigInt(campaign!.output.amount.find((a) => a.unit === "lovelace")!.quantity);
    expect(left).toBe(100n * ADA - 25n * ADA - 250_000n);

    // The participant sees one allocation and claims what has vested so far.
    const participantView = new CampaignContract({
      provider,
      network,
      wallet: participant.wallet,
      settings: settings.ref,
    });
    const [mine] = await poll(
      () => participantView.allocationsOf(keyOf(participant.address)),
      (u) => u.length === 1,
    );
    const claimAt = await chainTime(provider);
    expect(CampaignContract.claimable(mine!, claimAt)).toBeGreaterThan(0n);
    const claim = await participantView.claim(mine!, claimAt);
    await waitForTx(provider, await signAndSubmit(claim), participant.address);

    // The remainder stays locked in vesting until the end of the schedule.
    const [rest] = await poll(
      () => participantView.allocationsOf(keyOf(participant.address)),
      (u) => u.length === 1 && u[0]!.input.txHash === claim.txHash,
    );
    expect(BigInt(rest!.output.amount.find((a) => a.unit === "lovelace")!.quantity)).toBeLessThan(
      20n * ADA,
    );

    // Close: the NFT is burned and the unallocated budget returns.
    await waitForTx(provider, await signAndSubmit(await contract.close(campaign!)), sponsor.address);
    await poll(
      () => contract.findCampaign(created.campaignId),
      (u) => u === undefined,
    );
  }, 600_000);
});
