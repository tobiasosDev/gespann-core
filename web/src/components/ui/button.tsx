import { cva, type VariantProps } from "class-variance-authority";
import type { AnchorHTMLAttributes, ButtonHTMLAttributes } from "react";
import { cn } from "../../cn.ts";
import "./ui.css";

/**
 * The one button look. `default` is the page's main action (one per view), `outline` a second one,
 * `ghost` a quiet one in a row or toolbar, `danger` one that deletes or stops. `icon` is a square
 * button for a single glyph; give it an `aria-label`. On phones `md` and `icon` are 44 px high; `sm`
 * and `icon-sm` keep their look and get an invisible 44 px hit area (`ui-hit`). `touch` and `icon-touch`
 * stay 44 px up to `lg`, for controls of the top bar and the drawer that tablets show as well.
 */
export const buttonClass = cva(
  "inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-md text-body font-medium transition-colors disabled:pointer-events-none disabled:opacity-40 aria-disabled:pointer-events-none aria-disabled:opacity-40",
  {
    variants: {
      variant: {
        // Forced colours drop the fill: a thicker border keeps the main action apart from an outlined one.
        default: "bg-primary text-primary-foreground hover:opacity-90 forced-colors:border-2",
        outline: "border border-border bg-card hover:bg-accent",
        ghost: "hover:bg-accent",
        danger: "border border-border text-bad hover:bg-accent",
      },
      size: { sm: "ui-hit relative h-8 px-3", md: "h-11 sm:h-9 px-3.5", icon: "size-11 sm:size-9", "icon-sm": "ui-hit relative size-8", touch: "h-11 px-3.5 lg:h-9", "icon-touch": "size-11 lg:size-9" },
    },
    defaultVariants: { variant: "default", size: "md" },
  },
);

export type ButtonStyle = VariantProps<typeof buttonClass>;

export function Button({ className, variant, size, ...p }: ButtonHTMLAttributes<HTMLButtonElement> & ButtonStyle) {
  return <button className={cn(buttonClass({ variant, size }), className)} {...p} />;
}

/** A link that looks like a button: for leaving the app (GitHub, a sign-in) or downloading. */
export function LinkButton({ className, variant, size, ...p }: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string } & ButtonStyle) {
  return <a className={cn(buttonClass({ variant, size }), className)} {...p} />;
}
