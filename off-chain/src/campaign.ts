import {
  applyParamsToScript,
  type BuiltTx,
  type Data,
  deserializeDatum,
  type IFetcher,
  type ISubmitter,
  mConStr0,
  mConStr1,
  mint,
  type NetworkInput,
  networkConfig,
  output,
  referenceInput,
  resolveScriptHash,
  spend,
  TxBuilder,
  type TxWallet,
  type UTxO,
  validity,
} from "@meshsdk/core";
import {
  authorizationParts,
  type Credential,
  claimParts,
  credentialToData,
  lockParts,
  nftNameFromRef,
  type ScriptAuthorizer,
  type VestingDatum,
  vestingScript,
  vestingScriptAddress,
} from "@contracts-library/meshjs";

import { bundledBlueprint } from "./blueprint.generated.js";

// Off-chain bindings for the campaign validator (on-chain/validators/campaign.ak,
// spec/campaign.md). Framework-agnostic: no Node-only imports, so a browser
// frontend can use it with a CIP-30 wallet.

export const LANGUAGE_VERSION = "V3" as const;

/** Ada floor for outputs that carry tokens. Below the validator's 5 ada cap. */
export const TOKEN_OUTPUT_LOVELACE = 2_000_000n;

export type Blueprint = {
  validators: { title: string; compiledCode: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

/** Compiled code of the validator whose title ends with `suffix`. */
export function findValidator(blueprint: Blueprint, suffix: string): string {
  const validator = blueprint.validators.find(
    (v) => v.title === suffix || v.title.endsWith(`.${suffix}`),
  );
  if (!validator) {
    const known = blueprint.validators.map((v) => v.title).join(", ");
    throw new Error(`Validator "${suffix}" not found in blueprint. Available: ${known}`);
  }
  return validator.compiledCode;
}

export { bundledBlueprint };

export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}

/** Unparameterised campaign validator from the bundled blueprint. */
export function bundledCampaignCode(): string {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint was bundled. Run `just build` at the repository root first.",
    );
  }
  return findValidator(bundledBlueprint, "campaign.spend");
}

/** Every Mesh provider (Blockfrost, Yaci, ...) both fetches and submits. */
export type CampaignProvider = IFetcher & ISubmitter;

/** The Settings instance: its NFT and the address holding it. */
export type SettingsRef = {
  policyId: string;
  tokenName: string;
  address: string;
};

export async function findSettingsUtxo(
  fetcher: IFetcher,
  settings: SettingsRef,
): Promise<UTxO | undefined> {
  const utxos = await fetcher.fetchAddressUTxOs(
    settings.address,
    settings.policyId + settings.tokenName,
  );
  return utxos.find((u) => u.output.plutusData !== undefined);
}

/** Immutable campaign terms (on-chain `CampaignDatum`). Times in POSIX ms. */
export type CampaignTerms = {
  sponsor: Credential;
  /** "lovelace", or policy id + hex asset name. */
  rewardUnit: string;
  startTime: number;
  endTime: number;
  recoveryTime: number;
  maxAllocation: bigint;
};

export type Allocation = { beneficiary: Credential; amount: bigint };

export function splitUnit(unit: string): { policyId: string; assetName: string } {
  return unit === "lovelace"
    ? { policyId: "", assetName: "" }
    : { policyId: unit.slice(0, 56), assetName: unit.slice(56) };
}

export function campaignDatumData(t: CampaignTerms): Data {
  const { policyId, assetName } = splitUnit(t.rewardUnit);
  return mConStr0([
    credentialToData(t.sponsor),
    policyId,
    assetName,
    t.startTime,
    t.endTime,
    t.recoveryTime,
    t.maxAllocation,
  ]);
}

type PlutusJson = {
  constructor?: number | bigint;
  fields?: PlutusJson[];
  list?: PlutusJson[];
  int?: number | bigint;
  bytes?: string;
};

function decodeCredential(j: PlutusJson): Credential {
  const hash = j.fields?.[0]?.bytes ?? "";
  return Number(j.constructor) === 0 ? { kind: "key", hash } : { kind: "script", hash };
}

export function decodeCampaignDatum(datumCbor: string): CampaignTerms {
  const f = deserializeDatum<PlutusJson>(datumCbor).fields ?? [];
  const policy = f[1]?.bytes ?? "";
  return {
    sponsor: decodeCredential(f[0]!),
    rewardUnit: policy === "" ? "lovelace" : policy + (f[2]?.bytes ?? ""),
    startTime: Number(f[3]?.int),
    endTime: Number(f[4]?.int),
    recoveryTime: Number(f[5]?.int),
    maxAllocation: BigInt(f[6]?.int ?? 0),
  };
}

