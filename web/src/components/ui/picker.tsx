import { Search, X } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useId, useState } from "react";
import { cn } from "../../cn.ts";
import { Button } from "./button.tsx";
import { openModal } from "./focus.ts";

export interface PickerItem {
  id: string;
  /** What the row shows. */
  label: ReactNode;
  /** Beside the label, right: a state word. */
  end?: ReactNode;
  /** The thing that is open now: marked, and read out as current. */
  current?: boolean;
}

export interface PickerGroup {
  key: string;
  /** Null: rows without a heading. */
  title: string | null;
  items: PickerItem[];
}

/**
 * Find one of many things by typing and jump to it: a search field over a list of options (the ARIA
 * combobox pattern) in a modal. Arrow keys move through the options, Page keys by ten, Enter picks, Escape
 * or a click outside closes; the pointer works too. Render it only while open: focus starts in the field
 * and goes back to where it was when it closes. The caller filters (`query`, `onQuery`) and says in
 * `status` how many match, which a screen reader hears as the list changes.
 */
export function Picker({
  label,
  field,
  placeholder,
  query,
  onQuery,
  groups,
  status,
  empty,
  footer,
  keys,
  onPick,
  onClose,
  className,
}: {
  label: string;
  /** The field's name for screen readers, e.g. "Find a project". */
  field: string;
  placeholder?: string;
  query: string;
  onQuery: (q: string) => void;
  groups: PickerGroup[];
  status: ReactNode;
  /** Shown instead of the list when nothing matches. */
  empty: ReactNode;
  footer?: ReactNode;
  /** Keyboard help in the footer's place, shown from `lg` only: touch screens have no arrow keys. */
  keys?: ReactNode;
  onPick: (id: string) => void;
  onClose: () => void;
  className?: string;
}) {
  const uid = useId();
  const items = groups.flatMap((g) => g.items);
  const [active, setActive] = useState(0);
  // A new search starts at its best match.
  const [searched, setSearched] = useState(query);
  if (searched !== query) {
    setSearched(query);
    setActive(0);
  }
  const at = Math.min(active, Math.max(0, items.length - 1));
  const optionId = (i: number) => `${uid}-o${i}`;

  const move = (to: number) => {
    if (!items.length) return;
    const next = ((to % items.length) + items.length) % items.length;
    setActive(next);
    document.getElementById(optionId(next))?.scrollIntoView({ block: "nearest" });
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    const step = { ArrowDown: 1, ArrowUp: -1, PageDown: 10, PageUp: -10 }[e.key];
    if (step !== undefined) {
      e.preventDefault();
      // Page keys stop at the ends; arrows go round.
      move(Math.abs(step) > 1 ? Math.max(0, Math.min(items.length - 1, at + step)) : at + step);
    } else if (e.key === "Enter" && !e.nativeEvent.isComposing) {
      e.preventDefault();
      const item = items[at];
      if (item) onPick(item.id);
    }
  };

  let index = -1;
  return (
    <dialog
      ref={openModal}
      aria-label={label}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      // A click on the backdrop lands on the dialog itself.
      onClick={(e) => e.target === e.currentTarget && onClose()}
      className={cn(
        "fixed inset-x-0 top-0 bottom-auto m-0 mx-auto flex max-h-dvh w-full max-w-none flex-col overflow-hidden border-b border-border bg-card p-0 text-foreground shadow-xl backdrop:bg-scrim/40 sm:top-16 sm:max-h-[min(34rem,calc(100dvh-6rem))] sm:w-[min(28rem,calc(100vw-2rem))] sm:rounded-lg sm:border",
        className,
      )}
    >
      {/* The field shows focus by the line under it, not a ring around the text alone. */}
      <div className="flex items-center gap-2 border-b-2 border-border px-3 focus-within:border-info">
        <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        {/* No autoFocus: opening the dialog focuses this first field, after openModal noted where focus was. */}
        <input
          type="text"
          role="combobox"
          aria-label={field}
          aria-expanded="true"
          aria-controls={`${uid}-list`}
          aria-autocomplete="list"
          aria-activedescendant={items.length ? optionId(at) : undefined}
          aria-describedby={`${uid}-status`}
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          enterKeyHint="go"
          placeholder={placeholder}
          value={query}
          onChange={(e) => onQuery(e.target.value)}
          onKeyDown={onKeyDown}
          className="ui-picker-field h-12 min-w-0 flex-1 bg-transparent text-body placeholder:text-muted-foreground"
        />
        {/* Touch screens have no Escape key: an X with its word, 44 px; "Esc" from `lg`, where a keyboard is usual. */}
        <Button variant="ghost" size="touch" className="-mr-1.5 px-2.5 text-small text-muted-foreground lg:h-8" onClick={onClose} aria-label="Close">
          <X className="size-4 lg:hidden" aria-hidden="true" />
          <span className="lg:hidden">Close</span>
          <span className="hidden lg:inline">Esc</span>
        </Button>
      </div>
      <p id={`${uid}-status`} role="status" className="px-3 pt-2 pb-1 text-small text-muted-foreground">
        {status}
      </p>
      <div id={`${uid}-list`} role="listbox" aria-label={label} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-1.5 pb-1.5">
        {!items.length && <p className="px-2 py-3 text-body text-muted-foreground">{empty}</p>}
        {groups.map((g) => (
          <div key={g.key} role="group" aria-labelledby={g.title ? `${uid}-${g.key}` : undefined}>
            {g.title && (
              <p id={`${uid}-${g.key}`} role="presentation" className="truncate px-2 pt-2.5 pb-1 text-small font-medium text-muted-foreground">
                {g.title}
              </p>
            )}
            {g.items.map((item) => {
              const i = ++index;
              const on = i === at;
              return (
                <div
                  key={item.id}
                  id={optionId(i)}
                  role="option"
                  aria-selected={on}
                  aria-current={item.current ? "true" : undefined}
                  data-current={item.current ? "" : undefined}
                  onMouseMove={() => i !== at && setActive(i)}
                  onClick={() => onPick(item.id)}
                  className={cn("flex min-h-11 cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-body lg:min-h-9", on && "bg-accent", item.current && "ui-selected")}
                >
                  <span className="min-w-0 flex-1">{item.label}</span>
                  {item.end}
                </div>
              );
            })}
          </div>
        ))}
      </div>
      {footer ? <div className="border-t border-border px-3 py-2 text-small text-muted-foreground">{footer}</div> : keys && <div className="hidden border-t border-border px-3 py-2 text-small text-muted-foreground lg:block">{keys}</div>}
    </dialog>
  );
}
