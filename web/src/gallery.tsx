// Dev-only gallery of every primitive in every state: http://localhost:5173/ui/ (npm run dev:web).
// The theme switch in the header shows both themes. Never built into the app (web/ui/index.html is not a build input).
import { GitPullRequest, Inbox, Plus, RotateCw } from "lucide-react";
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  Badge,
  Button,
  Card,
  CardHeader,
  Checkbox,
  Chip,
  DataTable,
  Dialog,
  Drawer,
  EmptyState,
  ErrorState,
  ChapterList,
  ChapterPlayer,
  Fold,
  Headline,
  Field,
  Input,
  LinkButton,
  List,
  MediaFrame,
  MediaImage,
  ListRow,
  Loading,
  Log,
  Mono,
  Notice,
  OutcomeBadge,
  OutcomeIcon,
  PageHeader,
  PairTrend,
  Picker,
  RadioList,
  Section,
  Segmented,
  Select,
  StatTile,
  Switch,
  tabPanelId,
  Tabs,
  Textarea,
  Toolbar,
  VerdictBand,
  VerdictMark,
} from "./components/ui.tsx";
import { OUTCOMES, type OutcomeKey, VERDICTS } from "./outcome.ts";
import "./index.css";
import { ThemeSwitch } from "./components/ThemeSwitch.tsx";
import sample from "./assets/chariot-race.png";


const ALL = Object.keys(OUTCOMES) as OutcomeKey[];

interface Pr {
  pr: number;
  title: string;
  outcome: OutcomeKey;
  took: string;
}
const PRS: Pr[] = [
  { pr: 412, title: "Add a coupon field to checkout", outcome: "fail", took: "3 min 41 s" },
  { pr: 409, title: "Show the order total in the customer's currency", outcome: "pass", took: "2 min 58 s" },
  { pr: 407, title: "Let admins export invoices as a CSV file with every line item and the tax per country", outcome: "blocked", took: "4 min 12 s" },
  { pr: 405, title: "Bump the payment SDK", outcome: "error", took: "0 min 52 s" },
  { pr: 404, title: "Retry webhooks", outcome: "running", took: "1 min 10 s" },
];

const PICKS = ["acme/admin-console", "acme/checkout-web", "acme/payments-api", "labs/checkout-web", "labs/search-service"];

function Spec({ id, name, use, children }: { id: string; name: string; use: string; children: React.ReactNode }) {
  return (
    <section id={id} aria-labelledby={`${id}-h`} className="scroll-mt-6 border-t border-border pt-6 pb-10">
      <div className="mb-4 flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 id={`${id}-h`} className="font-mono text-body font-semibold">
          {name}
        </h2>
        <p className="text-small text-muted-foreground">{use}</p>
      </div>
      {children}
    </section>
  );
}

const SECTIONS = [
  ["band", "Verdict band"],
  ["outcomes", "Outcomes"],
  ["buttons", "Button"],
  ["badges", "Badge"],
  ["fields", "Field"],
  ["choices", "Choices"],
  ["toggles", "Switch, Checkbox"],
  ["layout", "PageHeader, Section, Toolbar"],
  ["lists", "List, DataTable"],
  ["cards", "Card"],
  ["stats", "StatTile, PairTrend"],
  ["tabs", "Tabs"],
  ["states", "States"],
  ["dialog", "Dialog"],
  ["picker", "Picker"],
  ["drawer", "Drawer"],
  ["text", "Mono, Log"],
  ["media", "MediaImage, MediaFrame"],
] as const;

