import type { Viewport } from "../api.ts";
import { Chip, cn } from "./ui.tsx";

/** Pixels on the page per CSS pixel of a size: the tallest phone is about 20 px high, the largest desktop about 45 px wide. */
const SCALE = 0.0234;

/**
 * The sizes the tester checks every PR at, as chips. Each carries its outline drawn to the same scale,
 * so a phone stands small next to a large desktop. A click switches a size on or off.
 */
export function ScreenSizes({ presets, selected, disabled, onChange }: { presets: Viewport[]; selected: string[]; disabled?: boolean; onChange: (next: string[]) => void }) {
  const tallest = Math.max(...presets.map((v) => v.height)) * SCALE;
  const toggle = (id: string) => onChange(selected.includes(id) ? selected.filter((s) => s !== id) : [...selected, id]);
  return (
    <div role="group" aria-label="Screen sizes to test" className="flex flex-wrap gap-2">
      {presets.map((v) => {
        const on = selected.includes(v.id);
        return (
          <Chip key={v.id} on={on} disabled={disabled} onChange={() => toggle(v.id)} className="h-auto min-h-8 gap-2 py-1">
            <span aria-hidden="true" className="flex shrink-0 items-end" style={{ height: tallest }}>
              <span className={cn("block rounded-xs border transition-colors", on ? "border-foreground" : "border-dashed border-muted-foreground")} style={{ width: v.width * SCALE, height: v.height * SCALE }} />
            </span>
            <span>{v.name}</span>
            <span className="font-mono text-small font-normal text-muted-foreground tabular-nums">
              {v.width} × {v.height}
            </span>
          </Chip>
        );
      })}
    </div>
  );
}
