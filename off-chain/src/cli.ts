import { deserializeAddress } from "@meshsdk/core";
import type { Credential } from "@contracts-library/meshjs";

import { CampaignContract, hasBundledBlueprint } from "./campaign.js";
import {
  type AppEnv,
  connectFromEnv,
  createWalletFromEnv,
  DEPLOYMENT_FILE,
  loadDeployment,
  loadEnv,
  resolveNetwork,
  saveDeployment,
  topupOnDevnet,
  waitForTx,
  waitUntil,
} from "./node.js";
import { mkdirSync, writeFileSync } from "node:fs";

import { resolveScriptHash } from "@meshsdk/core";
import { vestingScript } from "@contracts-library/meshjs";

import { chainTime, launchSettings, type ProtocolParams } from "./settings.js";

// Command line for operators and sponsors. Run through the off-chain Justfile.
//
//   status
//   settings-init [feeBps] [minClaimWindowDays] [applyDelayMs]
//   pause | unpause | set-fee <bps>
//   create <unit|lovelace> <budget> <startInMinutes> <vestingMinutes> <claimWindowMinutes> <maxAllocation>
//   allocate <campaignId> <address:amount>...
//   close <campaignId>
//   rewards            list this wallet's allocations
//   claim              claim everything vested for this wallet
//   wallet             address and balance of the configured wallet
//   deploy             preprod: Settings + demo campaign, writes ../deployments/<network>.json

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

function requireEnv(): AppEnv {
  if (!hasBundledBlueprint()) throw new Error("No blueprint bundled. Run `just build` first.");
  const env = loadEnv();
  if (!env.ok) {
    throw new Error(`Missing configuration: ${env.missing.join(", ")}. See .env.example.`);
  }
  return env.env;
}

async function connect() {
  const deployment = loadDeployment();
  if (deployment === null) {
    throw new Error(`${DEPLOYMENT_FILE} missing. Run settings-init first.`);
  }
  return connectFromEnv({ env: requireEnv(), deployment });
}

function keyCredential(address: string): Credential {
  const { pubKeyHash } = deserializeAddress(address);
  if (!pubKeyHash) throw new Error(`${address} has no payment key`);
  return { kind: "key", hash: pubKeyHash };
}

function bigintArg(value: string | undefined, name: string): bigint {
  if (value === undefined || !/^\d+$/.test(value)) throw new Error(`${name} must be an integer`);
  return BigInt(value);
}

async function submit(built: { sign(): Promise<unknown>; submit(): Promise<unknown>; txHash: string }) {
  await built.sign();
  await built.submit();
  return built.txHash;
}

async function status(): Promise<void> {
  if (!hasBundledBlueprint()) {
    console.log("No blueprint bundled. Run `just build` at the repository root.");
    return;
  }
  const env = loadEnv();
  if (!env.ok) {
    console.log(`Missing configuration: ${env.missing.join(", ")}`);
    return;
  }
  const deployment = loadDeployment();
  if (deployment === null) {
    console.log("No Settings instance. Run settings-init.");
    return;
  }
  const { contract, settings } = await connectFromEnv({ env: env.env, deployment });
  const { params, pending } = await settings.read();
  console.log(`campaign policy:  ${contract.policyId}`);
  console.log(`campaign address: ${contract.address}`);
  console.log(`vesting address:  ${contract.vestingAddress}`);
  console.log(`settings policy:  ${settings.ref.policyId}`);
  console.log(
    `settings: paused=${params.paused} fee=${params.feeBps}bps ` +
      `claimWindow=${params.minClaimWindowMs / DAY}d feeAddress=${params.feeAddress}`,
  );
  if (pending) console.log(`pending change, applies after ${new Date(pending.applyAfter).toISOString()}`);
}

async function settingsInit(feeBps: number, windowDays: number, applyDelay: number) {
  const env = requireEnv();
  const { wallet, provider } = await createWalletFromEnv(env);
  const address = await wallet.getChangeAddress();
  if (await topupOnDevnet(provider, address, "10000")) console.log("Funded from the devnet faucet.");
  const params: ProtocolParams = {
    paused: false,
    feeBps,
    feeAddress: address,
    minClaimWindowMs: windowDays * DAY,
  };
  const { built, deployment } = await launchSettings({
    provider,
    wallet,
    network: await resolveNetwork(env, provider),
    applyDelay,
    params,
  });
  const txHash = await submit(built);
  await waitForTx(provider, txHash, address);
  saveDeployment(deployment);
  console.log(`Settings launched: ${txHash}`);
}

