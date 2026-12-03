# Web app design system

Read this before you change anything in `web/`. Pages compose the primitives below and add only layout (grid, flex, gap, width). Every primitive is in the gallery: `npm run dev:web`, then open `http://localhost:5173/ui/` (add `?theme=light` for the light tokens). The gallery is dev only and never ships.

## Tokens

All in `web/src/index.css`. Use them by name; never write a colour or a font size.

| Kind | Tokens |
|---|---|
| Surfaces | `background` (page), `card` (raised surface), `muted` (quiet fill), `accent` (hover, selected) |
| Text | `foreground`, `muted-foreground` (secondary text), `primary` / `primary-foreground` (main button) |
| Lines | `border`, `input` (field border) |
| Status | `ok`, `bad`, `warn`, `info`; tints with opacity, e.g. `bg-ok/10`, `border-bad/30` |
| Type | `text-title` (page and dialog titles), `text-body` (almost everything), `text-small` (secondary text, column headers, code), `text-label` (badges, chart ticks) |
| Fonts | `font-sans` (Geist), `font-mono` (Geist Mono: only what users copy, such as branches, ids, commands) |
| Breakpoints | Tailwind's `sm` `md` `lg`, plus `sidebar` (90rem) and `panel` (112.5rem) |

Light and dark use the same token names (`:root` and `.dark`), so a component never says which theme it is in.

## Primitives

Import from `web/src/components/ui.tsx`. Each lives in `web/src/components/ui/<file>.tsx`.

| Primitive | Use it for |
|---|---|
| `Button`, `LinkButton` | Actions. `default` for the one main action of a view, `outline` for a second, `ghost` in rows and toolbars, `danger` to delete or stop. `size`: `md`, `sm`, `icon`, `icon-sm` (give icon buttons an `aria-label`). `md` and `icon` are 44 px high on phones. |
| `Badge` | A short state next to a name ("in the recipe"). Not for run or PR states. |
| `OutcomeBadge` | How a run, PR or job stands, in the words of `outcome.ts`. |
| `VerdictMark` | The verdict itself, the first thing to read on a run. The only place capitals are used. |
| `OutcomeIcon` | The outcome's glyph in its tone, e.g. in front of each check. |
| `Card`, `CardHeader` | A bordered surface for one thing (a setup step, a report). Not for every block. |
| `PageHeader` | The top of every page: the only `h1`, a line of context, the page's actions (they wrap on phones). |
| `Section` | A titled part of a page (`level` 2) or of a part (`level` 3), with an optional description and action. |
| `Toolbar` | The row above a list: filters left, actions right; wraps on phones. |
| `List`, `ListRow` | A bordered list of rows of different shape. A badge in `end` stays beside the text; set `stack` when `end` holds buttons. |
| `DataTable` | Rows with the same columns. A table where it has 40rem of its own width, labelled blocks below that. |
| `Field` | Label, hint and error around one control; the control inside takes over its id and description. |
| `Input`, `Select`, `Textarea` | Text entry and one-of-many from a long list. 44 px high on phones, 36 px from `sm`. On `Select`, `className` styles the select itself; `wrapperClassName` places it (width, flex). |
| `Segmented` | One of two to four short options, applied at once (Web app / iOS app). Arrow keys move. In a form: `name`, `defaultValue`. |
| `Chip` | An option that can be on together with others (branches, screen sizes). In a form: `name`, `value`, `defaultOn`. |
| `RadioList` | One of several options that each need a sentence (the model). Native radios underneath. In a form: `name`, `defaultValue`, `required`. |
| `Switch` | On or off, applied at once (a mail, the merge gate). Never a "Turn on" button. A native checkbox with `role="switch"`, so it also works in a form. |
| `Checkbox` | A box saved with its form. Takes every native input attribute (`name`, `value`, `defaultChecked`, `required`, `form`). |
| `Tabs` | Switches what one area shows (screenshots, video, log). For moving between pages use links. |
| `Dialog` | A modal question. Render it only while open; `required` stops Escape from closing it. On close, focus goes back to the element that opened it. |
| `Notice` | One sentence about what happened or what is in the way, inline: replaces `<p className="text-bad">`. |
| `EmptyState` | Nothing here yet, and the one action that fills it. |
| `ErrorState` | Loading failed, said by its HTTP `status`: offline and server errors get Try again (amber, never red), a 401 "You are signed out" with Sign in again, a 404 or 403 the way back you pass in `back`. `what` names the thing with its article ("the run", "your settings"); `page` makes it the page's `h1`. |
| `Loading` | Placeholder lines, invisible for the first 300 ms. Replaces "Loading…". `page` is the shape of a whole page. |
| `Mono`, `Log` | Something to copy inline; raw output in a scrolling block. |

