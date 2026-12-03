import { Monitor, Moon, Sun } from "lucide-react";
import { setTheme, type ThemeChoice, useTheme } from "../theme.ts";
import { Button, Segmented } from "./ui.tsx";

const ICON = { system: Monitor, light: Sun, dark: Moon } as const;
const NAME = { system: "Same as system", light: "Light", dark: "Dark" } as const;
const ORDER: ThemeChoice[] = ["system", "light", "dark"];

/** Light, dark or the system's setting, applied at once and remembered in this browser. */
export function ThemeSwitch() {
  const theme = useTheme();
  return (
    <Segmented<ThemeChoice>
      label="Theme"
      size="sm"
      value={theme}
      onChange={setTheme}
      options={ORDER.map((v) => {
        const I = ICON[v];
        return { value: v, title: NAME[v], label: <I className="size-3.5" aria-label={NAME[v]} /> };
      })}
    />
  );
}

/** The rail's narrow version: one button that steps through system, light and dark. */
export function ThemeCycle({ className }: { className?: string }) {
  const theme = useTheme();
  const next = ORDER[(ORDER.indexOf(theme) + 1) % ORDER.length] ?? "system";
  const I = ICON[theme];
  const label = `Theme: ${NAME[theme]}. Switch to ${NAME[next].toLowerCase()}`;
  return (
    <Button variant="ghost" size="icon" className={className} title={label} aria-label={label} onClick={() => setTheme(next)}>
      <I className="size-4" />
    </Button>
  );
}