async function changeSettings(change: Partial<ProtocolParams>): Promise<void> {
  const { settings, provider, wallet } = await connect();
  const address = await wallet.getChangeAddress();
  const proposal = await settings.propose(change);
  const proposeTx = await submit(proposal.built);
  await waitForTx(provider, proposeTx, address);
  console.log(`Proposed: ${proposeTx}. Applying after ${new Date(proposal.applyAfter).toISOString()}.`);
  await waitUntil(provider, proposal.applyAfter);
  const applyTx = await submit(await settings.apply());
  await waitForTx(provider, applyTx, address);
  console.log(`Applied: ${applyTx}`);
}

async function create(args: string[]): Promise<void> {
  const [unit, budget, startIn, vesting, window, max] = args;
  const { contract, provider, wallet } = await connect();
  const address = await wallet.getChangeAddress();
  if (await topupOnDevnet(provider, address, "10000")) console.log("Funded from the devnet faucet.");
  const now = await chainTime(provider);
  const startTime = now + Number(startIn) * MINUTE;
  const endTime = startTime + Number(vesting) * MINUTE;
  const { built, campaignId } = await contract.create(
    {
      sponsor: keyCredential(address),
      rewardUnit: unit ?? "lovelace",
      startTime,
      endTime,
      recoveryTime: endTime + Number(window) * MINUTE,
      maxAllocation: bigintArg(max, "maxAllocation"),
    },
    bigintArg(budget, "budget"),
  );
  const txHash = await submit(built);
  await waitForTx(provider, txHash, address);
  console.log(`Campaign ${campaignId} created: ${txHash}`);
}

async function allocate(campaignId: string, pairs: string[]): Promise<void> {
  const { contract, settings, provider, wallet } = await connect();
  const campaign = await contract.findCampaign(campaignId);
  if (!campaign) throw new Error(`Campaign ${campaignId} not found`);
  const allocations = pairs.map((p) => {
    const [address, amount] = p.split(":");
    return { beneficiary: keyCredential(address!), amount: bigintArg(amount, "amount") };
  });
  const { params } = await settings.read();
  const built = await contract.allocate({
    campaign,
    allocations,
    feeBps: params.feeBps,
    feeAddress: params.feeAddress,
    now: await chainTime(provider),
  });
  const txHash = await submit(built);
  await waitForTx(provider, txHash, await wallet.getChangeAddress());
  console.log(`Allocated ${allocations.length}: ${txHash}`);
}

async function close(campaignId: string): Promise<void> {
  const { contract, provider, wallet } = await connect();
  const campaign = await contract.findCampaign(campaignId);
  if (!campaign) throw new Error(`Campaign ${campaignId} not found`);
  const txHash = await submit(await contract.close(campaign));
  await waitForTx(provider, txHash, await wallet.getChangeAddress());
  console.log(`Closed: ${txHash}`);
}

async function rewards(claimAll: boolean): Promise<void> {
  const { contract, provider, wallet } = await connect();
  const me = keyCredential(await wallet.getChangeAddress());
  const now = await chainTime(provider);
  for (const utxo of await contract.allocationsOf(me)) {
    const claimable = CampaignContract.claimable(utxo, now);
    console.log(`${utxo.input.txHash}#${utxo.input.outputIndex} claimable=${claimable}`);
    if (claimAll && claimable > 0n) {
      const txHash = await submit(await contract.claim(utxo, now));
      await waitForTx(provider, txHash);
      console.log(`  claimed: ${txHash}`);
    }
  }
}

async function showWallet(): Promise<void> {
  const { wallet, provider } = await createWalletFromEnv(requireEnv());
  const address = await wallet.getChangeAddress();
  const utxos = await provider.fetchAddressUTxOs(address);
  const lovelace = utxos.reduce(
    (sum, u) => sum + BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0"),
    0n,
  );
  console.log(address);
  console.log(`${Number(lovelace) / 1e6} ada in ${utxos.length} UTxOs`);
}

