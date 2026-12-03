import { cva, type VariantProps } from "class-variance-authority";
import type { AnchorHTMLAttributes, ButtonHTMLAttributes } from "react";
import { cn } from "../../cn.ts";

/**
 * The one button look. `default` is the page's main action (one per view), `outline` a second one,
 * `ghost` a quiet one in a row or toolbar, `danger` one that deletes or stops. `icon` is a square
 * button for a single glyph; give it an `aria-label`.
 */
export const buttonClass = cva(
  "inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-md text-body font-medium transition-colors disabled:pointer-events-none disabled:opacity-40 aria-disabled:pointer-events-none aria-disabled:opacity-40",
  {
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground hover:opacity-90",
        outline: "border border-border bg-card hover:bg-accent",
        ghost: "hover:bg-accent",
        danger: "border border-border text-bad hover:bg-accent",
      },
      size: { sm: "h-8 px-3", md: "h-9 px-3.5", icon: "size-9", "icon-sm": "size-8" },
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
