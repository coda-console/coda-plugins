import type { Item } from "coda/view";

export interface Source { name: string; on: boolean }

export function Row({ source, onToggle }: { source: Item<Source>; onToggle: () => void }) {
  return (
    <li>
      <span>{source.spec.name}</span>
      <button onClick={onToggle}>{source.spec.on ? "停用" : "启用"}</button>
    </li>
  );
}