## Outcome vocabulary

One source: `web/src/outcome.ts` (`OUTCOMES`, `outcomeOf(run)`, `countText`). It has no React, so the server and tests import it too. `test/outcome.test.ts` and `test/comment.test.ts` check that the PR comment uses the same words and status icons.

| Key | Word | Mark | Tone | Means |
|---|---|---|---|---|
| `pass` | Passed | PASS | ok | The tester checked the change and everything it tried worked. |
| `fail` | Failed | FAIL | bad | The tester found something in the change that does not work. |
| `blocked` | Blocked | BLOCKED | warn | The copy of the app was missing something (data, a key, a service). |
| `skip` | Skipped | SKIP | muted | Nothing in this change needed a test in the app. |
| `error` | Could not test | | muted | gespann broke off before a verdict. Not a verdict on the PR. |
| `conflict` | Merge conflict | | muted | The PR does not merge onto its base; nothing was tested. |
| `running` | Running | | info | The tester is working through the change now. |
| `queued` | Queued | | muted | The run waits for a free sandbox. |
| `waiting` | Waiting for checks | | muted | The run starts once the PR's other checks have passed. |
| `superseded` | Superseded | | muted | A newer push replaced this run before it finished. |
| `cancelled` | Cancelled | | muted | Someone stopped this run before it finished. |

Words are sentence case everywhere ("2 passed, 1 failed" inside a sentence). Capitals appear only as the mark inside `VerdictMark`. A gespann error is never red: red means the PR is broken. It shows the hollow dashed grey ring (`CircleDashed`, the comment's `untested` icon), never the Skipped icon, which is a verdict.

## Rules

1. Colours, font sizes and radii come from tokens. No hex, `rgb()`, Tailwind palette colours (`bg-red-500`, `text-white`) or `text-sm`/`text-xl`/`text-[…]` outside `index.css`.
2. Pages build no controls of their own: no raw `<button>`, `<input>`, `<select>`, `<textarea>`, `<dialog>` or `role="tab|radio|switch"`. If a primitive is missing, add it to `components/ui/` with a gallery entry, then use it.
3. Arbitrary values and properties (`w-[…]`, `pl-[…]`, `bg-foreground/[0.04]`, `[overflow-wrap:anywhere]`) belong in primitives, not in pages. Grid templates (`grid-cols-[…]`) and container-query breakpoints (`@min-[40rem]:`) are layout and fine in pages.
4. Every page and block that loads has all three states: `Loading`, `ErrorState` (with Try again), and an `EmptyState` that says what to do. A page or block that reads one `useResource` path gets the first two from `PageState` (`components/states.tsx`) in one line; `NotFound` is the page for an address that shows nothing.
5. Every primitive works from 320 px to wide screens, by keyboard, with the visible focus ring (`index.css`), and with reduced motion. On phones everything a thumb taps is at least 44 × 44 px: fields and `md` buttons grow, smaller controls carry the invisible hit area `ui-hit` (`ui.css`).
6. Form controls work both ways: controlled (`value`/`checked` with `onChange`) and in a plain `<form>` read with `FormData` (`name` and a default). A primitive that takes `className` puts it on the element a caller would size.
7. Words: name things as users see them, active voice, sentence case. An action keeps its name from button to confirmation.
8. Check a UI change at 375, 768, 1280 and 1920 px, light and dark, before you open the PR.

## The check

`npm run lint` runs `scripts/ui-lint.ts` (also alone: `npm run ui-lint`), so CI enforces rules 1 to 3 everywhere in `web/src` except `components/ui/`. `web/ui-lint-allow.json` lists each violation that existed when the check came in: its file, rule, the offending text and the line it sits on. It only shrinks:

- A violation the list does not hold fails the check, with its line and the fix.
- The list follows violations by what they are, not only by file, so splitting or moving a file needs no new allowance. A violation counts as listed when the same rule and text sit in the same file (on the same or an edited line), or else in another file (a line that was moved, as is or edited). The same file always comes first, so a new violation is reported where it was added. Each entry allows one hit, so no rule and no text ever gets more than it had.
- CI fails when an allowlist entry is unused or the listed file or source line has changed. Run `npm run ui-lint -- --update` and commit the list with the code change. The update drops fixed cases and records moves and edits to listed lines. It never adds allowances.
- Never add to the list by hand to get a page through. Use a token or a primitive; if one is missing, add it to `components/ui/`.
