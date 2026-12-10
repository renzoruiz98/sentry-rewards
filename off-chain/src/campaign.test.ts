import { serializeData } from "@meshsdk/core";
import { vestingDatumToData } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import {
  allocationDatum,
  CampaignContract,
  type CampaignTerms,
  campaignDatumData,
  decodeCampaignDatum,
  decodeVestingDatum,
  feeFor,
  hasBundledBlueprint,
} from "./campaign.js";
import { settingsRefFor } from "./settings.js";

const TERMS: CampaignTerms = {
  sponsor: { kind: "key", hash: "aa".repeat(28) },
  rewardUnit: `${"44".repeat(28)}524557415244`,
  startTime: 1_000_000,
  endTime: 2_000_000,
  recoveryTime: 9_000_000,
  maxAllocation: 1_000_000n,
};

describe("campaign datum", () => {
  it("round-trips token and ada campaigns", () => {
    for (const terms of [TERMS, { ...TERMS, rewardUnit: "lovelace" }]) {
      const cbor = serializeData(campaignDatumData(terms), "Mesh");
      expect(decodeCampaignDatum(cbor)).toEqual(terms);
    }
  });

  it("builds the vesting datum the validator expects", () => {
    const datum = allocationDatum(TERMS, {
      beneficiary: { kind: "key", hash: "b1".repeat(28) },
      amount: 500_000n,
    });
    expect(datum).toEqual({
      beneficiary: { kind: "key", hash: "b1".repeat(28) },
      locker: TERMS.sponsor,
      vesting: [{ policyId: "44".repeat(28), assetName: "524557415244", total: 500_000n }],
      startTime: TERMS.startTime,
      endTime: TERMS.endTime,
      recoveryTime: TERMS.recoveryTime,
    });
    const cbor = serializeData(vestingDatumToData(datum), "Mesh");
    expect(decodeVestingDatum(cbor)).toEqual(datum);
  });

  it("rounds the fee down like the validator", () => {
    expect(feeFor(800_000n, 100)).toBe(8_000n);
    expect(feeFor(199n, 100)).toBe(1n);
    expect(feeFor(99n, 100)).toBe(0n);
  });
});

describe.runIf(hasBundledBlueprint())("campaign script", () => {
  const settings = (outputIndex: number) =>
    settingsRefFor(
      {
        seedUtxo: { txHash: "00".repeat(32), outputIndex },
        authKeyHash: "00".repeat(28),
        applyDelay: 0,
      },
      0,
    );
  const contract = (outputIndex: number) =>
    new CampaignContract({
      provider: undefined as never,
      wallet: undefined as never,
      network: "preprod",
      settings: settings(outputIndex),
    });

  it("derives a policy and a testnet address", () => {
    const c = contract(0);
    expect(c.policyId).toMatch(/^[0-9a-f]{56}$/);
    expect(c.address.startsWith("addr_test")).toBe(true);
  });

  it("is bound to its Settings instance", () => {
    expect(contract(0).policyId).not.toBe(contract(1).policyId);
  });
});
