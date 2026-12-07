import type { ReactNode } from "react";
import { cn } from "../../cn.ts";
import { moveFocus } from "./choice.tsx";

export interface TabItem<V extends string> {
  value: V;
  label: ReactNode;
  /** A count or small badge after the label. */
  extra?: ReactNode;
}

/**
 * Switches what one area shows (the proof: screenshots, video, log). The panel below is the
 * caller's; give it `id={tabPanelId(idBase)}` and `role="tabpanel"`. Arrow keys move between tabs.
 * For moving between pages use links, not tabs. 44 px high on phones (the list scrolls sideways,
 * so an invisible hit area would be clipped).
 */
export function Tabs<V extends string>({ label, items, value, onChange, idBase, className }: { label: string; items: TabItem<V>[]; value: V; onChange: (v: V) => void; idBase: string; className?: string }) {
  return (
    <div
      role="tablist"
      aria-label={label}
      className={cn("flex max-w-full gap-1 overflow-x-auto", className)}
      onKeyDown={(e) => {
        const v = moveFocus(e, "[role=tab]")?.dataset.value as V | undefined;
        if (v) onChange(v);
      }}
    >
      {items.map((t) => {
        const on = t.value === value;
        return (
          <button
            key={t.value}
            type="button"
            role="tab"
            id={`${idBase}-tab-${t.value}`}
            aria-selected={on}
            aria-controls={tabPanelId(idBase)}
            data-value={t.value}
            tabIndex={on ? 0 : -1}
            onClick={() => onChange(t.value)}
            className={cn("inline-flex h-11 sm:h-8 shrink-0 cursor-pointer items-center gap-2 rounded-md px-3 text-body whitespace-nowrap transition-colors", on ? "bg-accent font-medium text-foreground" : "text-muted-foreground hover:text-foreground")}
          >
            {t.label}
            {t.extra}
          </button>
        );
      })}
    </div>
  );
}

export const tabPanelId = (idBase: string) => `${idBase}-panel`;
