import type { UTxO } from "@meshsdk/core";
import { useCallback, useEffect, useState } from "react";
import { CampaignContract, decodeVestingDatum } from "sentry-rewards-off-chain";

import { now, type Provider, send, type Session } from "../chain";
import { formatAda, formatTime } from "../format";
import { runTx, type TxState, TxStatus } from "./TxStatus";

type Row = { utxo: UTxO; total: bigint; held: bigint; claimable: bigint; start: number; end: number; unit: string };

export function Participant({ provider, session }: { provider: Provider; session: Session }) {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [tx, setTx] = useState<TxState>({ kind: "idle" });

  const load = useCallback(async () => {
    const [utxos, t] = await Promise.all([
      session.contract.allocationsOf(session.credential),
      now(provider),
    ]);
    setRows(
      utxos.map((utxo) => {
        const d = decodeVestingDatum(utxo.output.plutusData!);
        const a = d.vesting[0]!;
        const unit = a.policyId === "" ? "lovelace" : a.policyId + a.assetName;
        const held = BigInt(utxo.output.amount.find((x) => x.unit === unit)?.quantity ?? "0");
        return {
          utxo,
          total: a.total,
          held,
          claimable: CampaignContract.claimable(utxo, t),
          start: d.startTime,
          end: d.endTime,
          unit,
        };
      }),
    );
  }, [provider, session]);

  useEffect(() => {
    load().catch((e) => setTx({ kind: "error", message: (e as Error).message }));
  }, [load]);

  const claim = (utxo: UTxO) =>
    runTx(setTx, "Waiting for the wallet", async () => {
      const hash = await send(await session.contract.claim(utxo, await now(provider)));
      setTimeout(() => load(), 25_000);
      return hash;
    });

  return (
    <section>
      <h2>My rewards</h2>
      <TxStatus state={tx} />
      {rows === null ? (
        <p className="muted">Loading…</p>
      ) : rows.length === 0 ? (
        <p className="muted">No allocations for this wallet.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Allocated</th>
              <th>Still locked</th>
              <th>Vesting</th>
              <th>Progress</th>
              <th>Claimable</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const pct = Number(((r.total - r.held + r.claimable) * 100n) / r.total);
              const ada = r.unit === "lovelace";
              return (
                <tr key={`${r.utxo.input.txHash}#${r.utxo.input.outputIndex}`}>
                  <td>{ada ? `${formatAda(r.total)} ADA` : r.total.toString()}</td>
                  <td>{ada ? formatAda(r.held) : r.held.toString()}</td>
                  <td>
                    {formatTime(r.start)} → {formatTime(r.end)}
                  </td>
                  <td>
                    <progress max={100} value={pct} /> {pct}%
                  </td>
                  <td>{ada ? formatAda(r.claimable) : r.claimable.toString()}</td>
                  <td>
                    <button disabled={r.claimable === 0n || tx.kind === "busy"} onClick={() => claim(r.utxo)}>
                      Claim
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      <button className="link" onClick={() => load()}>
        Refresh
      </button>
    </section>
  );
}