function Gallery() {
  const [platform, setPlatform] = useState<"linux" | "macos">("linux");
  const [kit, setKit] = useState<"use" | "own" | "off">("use");
  const [branches, setBranches] = useState(["main"]);
  const [model, setModel] = useState("balanced");
  const [mail, setMail] = useState(true);
  const [gate, setGate] = useState(false);
  const [tick, setTick] = useState(true);
  const [tab, setTab] = useState<"shots" | "video" | "log">("shots");
  const [dialog, setDialog] = useState(false);
  const [picker, setPicker] = useState(false);
  const [pick, setPick] = useState("");
  const [picked, setPicked] = useState("");
  const [drawer, setDrawer] = useState(false);
  const [filter, setFilter] = useState("");
  const [submitted, setSubmitted] = useState("");
  return (
    <div className="min-h-screen px-4 py-8 md:px-8">
      <div className="mx-auto max-w-5xl">
        <PageHeader
          title="UI primitives"
          meta={
            <>
              Every shared control in every state. Pages compose these and add only layout. Rules: <Mono>web/DESIGN.md</Mono>.
            </>
          }
          actions={<ThemeSwitch />}
        />
        <nav aria-label="Primitives" className="mb-8 flex flex-wrap gap-x-4 gap-y-1 text-small">
          {SECTIONS.map(([id, label]) => (
            <a key={id} href={`#${id}`} className="text-muted-foreground underline underline-offset-4 hover:text-foreground">
              {label}
            </a>
          ))}
        </nav>

        <Spec id="player" name="Headline, ChapterPlayer, ChapterList" use="The top of a finished run: what the PR is about in one sentence, its video, and a line per change that says how it went and plays from its moment. A change that does not work is filled red, one nobody tested is hollow and says so.">
          <div className="space-y-5">
            <Headline title="Shoppers can pay less with a coupon" lead="The field is there, but the price does not change." source={<><Mono>#412</Mono> feat(cart): add coupons</>} />
            <div className="grid gap-x-6 gap-y-5 lg:grid-cols-[minmax(0,1.8fr)_minmax(0,1fr)]">
              <ChapterPlayer src="" picture={null} chapters={[{ at: 4, title: "The cart takes a coupon", state: "works" }, { at: 11, title: "The total ignores the coupon", state: "broken" }, { at: 19, title: "Receipts by mail", state: "blocked" }]} />
              <ChapterList
                label="What changed"
                onPlay={() => undefined}
                current="field"
                rows={[
                  { key: "field", title: "The cart takes a coupon", detail: "A field under the items.", state: "works", at: 4 },
                  { key: "total", title: "The total ignores the coupon", detail: "It stays at 40.00.", state: "broken", at: 11 },
                  { key: "mail", title: "The receipt names the coupon", detail: "The copy has no mail server.", state: "blocked", at: 19 },
                  { key: "old", title: "The cart keeps its items", state: "base", href: "#player" },
                  { key: "expiry", title: "Coupons expire", state: "untested" },
                ]}
              />
            </div>
          </div>
        </Spec>

        <Spec id="band" name="VerdictBand, Fold" use="The top of a run: the verdict word, whose problem it is, the counts, the reason and one primary action. The form says whose problem it is without colour: solid for a verdict on the PR, a hatched edge when the test copy lacked something, a dashed outline when nothing was judged.">
          <div className="flex flex-col gap-4">
            <VerdictBand level={2} outcome="fail" form="verdict" word="Failed" kicker="Your PR broke something the tester checked." counts="27 of 30 checks passed, 2 failed, 1 blocked." reason="The coupon is applied twice when the user presses Enter quickly." actions={<><Button>Open pull request</Button><Button variant="outline"><RotateCw className="size-4" /> Rerun</Button></>} />
            <VerdictBand level={2} outcome="blocked" form="copy" word="Blocked" kicker="Not a verdict on your code: the test copy of the app lacked something the tester needed." counts="1 of 2 checks passed, 1 blocked." actions={<Button>Fix the test copy</Button>} />
            <VerdictBand level={2} outcome="error" form="untested" word="Could not test" kicker="gespann could not test this PR. This is not a verdict on the PR." reason="The copy of your app did not start." actions={<Button>Rerun</Button>} />
            <VerdictBand level={2} outcome="waiting" form="untested" word="Proof check failed" kicker={<><Mono className="wrap-anywhere">proofs (LemmaScript)</Mono> failed on this commit, so no browser test ran.</>} reason="Fix what it reports and push. gespann tests once the check passes." actions={<><Button>Open pull request</Button><Button variant="outline"><RotateCw className="size-4" /> Rerun</Button></>} />
            <VerdictBand level={2} outcome="waiting" form="untested" word="No proof result" kicker={<>No check from GitHub Actions named <Mono className="wrap-anywhere">proofs (LemmaScript)</Mono> ran on this commit. No browser test ran, and this is not a failed proof.</>} reason="Make sure a GitHub Actions job with exactly this name runs on pull requests, then push again." actions={<Button variant="outline"><RotateCw className="size-4" /> Rerun</Button>} />
            <VerdictBand level={2} outcome="waiting" form="live" word="Waiting for checks" kicker={<>This run starts once the proof check <Mono className="wrap-anywhere">proofs (LemmaScript)</Mono> passes. It holds no sandbox meanwhile.</>} reason="The check is still running." />
            <VerdictBand level={2} outcome="pass" form="verdict" word="Passed" kicker="Everything the tester checked in this change worked." counts="2 of 2 checks passed." />
            <VerdictBand level={2} outcome="running" form="live" word="Running" kicker="The tester is working through the change now." counts="2 of 4 checks done." />
            <Fold title="27 passed checks" meta="Show">
              <p className="px-4 py-3 text-body">Each passed check with its screenshot.</p>
            </Fold>
          </div>
        </Spec>

        <Spec id="outcomes" name="VerdictMark, OutcomeBadge, OutcomeIcon" use="How a run, PR or check stands. Words, tones and icons come from outcome.ts only.">
          <div className="grid gap-3 sm:grid-cols-2">
            {VERDICTS.map((k) => (
              <VerdictMark key={k} outcome={k} />
            ))}
          </div>
          <div className="mt-4 flex flex-wrap gap-3">
            <VerdictMark outcome="error" size="sm" />
            <VerdictMark outcome="running" size="sm" />
            <VerdictMark outcome="fail" size="sm">
              2 of 9 checks failed
            </VerdictMark>
          </div>
          <List className="mt-6" label="Outcome vocabulary">
            {ALL.map((k) => (
              <ListRow key={k} end={<OutcomeBadge outcome={k} />}>
                <span className="flex items-start gap-2.5">
                  <OutcomeIcon outcome={k} className="mt-1" />
                  <span className="min-w-0">
                    <span className="block text-body font-medium">
                      {OUTCOMES[k].word} <Mono className="text-muted-foreground">{k}</Mono>
                    </span>
                    <span className="block text-small text-muted-foreground">{OUTCOMES[k].means}</span>
                  </span>
                </span>
              </ListRow>
            ))}
          </List>
        </Spec>

        <Spec id="buttons" name="Button, LinkButton" use="default for the one main action per view, outline for a second, ghost in rows, danger to delete or stop.">
          <div className="flex flex-wrap items-center gap-2">
            <Button>Start testing</Button>
            <Button variant="outline">Prepare again</Button>
            <Button variant="ghost">Cancel</Button>
            <Button variant="danger">Delete project</Button>
            <Button disabled>Saving…</Button>
            <Button size="icon" variant="outline" aria-label="Add">
              <Plus className="size-4" />
            </Button>
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <Button size="sm">
              <RotateCw className="size-3.5" />
              Rerun
            </Button>
            <Button size="sm" variant="outline">
              Send again
            </Button>
            <LinkButton size="sm" variant="outline" href="#buttons">
              <GitPullRequest className="size-3.5" />
              Open on GitHub
            </LinkButton>
            <Button size="icon-sm" variant="ghost" aria-label="Refresh">
              <RotateCw className="size-3.5" />
            </Button>
          </div>
        </Spec>

        <Spec id="badges" name="Badge" use="A short state next to a name. For run and PR states use OutcomeBadge.">
          <div className="flex flex-wrap gap-2">
            <Badge tone="ok">in the recipe</Badge>
            <Badge tone="warn">off on this instance</Badge>
            <Badge tone="bad">setup failed</Badge>
            <Badge tone="info" dot>
              2 running
            </Badge>
            <Badge>not used</Badge>
          </div>
        </Spec>

        <Spec id="fields" name="Field, Input, Select, Textarea" use="Field gives a control its label, hint and error; the control takes them over.">
          <div className="grid gap-5 sm:grid-cols-2">
            <Field label="Email" hint="gespann mails you when a project's tests keep failing.">
              <Input type="email" placeholder="you@example.com" />
            </Field>
            <Field label="OpenRouter key" error="That key was rejected by OpenRouter. Check that it is active.">
              <Input type="password" className="font-mono" defaultValue="sk-or-v1-123" />
            </Field>
            <Field label="Target branch">
              <Select defaultValue="main">
                <option value="main">main</option>
                <option value="develop">develop</option>
                <option value="release">release/2026-12</option>
              </Select>
            </Field>
            <Field label="Disabled">
              <Input disabled value="Set by verify.yml" readOnly />
            </Field>
            <Field label="What to check" hint="The tester reads this with the PR text." className="sm:col-span-2">
              <Textarea placeholder="Check the coupon field on the checkout page, on a phone and on a laptop." />
            </Field>
          </div>
        </Spec>

        <Spec id="choices" name="Segmented, Chip, RadioList" use="Segmented: one of a few short options. Chip: several can be on. RadioList: options that need a sentence.">
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-3">
              <Segmented
                label="Platform"
                value={platform}
                onChange={setPlatform}
                options={[
                  { value: "linux", label: "Web app" },
                  { value: "macos", label: "iOS app" },
                ]}
              />
              <Segmented
                size="sm"
                label="What the setup does with Stripe"
                value={kit}
                onChange={setKit}
                options={[
                  { value: "use", label: "Use the kit" },
                  { value: "own", label: "Own setup" },
                  { value: "off", label: "Off", disabled: true, title: "Needed by the recipe" },
                ]}
              />
            </div>
            <div role="group" aria-label="Target branches" className="flex flex-wrap gap-2">
              {["main", "develop", "release/2026-12"].map((b) => (
                <Chip key={b} on={branches.includes(b)} onChange={(on) => setBranches(on ? [...branches, b] : branches.filter((x) => x !== b))}>
                  <Mono>{b}</Mono>
                </Chip>
              ))}
              <Chip on={false} onChange={() => {}} disabled>
                staging
              </Chip>
            </div>
            <RadioList
              label="Codex model"
              value={model}
              onChange={setModel}
              options={[
                { value: "balanced", label: "Balanced", description: "Recommended. Judges most PRs right at a moderate cost.", aside: "92 % right · 4 credits" },
                { value: "fast", label: "Fast", description: "Shorter runs; misses more edge cases.", aside: "84 % right · 2 credits" },
                { value: "deep", label: "Deep", description: "Reads more of the code before testing.", aside: "95 % right · 9 credits" },
                { value: "none", label: "Not on this plan", disabled: true },
              ]}
            />
          </div>
        </Spec>

        <Spec id="toggles" name="Switch, Checkbox" use="Switch applies at once (a mail, the merge gate). Checkbox is saved with its form.">
          <List label="Toggles">
            <li className="px-4 py-3">
              <Switch label="A project keeps failing" description="One mail when three runs in a row fail." checked={mail} onChange={setMail} />
            </li>
            <li className="px-4 py-3">
              <Switch label="Merge gate" description="A failed verdict blocks the merge button on GitHub." checked={gate} onChange={setGate} />
            </li>
            <li className="px-4 py-3">
              <Switch label="Weekly summary" description="Not available on this instance." checked={false} onChange={() => {}} disabled />
            </li>
            <li className="px-4 py-3">
              <Checkbox label="Also test draft PRs" description="Drafts are skipped unless this is on." checked={tick} onChange={setTick} />
            </li>
          </List>
          <Card className="mt-4 p-4">
            <form
              className="space-y-4"
              onSubmit={(e) => {
                e.preventDefault();
                setSubmitted([...new FormData(e.currentTarget)].map(([k, v]) => `${k}=${String(v)}`).join("&") || "(nothing)");
              }}
            >
              <p className="text-small text-muted-foreground">In a plain form, without state: name and a default, read with FormData on submit.</p>
              <Checkbox name="publishDetails" defaultChecked label="Publish the details" description="The PR comment links to the full report." />
              <Switch name="gate" label="Merge gate" description="Saved with the form, not at once." />
              <Segmented name="platform" defaultValue="linux" label="Platform" options={[{ value: "linux", label: "Web app" }, { value: "macos", label: "iOS app" }]} />
              <Toolbar actions={<Button type="submit" size="sm">Submit</Button>}>{submitted && <Mono>{submitted}</Mono>}</Toolbar>
            </form>
          </Card>
        </Spec>

        <Spec id="layout" name="PageHeader, Section, Toolbar" use="PageHeader tops every page (its only h1); Section titles its parts; Toolbar sits above a list.">
          <Card className="p-4">
            <PageHeader
              className="mb-4"
              back={<a href="#layout">acme/checkout-web</a>}
              title="#412 Add a coupon field to checkout"
              meta="feature/coupons into main, pushed 4 minutes ago"
              actions={
                <>
                  <Button variant="outline" size="sm">
                    Open on GitHub
                  </Button>
                  <Button size="sm">Rerun</Button>
                </>
              }
            />
            <Section level={3} title="What the tester checked" description="Nine checks, planned after reading the change." action={<Badge>9 checks</Badge>}>
              <Toolbar label="Filter runs" actions={<Button size="sm" variant="outline">Older runs</Button>}>
                <Input className="w-auto flex-1 basis-48" placeholder="Filter by PR number or title" value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Filter runs" />
                <Segmented
                  size="sm"
                  label="Show"
                  value="all"
                  onChange={() => {}}
                  options={[
                    { value: "all", label: "All" },
                    { value: "look", label: "Needs a look" },
                  ]}
                />
              </Toolbar>
            </Section>
          </Card>
        </Spec>

        <Spec id="lists" name="List, ListRow, DataTable" use="List for rows of different shape; DataTable for same columns, folds into blocks below 40rem of its own width.">
          <List label="Pull requests">
            {PRS.slice(0, 3).map((p) => (
              <ListRow key={p.pr} end={<OutcomeBadge outcome={p.outcome} />}>
                <span className="block truncate text-body font-medium">
                  #{p.pr} {p.title}
                </span>
                <span className="block text-small text-muted-foreground">{p.took}</span>
              </ListRow>
            ))}
          </List>
          <DataTable
            className="mt-4"
            label="Runs"
            rows={PRS}
            rowKey={(p) => p.pr}
            columns={[
              { key: "pr", header: "Pull request", primary: true, cell: (p) => `#${p.pr} ${p.title}` },
              { key: "result", header: "Result", cell: (p) => <OutcomeBadge outcome={p.outcome} /> },
              { key: "took", header: "Took", align: "right", cell: (p) => p.took },
            ]}
          />
        </Spec>

        <Spec id="stats" name="StatTile, PairTrend" use="A report's head: one number per tile, a share as a count with its total (3 / 20), never a bare percentage. PairTrend sets two counts per week side by side: solid for the first, striped for the second, so they differ in shape and place.">
          <div className="mb-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <StatTile label="Real bugs found" value={3} of={20} note="of FAIL and BLOCKED" />
            <StatTile label="PRs tested" value={41} note="in 3 projects" />
            <StatTile label="Verdicts" value={58} note="PASS 38, FAIL 12, BLOCKED 8, SKIP 0" />
            <StatTile label="Still failing" value={0} note="every FAIL was fixed or passed on a rerun" />
          </div>
          <Card className="p-4">
            <PairTrend
              label="Real bugs and environment gaps per week"
              a="Real bugs"
              b="Environment gaps"
              points={[0, 1, 0, 2, 1, 0, 3, 1, 0, 0, 2, 1].map((a, i) => ({ key: String(i), label: `Week ${i + 1}`, a, b: [4, 3, 5, 2, 2, 1, 3, 0, 1, 2, 1, 0][i] ?? 0 }))}
            />
          </Card>
        </Spec>

        <Spec id="cards" name="Card, CardHeader" use="A bordered surface for one thing. Not for every block on a page.">
          <Card>
            <CardHeader title="Environment" description="A copy of your app with fakes for payments and mail." action={<Badge tone="ok">ready</Badge>} />
            <div className="px-4 py-3 text-body text-muted-foreground">Prepared 2 days ago from main at 4f2a9c1.</div>
          </Card>
        </Spec>

        <Spec id="tabs" name="Tabs" use="Switches what one area shows. For moving between pages use links.">
          <Tabs
            idBase="proof"
            label="Proof"
            value={tab}
            onChange={setTab}
            items={[
              { value: "shots", label: "Screenshots", extra: <span className="text-small text-muted-foreground tabular-nums">12</span> },
              { value: "video", label: "Video" },
              { value: "log", label: "Log" },
            ]}
          />
          <div role="tabpanel" id={tabPanelId("proof")} aria-labelledby={`proof-tab-${tab}`} className="mt-3 rounded-lg border border-border bg-card px-4 py-6 text-body text-muted-foreground">
            {tab === "shots" ? "12 screenshots at 3 screen sizes." : tab === "video" ? "A 2-minute recording of the run." : "The tester's log, 340 lines."}
          </div>
        </Spec>

        <Spec id="states" name="Notice, EmptyState, ErrorState, Loading" use="Every page and block has these three states; none of them is bare text.">
          <div className="space-y-3">
            <Notice tone="ok">Address confirmed. Mail goes there from now on.</Notice>
            <Notice tone="info">This instance has no mail server, so it sends nothing.</Notice>
            <Notice tone="warn" action={<Button size="sm" variant="outline">Send again</Button>}>
              Waiting for you to open the link we sent to you@example.com.
            </Notice>
            <Notice tone="bad">Saving failed: the server did not answer.</Notice>
          </div>
          <div className="mt-6 grid gap-4 md:grid-cols-2">
            <Card>
              <EmptyState icon={<Inbox className="size-6" />} title="No pull requests tested yet" action={<Button>Open a test PR</Button>}>
                Open a pull request on acme/checkout-web. gespann tests it within a few minutes and comments on it.
              </EmptyState>
            </Card>
            <div className="space-y-4">
              <ErrorState status={500} detail="database is locked" what="the run" onRetry={() => {}} />
              <ErrorState status={0} detail="Failed to fetch" onRetry={() => {}} />
              <ErrorState status={401} detail="sign in first" what="the run" />
            </div>
          </div>
          <div className="mt-4">
            <ErrorState page status={404} detail="run not found" back={(cls) => <a href="#states" className={cls}>Go to projects</a>} />
          </div>
          <Card className="mt-4 p-4">
            <Loading lines={4} />
          </Card>
          <div className="mt-4">
            <Loading page label="Loading the run" />
          </div>
        </Spec>

        <Spec id="dialog" name="Dialog" use="A modal question. Escape and the close button call onClose unless it is required.">
          <Button variant="outline" onClick={() => setDialog(true)}>
            Delete project…
          </Button>
          {dialog && (
            <Dialog
              title="Delete acme/checkout-web?"
              description="Its runs, screenshots and environment go away. The repository on GitHub stays as it is."
              onClose={() => setDialog(false)}
              actions={
                <>
                  <Button variant="ghost" onClick={() => setDialog(false)}>
                    Keep it
                  </Button>
                  <Button variant="danger" onClick={() => setDialog(false)}>
                    Delete project
                  </Button>
                </>
              }
            />
          )}
        </Spec>

        <Spec id="picker" name="Picker" use="Find one of many by typing and jump to it (the project switcher). Arrows, Page keys, Enter, Escape; focus goes back where it was.">
          <div className="flex flex-wrap items-center gap-3">
            <Button variant="outline" onClick={() => setPicker(true)}>
              Find a project…
            </Button>
            {picked && <span className="text-body text-muted-foreground">Opened {picked}</span>}
          </div>
          {picker && (
            <Picker
              label="Switch project"
              field="Find a project"
              placeholder="Find a project"
              query={pick}
              onQuery={setPick}
              status={`${PICKS.filter((r) => r.includes(pick.trim().toLowerCase())).length} projects`}
              empty="Nothing is called that. Try part of the repository name."
              groups={[{ key: "all", title: null, items: PICKS.filter((r) => r.includes(pick.trim().toLowerCase())).map((r) => ({ id: r, label: r, current: r === "acme/checkout-web", end: r === "acme/admin-console" ? <span className="text-small text-bad">Failed</span> : undefined })) }]}
              footer="↑ ↓ to move, Enter to open, Esc to close."
              onPick={(id) => {
                setPicked(id);
                setPicker(false);
              }}
              onClose={() => setPicker(false)}
            />
          )}
        </Spec>

        <Spec id="drawer" name="Drawer" use="Navigation over the page on narrow screens. Escape, the close button and a tap beside it close it; so does every link inside.">
          <Button variant="outline" onClick={() => setDrawer(true)}>
            Open the drawer
          </Button>
          {drawer && (
            <Drawer label="Navigation" className="night p-4 pt-14" onClose={() => setDrawer(false)}>
              <p className="text-body">The sidebar's content goes here.</p>
            </Drawer>
          )}
        </Spec>

        <Spec id="text" name="Mono, Log" use="Mono for what users copy (branches, ids). Log for raw output.">
          <p className="text-body">
            The run tested <Mono>4f2a9c1</Mono> of <Mono>feature/coupons</Mono>.
          </p>
          <Log className="mt-3" text={"$ npm ci\nnpm ERR! code ERESOLVE\nnpm ERR! ERESOLVE could not resolve\nnpm ERR! While resolving: checkout-web@1.4.0\nnpm ERR! Found: react@19.3.1"} />
        </Spec>

        <Spec id="media" name="MediaImage, MediaFrame" use="Every customer screenshot and recording, on the neutral mat in both themes. MediaFrame as a button when the frame opens the viewer.">
          <div className="grid gap-4 sm:grid-cols-2">
            <MediaImage src={sample} alt="A screenshot on its own mat" className="h-auto w-full" />
            <MediaFrame as="button" type="button" aria-label="View full screen" className="cursor-zoom-in hover:border-info/60">
              <MediaImage src={sample} alt="A screenshot in a frame that opens the viewer" className="h-auto w-full" />
            </MediaFrame>
          </div>
        </Spec>
      </div>
    </div>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <Gallery />
  </StrictMode>,
);
