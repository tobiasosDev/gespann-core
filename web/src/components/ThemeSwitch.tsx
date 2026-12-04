import { Monitor, Moon, Sun } from "lucide-react";
import { setTheme, type ThemeChoice, useTheme } from "../theme.ts";
import { Segmented } from "./ui.tsx";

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
