import { BrowserWallet } from "@meshsdk/core";
import { useEffect, useMemo, useState } from "react";

import { connect, type Session } from "./chain";
import { createProvider, deployment, network } from "./config";
import { short } from "./format";
import { Participant } from "./views/Participant";
import { Protocol } from "./views/Protocol";
import { Sponsor } from "./views/Sponsor";

type Tab = "participant" | "sponsor" | "protocol";

export function App() {
  const provider = useMemo(createProvider, []);
  const [wallets, setWallets] = useState<{ name: string; id: string; icon: string }[]>([]);
  const [session, setSession] = useState<Session | null>(null);
  const [tab, setTab] = useState<Tab>("participant");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    BrowserWallet.getAvailableWallets().then(setWallets, () => setWallets([]));
  }, []);

  if (!provider) {
    return (
      <Notice>
        No provider key. Copy <code>frontend/.env.example</code> to <code>.env.local</code> and set
        <code> VITE_BLOCKFROST_PROJECT_ID</code> or <code>VITE_DEMETER_API_KEY</code>.
      </Notice>
    );
  }
  if (!deployment) {
    return (
      <Notice>
        No deployment for {network}. Run <code>just -f off-chain/Justfile deploy</code> first; it
        writes <code>deployments/{network}.json</code>.
      </Notice>
    );
  }

  const record = deployment;
  const onConnect = async (id: string) => {
    setError(null);
    try {
      setSession(await connect(id, provider, record));
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <div className="app">
      <header>
        <h1>Sentry Rewards</h1>
        <span className="badge">{network}</span>
        <div className="spacer" />
        {session ? (
          <span className="mono" title={session.address}>
            {short(session.address, 12)}
          </span>
        ) : wallets.length === 0 ? (
          <span className="muted">No CIP-30 wallet found</span>
        ) : (
          wallets.map((w) => (
            <button key={w.id} onClick={() => onConnect(w.id)}>
              <img src={w.icon} alt="" width={16} height={16} /> {w.name}
            </button>
          ))
        )}
      </header>
      {error && <p className="error">{error}</p>}
      <nav>
        {(["participant", "sponsor", "protocol"] as const).map((t) => (
          <button key={t} className={t === tab ? "active" : ""} onClick={() => setTab(t)}>
            {t[0]!.toUpperCase() + t.slice(1)}
          </button>
        ))}
      </nav>
      <main>
        {tab === "protocol" && <Protocol provider={provider} deployment={deployment} />}
        {tab !== "protocol" && !session && <p className="muted">Connect a wallet to continue.</p>}
        {tab === "participant" && session && <Participant provider={provider} session={session} />}
        {tab === "sponsor" && session && (
          <Sponsor provider={provider} session={session} deployment={deployment} />
        )}
      </main>
    </div>
  );
}

function Notice({ children }: { children: React.ReactNode }) {
  return (
    <div className="app">
      <h1>Sentry Rewards</h1>
      <p>{children}</p>
    </div>
  );
}
