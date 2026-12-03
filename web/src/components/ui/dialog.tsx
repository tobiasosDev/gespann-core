import { X } from "lucide-react";
import { type ReactNode, useId } from "react";
import { cn } from "../../cn.ts";
import { Button } from "./button.tsx";
import { openModal } from "./focus.ts";

/**
 * A modal question that blocks the page until answered. Render it only while it is open; closing
 * means the parent stops rendering it (`onClose`). The browser traps focus and Escape calls `onClose`,
 * unless `required` is set (then only the buttons close it). When it closes, focus goes back to the
 * element that opened it. Actions go right, the main one last.
 */
export function Dialog({ title, description, children, actions, onClose, required, className }: { title: ReactNode; description?: ReactNode; children?: ReactNode; actions?: ReactNode; onClose: () => void; required?: boolean; className?: string }) {
  const id = useId();
  return (
    <dialog
      ref={openModal /* a ref with a cleanup: opens on mount, closes and returns focus on unmount */}
      aria-labelledby={`${id}-t`}
      aria-describedby={description ? `${id}-d` : undefined}
      onCancel={(e) => {
        e.preventDefault();
        if (!required) onClose();
      }}
      className={cn("m-auto w-[min(28rem,calc(100vw-2rem))] max-h-[calc(100dvh-2rem)] overflow-auto rounded-lg border border-border bg-card p-0 text-foreground shadow-xl backdrop:bg-background/80", className)}
    >
      <div className="space-y-3 p-5">
        <div className="flex items-start justify-between gap-4">
          <h2 id={`${id}-t`} className="text-title font-semibold">
            {title}
          </h2>
          {!required && (
            <Button variant="ghost" size="icon-sm" className="-mt-1 -mr-2 text-muted-foreground" aria-label="Close" onClick={onClose}>
              <X className="size-4" />
            </Button>
          )}
        </div>
        {description && (
          <p id={`${id}-d`} className="text-body text-muted-foreground">
            {description}
          </p>
        )}
        {children}
        {actions && <div className="flex flex-wrap justify-end gap-2 pt-2">{actions}</div>}
      </div>
    </dialog>
  );
}
