import { explorer } from "../config";

export type TxState = { kind: "idle" } | { kind: "busy"; label: string } | { kind: "done"; hash: string } | { kind: "error"; message: string };

export function TxStatus({ state }: { state: TxState }) {
  switch (state.kind) {
    case "idle":
      return null;
    case "busy":
      return <p className="muted">{state.label}…</p>;
    case "done":
      return (
        <p className="ok">
          Submitted{" "}
          <a href={explorer("transaction", state.hash)} target="_blank" rel="noreferrer">
            {state.hash.slice(0, 16)}…
          </a>
          . It shows up after the next block.
        </p>
      );
    case "error":
      return <p className="error">{state.message}</p>;
  }
}

/** Run a tx action and report it through `set`. */
export async function runTx(
  set: (s: TxState) => void,
  label: string,
  action: () => Promise<string>,
): Promise<void> {
  set({ kind: "busy", label });
  try {
    set({ kind: "done", hash: await action() });
  } catch (e) {
    set({ kind: "error", message: (e as Error).message ?? String(e) });
  }
}
