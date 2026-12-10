import { useCallback, useEffect, useState } from "react";
import type { Allocation } from "sentry-rewards-off-chain";

import { type CampaignView, keyCredential, listCampaigns, now, type Provider, readParams, send, type Session } from "../chain";
import type { DeploymentRecord } from "../config";
import { formatAda, formatTime, parseAda, short } from "../format";
import { runTx, type TxState, TxStatus } from "./TxStatus";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

type Props = { provider: Provider; session: Session; deployment: DeploymentRecord };

export function Sponsor({ provider, session, deployment }: Props) {
  const [campaigns, setCampaigns] = useState<CampaignView[] | null>(null);
  const [tx, setTx] = useState<TxState>({ kind: "idle" });

  const load = useCallback(async () => {
    const all = await listCampaigns(provider, deployment);
    setCampaigns(all.filter((c) => c.terms.sponsor.kind === "key" && c.terms.sponsor.hash === session.credential.hash));
  }, [provider, deployment, session]);

  useEffect(() => {
    load().catch((e) => setTx({ kind: "error", message: (e as Error).message }));
  }, [load]);

  const refreshLater = () => setTimeout(() => load(), 25_000);

  return (
    <section>
      <TxStatus state={tx} />
      <CreateForm
        busy={tx.kind === "busy"}
        onCreate={(form) =>
          runTx(setTx, "Building the campaign", async () => {
            const [{ params }, t] = await Promise.all([readParams(provider, deployment), now(provider)]);
            const start = t + form.startInMinutes * MINUTE;
            const end = start + form.vestingDays * DAY;
            const { built } = await session.contract.create(
              {
                sponsor: session.credential,
                rewardUnit: "lovelace",
                startTime: start,
                endTime: end,
                recoveryTime: end + params.minClaimWindowMs,
                maxAllocation: form.maxAllocation,
              },
              form.budget,
            );
            const hash = await send(built);
            refreshLater();
            return hash;
          })
        }
      />
      <h2>My campaigns</h2>
      {campaigns === null ? (
        <p className="muted">Loading…</p>
      ) : campaigns.length === 0 ? (
        <p className="muted">No campaigns sponsored by this wallet.</p>
      ) : (
        campaigns.map((c) => (
          <CampaignCard
            key={c.id}
            campaign={c}
            busy={tx.kind === "busy"}
            onAllocate={(allocations) =>
              runTx(setTx, "Building the allocation", async () => {
                const [{ params }, t] = await Promise.all([readParams(provider, deployment), now(provider)]);
                const hash = await send(
                  await session.contract.allocate({
                    campaign: c.utxo,
                    allocations,
                    feeBps: params.feeBps,
                    feeAddress: params.feeAddress,
                    now: t,
                  }),
                );
                refreshLater();
                return hash;
              })
            }
            onClose={() =>
              runTx(setTx, "Closing the campaign", async () => {
                const hash = await send(await session.contract.close(c.utxo));
                refreshLater();
                return hash;
              })
            }
          />
        ))
      )}
      <button className="link" onClick={() => load()}>
        Refresh
      </button>
    </section>
  );
}

type CreateInput = { budget: bigint; maxAllocation: bigint; startInMinutes: number; vestingDays: number };

function CreateForm({ busy, onCreate }: { busy: boolean; onCreate: (f: CreateInput) => void }) {
  const [budget, setBudget] = useState("100");
  const [max, setMax] = useState("20");
  const [startIn, setStartIn] = useState("5");
  const [days, setDays] = useState("7");
  const [error, setError] = useState<string | null>(null);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const f = {
        budget: parseAda(budget),
        maxAllocation: parseAda(max),
        startInMinutes: Number(startIn),
        vestingDays: Number(days),
      };
      if (!(f.startInMinutes >= 0) || !(f.vestingDays > 0)) throw new Error("Check the schedule");
      setError(null);
      onCreate(f);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  return (
    <form onSubmit={submit} className="card">
      <h2>New campaign (ADA)</h2>
      <label>
        Budget <input value={budget} onChange={(e) => setBudget(e.target.value)} /> ADA
      </label>
      <label>
        Max per participant <input value={max} onChange={(e) => setMax(e.target.value)} /> ADA
      </label>
      <label>
        Vesting starts in <input value={startIn} onChange={(e) => setStartIn(e.target.value)} /> min
      </label>
      <label>
        Vesting lasts <input value={days} onChange={(e) => setDays(e.target.value)} /> days
      </label>
      {error && <p className="error">{error}</p>}
      <button disabled={busy}>Create</button>
    </form>
  );
}

/** One "addr_test1... 12.5" per line. */
function parseAllocations(text: string): Allocation[] {
  return text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => {
      const [address, amount] = line.split(/[\s,]+/);
      if (!address || !amount) throw new Error(`Expected "address amount": ${line}`);
      return { beneficiary: keyCredential(address), amount: parseAda(amount) };
    });
}

function CampaignCard(props: {
  campaign: CampaignView;
  busy: boolean;
  onAllocate: (a: Allocation[]) => void;
  onClose: () => void;
}) {
  const { id, terms, budget } = props.campaign;
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);

  const allocate = () => {
    try {
      const list = parseAllocations(text);
      if (list.length === 0) throw new Error("Add at least one participant");
      setError(null);
      props.onAllocate(list);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <div className="card">
      <h3 className="mono">{short(id, 10)}</h3>
      <p>
        Budget left: <b>{formatAda(budget)} ADA</b> · max {formatAda(terms.maxAllocation)} ADA per participant
      </p>
      <p className="muted">
        Vesting {formatTime(terms.startTime)} → {formatTime(terms.endTime)} · sponsor can recover unclaimed funds after{" "}
        {formatTime(terms.recoveryTime)}
      </p>
      <textarea
        rows={3}
        placeholder={"addr_test1... 10\naddr_test1... 2.5"}
        value={text}
        onChange={(e) => setText(e.target.value)}
      />
      {error && <p className="error">{error}</p>}
      <div className="row">
        <button disabled={props.busy} onClick={allocate}>
          Allocate
        </button>
        <button className="secondary" disabled={props.busy} onClick={props.onClose}>
          Close campaign
        </button>
      </div>
    </div>
  );
}
