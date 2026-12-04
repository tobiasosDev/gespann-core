import { X } from "lucide-react";
import { type ReactNode, useCallback } from "react";
import { cn } from "../../cn.ts";
import { Button } from "./button.tsx";
import { openModal } from "./focus.ts";

/**
 * After a scroll to `el`, the row cut by the top edge of its scroll area moves down into full view: a scroll
 * that hits the end of the area leaves the row above `el` half under the edge otherwise.
 */
function wholeRowAtTop(el: HTMLElement): void {
  let area = el.parentElement;
  while (area && !/auto|scroll/.test(getComputedStyle(area).overflowY)) area = area.parentElement;
  if (!area) return;
  const top = area.getBoundingClientRect().top;
  for (const row of area.querySelectorAll<HTMLElement>("a, button")) {
    const r = row.getBoundingClientRect();
    if (r.bottom <= top + 1 || !r.height) continue;
    if (r.top < top - 1) area.scrollTop -= top - r.top;
    return;
  }
}

/**
 * A panel that slides over the page from the left, for navigation on narrow screens. Render it only
 * while open. It is modal: Escape, the close button and a tap beside it close it, and focus goes back
 * to the button that opened it. Every link inside closes it as well (after the link's own handler, so
 * an in-app link still navigates without a reload). `className` styles the panel (e.g. `night`).
 * `focus` names the id of what takes focus first instead of the close button, scrolled into view.
 */
export function Drawer({ label, onClose, focus, className, children }: { label: string; onClose: () => void; focus?: string; className?: string; children: ReactNode }) {
  // Stable, so a re-render does not close and open the dialog again.
  const open = useCallback(
    (d: HTMLDialogElement) => {
      const close = openModal(d);
      const first = focus ? d.ownerDocument.getElementById(focus) : null;
      if (first) {
        first.focus();
        first.scrollIntoView({ block: "start" });
        wholeRowAtTop(first);
      }
      return close;
    },
    [focus],
  );
  return (
    <dialog
      ref={open}
      aria-label={label}
      data-nav-drawer=""
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      className="fixed inset-0 m-0 h-dvh max-h-none w-screen max-w-none bg-transparent p-0 text-foreground backdrop:bg-transparent"
    >
      <button type="button" className="absolute inset-0 cursor-default bg-scrim/50" aria-label={`Close ${label.toLowerCase()}`} tabIndex={-1} onClick={onClose} />
      <div className={cn("absolute inset-y-0 left-0 w-72 max-w-[85vw] border-r border-border shadow-xl", className)} onClick={(e) => (e.target as HTMLElement).closest("a") && onClose()}>
        <Button variant="ghost" size="icon-touch" autoFocus className="absolute top-2 right-2 z-10 text-muted-foreground" aria-label={`Close ${label.toLowerCase()}`} onClick={onClose}>
          <X className="size-4" />
        </Button>
        {children}
      </div>
    </dialog>
  );
}
