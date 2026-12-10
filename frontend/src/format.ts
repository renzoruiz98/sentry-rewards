const LOVELACE = 1_000_000n;

/** "12.5" ADA -> 12_500_000n lovelace. Rejects more than 6 decimals. */
export function parseAda(input: string): bigint {
  const m = /^(\d+)(?:\.(\d{1,6}))?$/.exec(input.trim());
  if (!m) throw new Error(`Invalid ADA amount "${input}"`);
  return BigInt(m[1]!) * LOVELACE + BigInt((m[2] ?? "").padEnd(6, "0"));
}

export function formatAda(lovelace: bigint): string {
  const whole = lovelace / LOVELACE;
  const frac = (lovelace % LOVELACE).toString().padStart(6, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole.toString();
}

export const formatTime = (ms: number) => new Date(ms).toLocaleString();

export const short = (s: string, n = 8) => (s.length > 2 * n ? `${s.slice(0, n)}…${s.slice(-n)}` : s);