/**
 * Deploy to a public testnet: launch Settings (unless settings.json exists),
 * create a demo campaign and allocate to the deployer, then write every
 * address, policy id and transaction to ../deployments/<network>.json.
 */
async function deploy(): Promise<void> {
  const env = requireEnv();
  if (env.network === "mainnet") throw new Error("deploy is for testnets only");
  if (env.provider.kind !== "blockfrost") {
    throw new Error("deploy targets a public network: unset INDEXER_URL and set DEMETER_API_KEY");
  }
  let settingsTx: string | null = null;
  if (loadDeployment() === null) {
    const { wallet, provider } = await createWalletFromEnv(env);
    const address = await wallet.getChangeAddress();
    const { built, deployment } = await launchSettings({
      provider,
      wallet,
      network: await resolveNetwork(env, provider),
      applyDelay: 10 * MINUTE,
      params: { paused: false, feeBps: 100, feeAddress: address, minClaimWindowMs: 30 * DAY },
    });
    settingsTx = await submit(built);
    await waitForTx(provider, settingsTx, address);
    saveDeployment(deployment);
    console.log(`Settings launched: ${settingsTx}`);
  }

  const { contract, settings, provider, wallet } = await connect();
  const address = await wallet.getChangeAddress();
  const { params } = await settings.read();
  const now = await chainTime(provider);
  const terms = {
    sponsor: keyCredential(address),
    rewardUnit: "lovelace",
    startTime: now + 5 * MINUTE,
    endTime: now + 5 * MINUTE + 7 * DAY,
    recoveryTime: now + 5 * MINUTE + 7 * DAY + params.minClaimWindowMs,
    maxAllocation: 20_000_000n,
  };
  const created = await contract.create(terms, 100_000_000n);
  const createTx = await submit(created.built);
  await waitForTx(provider, createTx, address);
  console.log(`Campaign ${created.campaignId} created: ${createTx}`);

  const campaign = await contract.findCampaign(created.campaignId);
  if (!campaign) throw new Error("Campaign not indexed yet; run deploy again later");
  const allocateTx = await submit(
    await contract.allocate({
      campaign,
      allocations: [{ beneficiary: terms.sponsor, amount: 10_000_000n }],
      feeBps: params.feeBps,
      feeAddress: params.feeAddress,
      now: await chainTime(provider),
    }),
  );
  await waitForTx(provider, allocateTx, address);
  console.log(`Demo allocation: ${allocateTx}`);

  const vesting = vestingScript();
  const record = {
    network: env.network,
    deployedAt: new Date().toISOString(),
    deployer: address,
    settings: {
      ...settings.ref,
      ...loadDeployment(),
      params,
      launchTx: settingsTx,
    },
    campaign: {
      scriptHash: contract.policyId,
      policyId: contract.policyId,
      address: contract.address,
    },
    vesting: {
      scriptHash: resolveScriptHash(vesting.code, vesting.version),
      address: contract.vestingAddress,
    },
    demo: {
      campaignId: created.campaignId,
      nftUnit: contract.policyId + created.campaignId,
      createTx,
      allocateTx,
    },
  };
  mkdirSync("../deployments", { recursive: true });
  const path = `../deployments/${env.network}.json`;
  writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`);
  console.log(`Wrote ${path}`);
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  switch (command) {
    case undefined:
    case "status":
      return status();
    case "settings-init":
      return settingsInit(Number(args[0] ?? 100), Number(args[1] ?? 30), Number(args[2] ?? 0));
    case "pause":
      return changeSettings({ paused: true });
    case "unpause":
      return changeSettings({ paused: false });
    case "set-fee":
      return changeSettings({ feeBps: Number(bigintArg(args[0], "bps")) });
    case "create":
      if (args.length < 6) throw new Error("usage: create <unit> <budget> <startIn> <vesting> <window> <max>");
      return create(args);
    case "allocate":
      if (args.length < 2) throw new Error("usage: allocate <campaignId> <address:amount>...");
      return allocate(args[0]!, args.slice(1));
    case "close":
      if (args.length < 1) throw new Error("usage: close <campaignId>");
      return close(args[0]!);
    case "rewards":
      return rewards(false);
    case "claim":
      return rewards(true);
    case "deploy":
      return deploy();
    case "wallet":
      return showWallet();
    default:
      throw new Error(`Unknown command "${command}"`);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