export function decodeVestingDatum(datumCbor: string): VestingDatum {
  const f = deserializeDatum<PlutusJson>(datumCbor).fields ?? [];
  return {
    beneficiary: decodeCredential(f[0]!),
    locker: decodeCredential(f[1]!),
    vesting: (f[2]?.list ?? []).map((a) => ({
      policyId: a.fields?.[0]?.bytes ?? "",
      assetName: a.fields?.[1]?.bytes ?? "",
      total: BigInt(a.fields?.[2]?.int ?? 0),
    })),
    startTime: Number(f[3]?.int),
    endTime: Number(f[4]?.int),
    recoveryTime: Number(f[5]?.int),
  };
}

/** The vesting datum an allocation must carry (spec: Allocate). */
export function allocationDatum(t: CampaignTerms, a: Allocation): VestingDatum {
  const { policyId, assetName } = splitUnit(t.rewardUnit);
  return {
    beneficiary: a.beneficiary,
    locker: t.sponsor,
    vesting: [{ policyId, assetName, total: a.amount }],
    startTime: t.startTime,
    endTime: t.endTime,
    recoveryTime: t.recoveryTime,
  };
}

/** Floor division, as on-chain. */
export function feeFor(total: bigint, feeBps: number): bigint {
  return (total * BigInt(feeBps)) / 10_000n;
}

function quantityOf(utxo: UTxO, unit: string): bigint {
  return BigInt(utxo.output.amount.find((a) => a.unit === unit)?.quantity ?? "0");
}

function rewardValue(unit: string, quantity: bigint): Record<string, bigint> {
  return unit === "lovelace"
    ? { lovelace: quantity }
    : { lovelace: TOKEN_OUTPUT_LOVELACE, [unit]: quantity };
}

export type CampaignContractInput = {
  provider: CampaignProvider;
  network: NetworkInput;
  /** Pays fees, receives change, signs. The sponsor's wallet for sponsor actions. */
  wallet: TxWallet;
  settings: SettingsRef;
};

export class CampaignContract {
  readonly script: string;
  readonly policyId: string;
  readonly address: string;
  readonly vestingAddress: string;
  private readonly provider: CampaignProvider;
  private readonly wallet: TxWallet;
  private readonly settings: SettingsRef;
  private readonly builder: TxBuilder;
  private readonly networkId: number;

  constructor(input: CampaignContractInput) {
    this.provider = input.provider;
    this.wallet = input.wallet;
    this.settings = input.settings;
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
    this.networkId = networkConfig(input.network).networkId === 1 ? 1 : 0;
    const vesting = vestingScript();
    this.script = applyParamsToScript(bundledCampaignCode(), [
      input.settings.policyId,
      input.settings.tokenName,
      resolveScriptHash(vesting.code, vesting.version),
    ]);
    this.policyId = resolveScriptHash(this.script, LANGUAGE_VERSION);
    this.address = this.builder.scriptAddress({
      code: this.script,
      version: LANGUAGE_VERSION,
    });
    this.vestingAddress = vestingScriptAddress(this.networkId);
  }

  private get plutusScript() {
    return { code: this.script, version: LANGUAGE_VERSION };
  }

  private async settingsUtxo(): Promise<UTxO> {
    const utxo = await findSettingsUtxo(this.provider, this.settings);
    if (utxo === undefined) {
      throw new Error(`Settings UTxO not found at ${this.settings.address}.`);
    }
    return utxo;
  }

  /** Create a campaign funded with `budget` of the reward asset. */
  async create(
    terms: CampaignTerms,
    budget: bigint,
  ): Promise<{ built: BuiltTx; campaignId: string }> {
    const { utxos } = await this.builder.readPayer(this.wallet);
    const seed = utxos[0];
    if (seed === undefined) throw new Error("No UTxOs found in wallet");
    const campaignId = nftNameFromRef({
      txHash: seed.txHash,
      outputIndex: seed.outputIndex,
    });
    const built = await this.builder.build(
      [
        spend.pubKey({ utxo: seed, label: "seed" }),
        mint.plutus({
          script: this.plutusScript,
          redeemer: {
            data: mConStr0([mConStr0([seed.txHash, seed.outputIndex])]),
          },
          assets: { [campaignId]: 1n },
        }),
        output({
          address: this.address,
          value: {
            ...rewardValue(terms.rewardUnit, budget),
            [this.policyId + campaignId]: 1n,
          },
          datum: { type: "inline", data: campaignDatumData(terms) },
          label: "campaign",
        }),
        referenceInput({ utxo: await this.settingsUtxo(), label: "settings" }),
      ],
      { payer: this.wallet },
    );
    return { built, campaignId };
  }

  /** The live campaign UTxO for `campaignId`, if any. */
  async findCampaign(campaignId: string): Promise<UTxO | undefined> {
    const utxos = await this.provider.fetchAddressUTxOs(
      this.address,
      this.policyId + campaignId,
    );
    return utxos[0];
  }

