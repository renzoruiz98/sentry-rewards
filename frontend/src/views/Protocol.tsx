import { useEffect, useState } from "react";
import type { ProtocolParams } from "sentry-rewards-off-chain";

import { readParams, type Provider } from "../chain";
import { type DeploymentRecord, explorer } from "../config";
import { formatTime } from "../format";

const DAY = 86_400_000;

export function Protocol({ provider, deployment }: { provider: Provider; deployment: DeploymentRecord }) {
  const [state, setState] = useState<{ params: ProtocolParams; pending: { applyAfter: number } | null } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    readParams(provider, deployment).then(setState, (e) => setError((e as Error).message));
  }, [provider, deployment]);

  const scripts: [string, string, string][] = [
    ["Campaign validator", deployment.campaign.scriptHash, deployment.campaign.address],
    ["Vesting (contracts-library)", deployment.vesting.scriptHash, deployment.vesting.address],
    ["Settings (contracts-library)", deployment.settings.policyId, deployment.settings.address],
  ];

  return (
    <section>
      <h2>Protocol settings</h2>
      {error && <p className="error">{error}</p>}
      {state && (
        <dl>
          <dt>Status</dt>
          <dd>{state.params.paused ? "Paused" : "Active"}</dd>
          <dt>Platform fee</dt>
          <dd>{(state.params.feeBps / 100).toFixed(2)}% of each allocation</dd>
          <dt>Fee address</dt>
          <dd className="mono">{state.params.feeAddress}</dd>
          <dt>Minimum claim window</dt>
          <dd>{state.params.minClaimWindowMs / DAY} days after a campaign ends</dd>
          {state.pending && (
            <>
              <dt>Pending change</dt>
              <dd>applies after {formatTime(state.pending.applyAfter)}</dd>
            </>
          )}
        </dl>
      )}
      <h2>Scripts on {deployment.network}</h2>
      <table>
        <thead>
          <tr>
            <th>Script</th>
            <th>Hash / policy id</th>
            <th>Address</th>
          </tr>
        </thead>
        <tbody>
          {scripts.map(([name, hash, address]) => (
            <tr key={name}>
              <td>{name}</td>
              <td className="mono">{hash}</td>
              <td className="mono">
                <a href={explorer("address", address)} target="_blank" rel="noreferrer">
                  {address.slice(0, 24)}…
                </a>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="muted">Deployed {formatTime(Date.parse(deployment.deployedAt))}.</p>
    </section>
  );
}
