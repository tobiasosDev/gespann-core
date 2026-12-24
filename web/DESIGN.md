# Web app design system

Read this before you change anything in `web/`. Pages compose the primitives below and add only layout (grid, flex, gap, width). Every primitive is in the gallery: `npm run dev:web`, then open `http://localhost:5173/ui/` (its theme switch shows both themes). The gallery is dev only and never ships.

## Look: paper and night

The app wears the look of gespann.app, so the landing page and the product read as one system (cloud `docs/DESIGN.md` describes the landing side). By day cool paper, after dark indigo night; the sidebar is night indigo in both. Indigo is the one accent. Archivo carries the text, Geist Pixel only the page titles gespann names ("Projects", "Settings") and verdict words ("Failed" in a run's verdict band, the mark in `VerdictMark`), Fragment Mono what users copy. A user's own words (a PR title, a repository name) stay in Archivo.

The theme follows the system. The switch at the foot of the sidebar (also in the phone's drawer) picks light or dark and is remembered in this browser (`localStorage` key `gespann-theme`, `web/src/theme.ts`). `web/public/theme.js` runs in the `<head>` before the first paint and sets the `dark` class, so a reload never flashes the other theme; it is a file, not inline, because the CSP allows no inline script. Changing the theme has no transition, so it also respects reduced motion.

Customer media never sit straight on the tinted paper or night: every screenshot, recording, GIF, size cut, "all sizes" view, thumbnail and setup screenshot sits on a neutral `mat` (white by day, neutral grey by night) inside a `border-border` frame, and so does the gap before it loads, its letterbox bars and a broken file. One frame does this for all of them: `MediaImage`, `MediaVideo` and `MediaFrame` (`components/ui/media.tsx`); a new kind of media uses them and cannot land on the wrong ground. The public release notes page (`src/server/releases.ts`) uses the same mat. `test/browser/media.spec.mjs` walks every image and video of a completed run and of the notes page in both themes and checks the ground against the two mat values.

The full-screen screenshot viewer is the one exception, on purpose: it is the dark `stage` in both themes, because a screenshot at full size reads best on dark and the dark surround does not compete with the customer's colours. It carries the `dark` class, so its status icons and text use the night values in both themes, and its frames say `surface="stage"`.

## Tokens

All in `web/src/index.css`. Use them by name; never write a colour or a font size.

| Kind | Tokens |
|---|---|
| Surfaces | `background` (page), `card` (raised surface), `muted` (quiet fill), `accent` (hover, selected) |
| Text | `foreground`, `muted-foreground` (secondary text), `primary` / `primary-foreground` (main button, the open page in the sidebar) |
| Lines | `border`, `input` (field border, 3:1 against `card`) |
| Status | `ok`, `bad`, `warn`, `info`, each with a `-soft` fill (`bg-bad-soft text-bad`): the status colour reads at 4.5:1 or more on its soft fill, on `background` and on `card`, in both themes. Opacity tints (`border-bad/30`) are for lines only. |
| Media | `mat` (the frame around customer media, through `MediaFrame`), `stage` / `stage-foreground` (the full-screen viewer, controls over media), `scrim` (behind a dialog or the mobile drawer, with opacity: `bg-scrim/50`) |
| Art | `art`, `art-ink`: the two colours of the dithered sign-in art and its credit line, the same in both themes. In dark the art itself swaps to `chariot-race-night.png` (paper turned night ink), so it is not the brightest thing on a dark screen. |
| Type | `text-display` (gespann's page titles, with `font-display`), `text-title` (titles of a user's thing, dialog titles, parts of a page), `text-body` (almost everything), `text-small` (secondary text, column headers, code), `text-label` (badges, chart ticks) |
| Fonts | `font-sans` (Archivo), `font-display` (Geist Pixel: page titles and verdict words only), `font-mono` (Fragment Mono: only what users copy, such as branches, ids, commands) |
| Breakpoints | Tailwind's `sm` `md` `lg` (from `lg`, 1024 px, the sidebar shows), plus `panel` (112.5rem) |

Light and dark use the same token names (`:root` and `.dark`), so a component never says which theme it is in. A scope can give its subtree other values under the same names: `.night` (the sidebar and the mobile drawer) does, so the sidebar's rows use `text-foreground`, `bg-accent` and `bg-primary` like any other. This works because the colours are declared `@theme inline`.

### Where you are, and what is selected

A state never rests on colour alone, and the cue that carries it measures 3:1 or more against what it sits on, in both themes:

- The open page (a sidebar row) is filled with `primary` and carries the `ui-current` bar in `info` on its left edge (`components/ui/ui.css`): 4.5:1 against the fill by day, 5.5:1 by night. The open run in "Needs a look" and the "Projects" heading while the project list is open carry the same bar on `accent` (6.2:1 by day, 6.8:1 by night).
- The current project's row is in semibold, named "open now" for screen readers, and has the `ui-selected` ring (7.9:1 against the night sidebar by day, 7.8:1 by night). In the switcher the open project has the ring (7.5:1 / 6.8:1 on `card`, 6.2:1 / 5.9:1 on the highlighted row), a check and semibold.
- The selected option of a `Segmented` (and of the building-block choice) has the 1.5 px `info` ring of `ui-selected` inside its fill (5.9:1 or more in every theme and in the sidebar).
- Status marks have a shape as well as a colour: the badges' glyphs (✓ ✕ –) also sit inside a PR's run squares, and a project's mark in the sidebar is a cross (failed, setup failed), a bar (blocked), a ring around a dot (waiting for approval, preparing, running) or an empty ring (could not test, paused, not set up); its word joins the row's accessible name. "Needs a look" rows say their state in words too.
- At most one filled `primary` button per view: the step that moves the user on, and none where that step happens elsewhere. A selection is never a filled button; use `Segmented`, `Chip` or `RadioList`.

Customer media (screenshots, videos, thumbnails) are never dimmed, tinted or filtered to show a state, in either theme: mark the selected one with a ring and a stronger caption.

Fonts are bundled from npm (`@fontsource-variable/archivo`, `@fontsource-variable/geist-pixel`, `@fontsource/fragment-mono`): no request leaves the instance, and the CSP allows fonts only from `'self'` (Vite never inlines them as `data:` URLs). The Latin files are preloaded from the HTML, and each family falls back to a local font resized to its metrics (`size-adjust`, `ascent-override`, measured in Chromium), so text does not move when the fonts arrive. `test/browser/theme.spec.mjs` checks the layout shift.

### Adding a colour

1. Ask whether an existing token says it. Most "new colours" are a state (`ok`, `bad`, `warn`, `info`) or a surface (`card`, `muted`, `accent`).
2. If not, add the value to `:root` (light) and `.dark`, and to `.night` if the sidebar can show it; then map it in `@theme inline` as `--color-<name>: var(--<name>)`. Name it by what it is for (`mat`, `scrim`), never by its hue.
3. Check every text pair it makes in both themes: 4.5:1 for text, 3:1 for lines and icons. The browser suite runs axe on every page at four widths in both themes and fails on a new contrast problem; the accessibility allowlist (`test/browser/allowlist.tsv`) is empty and stays so.
4. If a server-rendered page needs it (release notes, setup, agent sign-in), add it to `PAGE_TOKENS` in `src/server/page-style.ts`; `test/page-style.test.ts` fails when the two drift.

Pages never set colours: no hex, no `rgb()`, no palette colours (`bg-black`, `text-white`), not even for overlays on media. `ui-lint` (below) fails on them.

### Outside the app

- Server-rendered pages (published release notes, instance setup, the agent sign-in for MCP clients) use `src/server/page-style.ts`: the same tokens, light or dark as the system says, and the app's own font files. They hold no colour of their own: no inline `style`, no hex, only `var(--token)`. `test/page-style.test.ts` scans `src/` for it, and the browser suite runs axe on the published notes and the agent sign-in's Cancelled page in both themes.
- The favicon is the black mark on a white tile, the same file as gespann.app, so it reads in light and dark tab strips.
- The PR comment's buttons (`web/public/badges/`, drawn by `commentBadges()` in `web/src/brand.ts`, rendered with `node scripts/render-brand.ts`) are indigo: filled "View in gespann", outlined video buttons, each with a `-dark` twin for GitHub's dark theme. The status icons keep GitHub's colours, which read on both of GitHub's backgrounds.
- Mails are plain text.

## Sidebar

From 1024 px (`lg`) the sidebar is always there, 248 px wide, with names. Below that a top bar holds the menu (the same sidebar as a `Drawer`), the project switcher and "Needs a look" with its count, each one tap away. Below `lg` everything in the top bar, the drawer and the switcher is 44 px or more (`Button` sizes `touch`, `icon-touch`; tablets are touch screens too), and the browser's Back closes the drawer or the switcher and stays on the page (`pushLayer` in `live.ts`); Forward does not reopen them. What the project area shows grows with the user:

| Projects | Project area |
|---|---|
| none | "Add your first repository" |
| 1 | the project's name and its four pages, no switcher |
| 2 to 12 | every project, folding its pages in and out; a block per GitHub owner when there is more than one |
| 13 and more | the switcher (search, recent projects first, `⌘K` on Apple devices, `Ctrl K` elsewhere), the open project's pages, "All N projects" |

"Needs a look" lists what wants a person now across projects, newest first, from `GET /api/attention` (`src/server/attention.ts`): pull requests whose latest run failed, was blocked or could not test, fork PRs that wait for a maintainer, failed setups. Paused projects and closed PRs are left out. Its heading sticks to the sidebar's edge while the list is out of view; at the bottom edge it shows a line on top and an arrow by the count, and the rows behind it fade out, so it reads as the way down to the list. A project shows a mark only when something is not as usual. The list is not polled while the tab is hidden; it loads once when the tab shows again. The theme switch and the account stay at the foot.

## Primitives

Import from `web/src/components/ui.tsx`. Each lives in `web/src/components/ui/<file>.tsx`.

| Primitive | Use it for |
|---|---|
| `Button`, `LinkButton` | Actions. `default` for the one main action of a view, `outline` for a second, `ghost` in rows and toolbars, `danger` to delete or stop. `size`: `md`, `sm`, `icon`, `icon-sm` (give icon buttons an `aria-label`). `md` and `icon` are 44 px high on phones; `touch` and `icon-touch` up to 1023 px, for the top bar and the drawer. `size={null}` sets no height, for a button whose content sets it (two lines). |
| `Badge` | A short state next to a name ("in the recipe"). Not for run or PR states. |
| `OutcomeBadge` | How a run, PR or job stands, in the words of `outcome.ts`, with its glyph. `verdict` makes it the large one beside a run's title, the word in Geist Pixel. |
| `VerdictBand` | The top of a run page: the verdict word (the page's h1), whose problem it is, the counts, a detail (what the copy lacked, why a report was not accepted), the reason, notes and the actions. See "The run page" below. |
| `Headline` | What a run's PR is about, in the tester's words: the one sentence in `text-display` that is not in Geist Pixel, a line under it, and the PR's own title in small. |
| `ChapterPlayer` | The one video of a run page. It opens with a still picture closed in on what matters and one button; its bar shows a part per chapter in the tone of how that chapter went, on the `stage` in both themes. The bar is a range input (arrow keys move 5 s, space plays); full screen uses the browser's own controls. `quiet` outlines the button when the page's filled one is elsewhere. |
| `ChapterList` | A line per change beside the video: how it went as a disc and, unless it works, in words, and its moment. The line plays from there, or leads to its check when the video has no moment for it. |
| `FoldGroup` | Folds that belong together as one box: what a reader rarely opens. |
| `Fold` | A part that starts closed and says what it holds ("27 passed checks"). Opens for printing; `open` and `onOpenChange` let a link open it. |
| `VerdictMark` | A verdict in a small space (lists, the gallery). The only place capitals are used. |
| `OutcomeIcon` | The outcome's glyph in its tone, e.g. in front of each check. |
| `Card`, `CardHeader` | A bordered surface for one thing (a setup step, a report). Not for every block. |
| `StatTile` | One number in a report's head, with its label and a line of context; `of` shows a share as a count with its total (`3 / 20`). |
| `PairTrend` | Two counts per week side by side (real bugs against environment gaps): solid against striped, so they differ in shape, not only colour. Screen readers get a table. |
| `PageHeader` | The top of every page: the only `h1` (in `font-display`), a line of context, the page's actions (they wrap on phones). |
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
| `Picker` | Find one of many by typing and jump to it: a search field over a list of options in a modal (the project switcher). The caller filters and says how many match in `status`. |
| `Drawer` | Navigation over the page below 1024 px, from the left. Every link inside closes it; `focus` names what takes focus first, scrolled so no row is cut at the top. |
| `Dialog` | A modal question. Render it only while open; `required` stops Escape from closing it. On close, focus goes back to the element that opened it. |
| `Notice` | One sentence about what happened or what is in the way, inline: replaces `<p className="text-bad">`. |
| `EmptyState` | Nothing here yet, and the one action that fills it. |
| `ErrorState` | Loading failed, said by its HTTP `status`: offline and server errors get Try again (amber, never red), a 401 "You are signed out" with Sign in again, a 404 or 403 the way back you pass in `back`. `what` names the thing with its article ("the run", "your settings"); `page` makes it the page's `h1`. |
| `Loading` | Placeholder lines, invisible for the first 300 ms. Replaces "Loading…". `page` is the shape of a whole page. |
| `Mono`, `Log` | Something to copy inline; raw output in a scrolling block. |
| `MediaImage`, `MediaVideo` | Every customer screenshot, GIF and recording. Alone each brings its mat frame; inside a `MediaFrame` it uses that one. `className` sizes the media, `frameClassName` the frame it brings. |
| `MediaFrame` | The mat frame itself, when the frame is the control: `as="button"` (opens the viewer), `as="a"`. `surface="stage"` only inside the full-screen viewer. |
| `VideoLength` | Reads a recording's length without showing it (a tab label). |
| `Artwork` | gespann's own pictures and people's avatars: no mat, because they are not customer media. |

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

## The run page

People land on a run from the PR's check, mostly because something failed. The page answers in this order: did it pass, what is this PR about, what of it works, where do I see it; then what failed exactly, with its proof. A person who merges ten PRs a day and never reads the diff has the answer on the first screen. `web/src/run-state.ts` (no React, tested in `test/run-state.test.ts`) decides what the band says for each state; `pages/Run.tsx` lays it out.

- **The story** (`web/src/story.ts`, no React, tested in `test/story.test.ts`; drawn by `components/RunStory.tsx`) sits right below the band: the tester's `headline` and `lead`, the video, and a line per change. The tester writes the words, never how a change went: that is the worst result of the checks the change names. A change no check showed says "Not tested". A failed or blocked check, goal or target under no change gets a line of its own, so the list never looks better than the verdict. A line without a moment in the video leads to its check.
- With a headline, the band of a passed or failed run is one line ("Everything the tester checked works.", "One thing does not work."), because the lines below say the rest. The tester's summary then moves to "Run details", and the heading of the failures drops its count, since the band counts changes and the cards are checks. A sentence that says more than passed or failed (the result no longer counts, a failure on the base) stays whole, and so does the reason of a blocked or skipped run. Runs from before testers wrote a headline keep the full band, lead with the PR's title and list their focus checks. A report gespann did not accept shows its video, but none of its words or marks.
- One video at a time. The clip of the change comes first; its sizes, a flag's off and on, and the whole test are one choice below it. A failure that names a screen size puts that size first. The video opens with a screenshot in its own size and flag state, of the first change that does not work, else of the first change, closed in on the `area` the tester named: at least half the screenshot's width, so an area that is a little off still shows what it means.
- The page says only what gespann knows. A sentence that puts the cause on the PR, the test copy or gespann needs a result that shows it: a check that failed with the change, a prerequisite the tester named, a comparison on the base branch, an error gespann wrote. Otherwise it states the fact. Two runs of the same commit with different results read "This commit passed in run 37. The two results differ; run 37 is the newer one." (with the base commits when they differ), never "likely a false alarm".
- The band's form follows what was judged, not the stored verdict word, so it reads without colour too. `bandKeyOf` is the one place that decides it, and `BANDS` is the table:

| State | Form | Word | Filled action |
|---|---|---|---|
| Passed (also with a failure on the base branch) | solid | Passed | none in the band; "Watch the change" on the video |
| Failed (checks, issue goals or target images that failed with the change; also when the report broke a rule besides) | solid | Failed | none in the band; "Watch the change" on the video |
| Skipped | solid | Skipped | none |
| Blocked, the tester named what the copy lacked | hatched edge | Blocked | the setting: "Add the Twint key" (`?access=`), "Add the test data" or "Fix the test copy" (`#environment`) |
| Blocked, a failure the tester put down to the base branch where the comparison gave no answer | hatched edge | Blocked | Rerun |
| Blocked, nothing named; or on a fork for a key; or a newer run of the same commit got further; or the result no longer counts | hatched edge | Blocked | none |
| Report not accepted (rules), screenshots missing, tester stopped before it finished | dashed grey | Not judged | Rerun |
| Could not test | dashed grey | Could not test | Rerun, or Open setup when there is no setup |
| PR's other checks failed first, Merge conflict | dashed grey | Waiting for checks, Merge conflict | none |
| Superseded | dashed grey | Superseded | Open run N (the run that replaced it) |
| Cancelled (draft, retarget, by hand) / closed | dashed grey | Cancelled | Rerun / none |
| Running, Queued, Waiting for checks | live | the state | none |

- A filled button appears only where this page offers the real next step. After a verdict the next step (fix and push) happens elsewhere, so the band of Failed and Passed has none; "Open pull request" and "Rerun" are outlined, and the filled button of the page is the video's. Where the band has a filled button, the video's is outlined.
- The band names what it counts ("2 checks and 1 issue goal failed"), and the headings below use the same words ("What failed: 2 checks and 1 issue goal"). Blocked puts the first thing the copy lacked in the band; a report gespann did not accept lists why in the band, grouped by cause.
- Notes under the band have a `kind`. A kind the page does not know (from a newer server or runner) shows as a plain note: never dropped, never given another meaning.
- Below the story come only what failed, what was blocked and what is already broken on the base branch, each as a card with its proof. Everything else is folded in one box: the passed checks ("All 6 checks" when every one passed), other screenshots, "Test setup" (fakes, replays, data) and "Run details" (the tester's summary, commit, timing, log). The passed checks open by themselves only on a run with no video and no line per change. Six or more to look at get a short index first, grouped by Failed and Blocked (folded on phones).
- Proof is readable where it stands: the cut of the size the check names ("[Laptop 1280x800] …"), else the smallest, at 3/4 of its own pixels or more, cropped from the top left (the proof lens in `components/ui/ui.css`). A phone-shaped shot stands beside the text, a wide one takes the card's width. The frame has its height before the image loads. The full screenshot and every size are one click away.
- Every check, goal, target, flag and loose screenshot has its own address (`#check-5`); a link opens the fold it sits in, jumps to it (no smooth scroll, in either motion setting), holds it there while the page settles and moves focus there. The browser suite checks both motion settings. The link button on each card copies it.
- A screenshot the verdict cites but the server does not have shows a dashed frame that says so; the finding stands.

## Rules

1. Colours, font sizes and radii come from tokens. No hex, `rgb()`, Tailwind palette colours (`bg-red-500`, `text-white`, `bg-black/50`) or `text-sm`/`text-xl`/`text-[…]` outside `index.css`. Media overlays use `stage`, `stage-foreground` and `scrim`.
2. Pages build no controls of their own: no raw `<button>`, `<input>`, `<select>`, `<textarea>`, `<dialog>` or `role="tab|radio|switch"`, and no raw `<img>` or `<video>` (customer media go through `MediaImage` / `MediaVideo`, our own pictures through `Artwork`). If a primitive is missing, add it to `components/ui/` with a gallery entry, then use it.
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