  /**
   * Lock one vesting output per allocation and pay the platform fee. `now` and
   * `feeBps`/`feeAddress` come from the chain and the Settings UTxO.
   */
  async allocate(input: {
    campaign: UTxO;
    allocations: Allocation[];
    feeBps: number;
    feeAddress: string;
    now: number;
    sponsorAuthorizer?: ScriptAuthorizer;
  }): Promise<BuiltTx> {
    const { campaign, allocations } = input;
    const terms = decodeCampaignDatum(campaign.output.plutusData!);
    const total = allocations.reduce((s, a) => s + a.amount, 0n);
    const fee = feeFor(total, input.feeBps);
    const unit = terms.rewardUnit;
    const until = Math.min(input.now + 10 * 60_000, terms.endTime - 60_000);
    if (until <= input.now) throw new Error("The campaign has ended");

    const remaining: Record<string, bigint> = {};
    for (const a of campaign.output.amount) remaining[a.unit] = BigInt(a.quantity);
    remaining[unit] = (remaining[unit] ?? 0n) - total - fee;
    if (remaining[unit]! < 0n) throw new Error("Allocations exceed the campaign budget");

    const vestingOutputs = allocations.flatMap((a) =>
      lockParts({
        datum: allocationDatum(terms, a),
        networkId: this.networkId,
        lockAssets:
          unit === "lovelace"
            ? [{ unit: "lovelace", quantity: a.amount.toString() }]
            : [
                { unit: "lovelace", quantity: TOKEN_OUTPUT_LOVELACE.toString() },
                { unit, quantity: a.amount.toString() },
              ],
      }),
    );
    const feeValue =
      unit === "lovelace"
        ? { lovelace: fee > 1_500_000n ? fee : 1_500_000n }
        : rewardValue(unit, fee);

    return this.builder.build(
      [
        spend.plutus({
          utxo: campaign,
          script: this.plutusScript,
          redeemer: {
            data: mConStr0([
              allocations.map((a) => mConStr0([credentialToData(a.beneficiary), a.amount])),
            ]),
          },
          label: "campaign",
        }),
        ...vestingOutputs,
        fee > 0n && output({ address: input.feeAddress, value: feeValue, label: "fee" }),
        output({
          address: campaign.output.address,
          value: remaining,
          datum: { type: "inline", data: campaignDatumData(terms) },
          label: "campaign",
        }),
        referenceInput({ utxo: await this.settingsUtxo(), label: "settings" }),
        authorizationParts(terms.sponsor, input.sponsorAuthorizer),
        validity({ from: input.now, until }),
      ],
      { payer: this.wallet },
    );
  }

  /** Burn the NFT and return the unallocated budget to the payer. */
  async close(campaign: UTxO, sponsorAuthorizer?: ScriptAuthorizer): Promise<BuiltTx> {
    const terms = decodeCampaignDatum(campaign.output.plutusData!);
    const nft = campaign.output.amount.find((a) => a.unit.startsWith(this.policyId));
    if (!nft) throw new Error("Not a campaign UTxO");
    return this.builder.build(
      [
        spend.plutus({
          utxo: campaign,
          script: this.plutusScript,
          redeemer: { data: mConStr1([]) },
          label: "campaign",
        }),
        mint.plutus({
          script: this.plutusScript,
          redeemer: { data: mConStr1([]) },
          assets: { [nft.unit.slice(56)]: -1n },
        }),
        authorizationParts(terms.sponsor, sponsorAuthorizer),
      ],
      { payer: this.wallet },
    );
  }

  /** Vesting UTxOs whose beneficiary is `beneficiary`. */
  async allocationsOf(beneficiary: Credential): Promise<UTxO[]> {
    const utxos = await this.provider.fetchAddressUTxOs(this.vestingAddress);
    return utxos.filter((u) => {
      if (!u.output.plutusData) return false;
      try {
        const d = decodeVestingDatum(u.output.plutusData);
        return d.beneficiary.kind === beneficiary.kind && d.beneficiary.hash === beneficiary.hash;
      } catch {
        return false;
      }
    });
  }

  /** Claim what has vested in `vestingUtxo` at `now` (library Claim). */
  async claim(vestingUtxo: UTxO, now: number): Promise<BuiltTx> {
    return this.builder.build(
      claimParts({
        vestingUtxo,
        datum: decodeVestingDatum(vestingUtxo.output.plutusData!),
        validFrom: now,
      }),
      { payer: this.wallet },
    );
  }

  /** How much of `vestingUtxo` is claimable at `now`. */
  static claimable(vestingUtxo: UTxO, now: number): bigint {
    const d = decodeVestingDatum(vestingUtxo.output.plutusData!);
    const a = d.vesting[0];
    if (!a) return 0n;
    const unit = a.policyId === "" ? "lovelace" : a.policyId + a.assetName;
    const held = quantityOf(vestingUtxo, unit);
    if (now >= d.endTime) return held;
    if (now <= d.startTime) return 0n;
    const vested = (a.total * BigInt(now - d.startTime)) / BigInt(d.endTime - d.startTime);
    const left = a.total - vested;
    return held > left ? held - left : 0n;
  }
}
