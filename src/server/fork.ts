import type { Db, Project } from "./db.ts";
import { MAY_APPROVE } from "./gate.ts";
import type { PullRequest } from "./github.ts";
import { orchestratorState, providerFor } from "./internal.ts";
import { renderScan, type Scan } from "./scan.ts";

/**
 * Pull requests from forks (docs/access.md). Their code runs in the project's sandbox next to the owner's
 * agent sign-in, so gespann starts one on its own only when its author has access to the repository.
 * Anyone else's waits until a maintainer reads the change and comments `/gespann test`, which lets
 * gespann test exactly the head the PR has at that moment. A fork run never gets the project's keys for
 * outside services, and runs only on a sandbox host that keeps projects apart.
 */

/**
 * A comment that starts a test of the PR's current head. On a fork PR that needs approval it has to
 * name the commit, `/gespann test <full SHA>`, and approves only that commit while it is the PR's head:
 * a comment GitHub delivers late or again never approves a newer push.
 */
export const TEST = /^\s*\/gespann\s+test(?:\s+([0-9a-f]{40}))?(?![\w])/i;

/** The commit a `/gespann test` comment names, lower-case; null without one. */
export const testedSha = (body: string): string | null => TEST.exec(body)?.[1]?.toLowerCase() ?? null;

/** The exact comment that approves this head. */
export const testCommand = (pr: Pick<PullRequest, "head">) => `/gespann test ${pr.head.sha}`;

/** The fetched PR belongs to the project's repository (by id: a repository renamed or replaced under the stored name is not it). */
export const sameRepository = (p: Pick<Project, "repo_id">, pr: Pick<PullRequest, "base">) => pr.base.repo.id === p.repo_id;

/** `/gespann test <full SHA> anyway`: also approves a fork commit the scan called malicious (scan.ts), after a maintainer read it. */
export const TEST_ANYWAY = /^\s*\/gespann\s+test\s+[0-9a-f]{40}\s+anyway\b/i;

/** The PR's branch lives in another repository (or one deleted since). */
export const isFork = (pr: Pick<PullRequest, "head" | "base">) => pr.head.repo?.full_name !== pr.base.repo.full_name;

/** The author has access to the repository, the same people who may approve (`MAY_APPROVE`). */
export const trustedAuthor = (pr: Pick<PullRequest, "author_association">) => MAY_APPROVE.has(pr.author_association ?? "");

/** A maintainer let gespann test exactly this head with `/gespann test`. */
export const approvedToTest = (db: Db, p: Pick<Project, "id">, pr: Pick<PullRequest, "number" | "head">) => db.hold(p.id, pr.number)?.test_head === pr.head.sha;

/**
 * Why this instance does not run fork PRs of this project at all, or null when it does. The `ssh` sandbox
 * host keeps each project in a folder of one shared user, so fork code there could read other projects'
 * sandboxes, sign-ins and keys; the orchestrator says per provider whether it may (`forks`).
 */
export function hostRefusal(db: Db, p: Pick<Project, "owner_id" | "platform">): string | null {
  const state = orchestratorState(db);
  const provider = providerFor(state, db.user(p.owner_id)?.login ?? "", p.platform === "macos" ? "macos" : "linux");
  if (provider?.forks === true) return null;
  // No provider for the owner, or an orchestrator from before fork PRs.
  if (provider?.forks !== false) return "gespann cannot tell yet whether this instance's sandbox host keeps projects apart, so it does not test pull requests from forks until its orchestrator says so";
  if (provider.spec !== "ssh") {
    return `this gespann instance does not test pull requests from forks on its ${provider.spec} sandbox configuration. Ask its operator for an isolated sandbox provider`;
  }
  return `this gespann instance does not test pull requests from forks: its sandbox host (${provider.spec}) does not keep projects apart, so code from a fork could read other projects' sign-ins and keys. Its operator can allow it with SSH_ALLOW_FORKS=1`;
}

export interface ForkGate {
  /** The PR comes from a fork. */
  fork: boolean;
  /** Why gespann does not test this head now, or null when it may. */
  refused: string | null;
  /** What it waits for: a maintainer's `/gespann test`, or nothing a person can do on the PR (the host). */
  waits: "maintainer" | "host" | null;
}

/** Whether gespann may test the PR's current head: any branch of the repository; a fork's per the rules above. */
export function forkGate(db: Db, p: Project, pr: PullRequest): ForkGate {
  if (!isFork(pr)) return { fork: false, refused: null, waits: null };
  const host = hostRefusal(db, p);
  if (host) return { fork: true, refused: host, waits: "host" };
  if (trustedAuthor(pr) || approvedToTest(db, p, pr)) return { fork: true, refused: null, waits: null };
  return { fork: true, refused: maintainerNeeded(pr), waits: "maintainer" };
}

/** The refusal for a fork head nobody approved: what a maintainer does to start it. */
export function maintainerNeeded(pr: Pick<PullRequest, "head">): string {
  return `this pull request comes from a fork by someone without access to the repository, so gespann does not test it on its own: a maintainer reads the change and comments \`${testCommand(pr)}\` on the PR to test exactly that commit`;
}

/** What the scan of the head said, for a check or comment: its findings, or why there is none. */
export interface ScanNote {
  scan: Scan | null;
  /** Why gespann could not scan the head, e.g. GitHub did not answer. */
  error?: string;
  fileUrl?: (file: string, line: number | null) => string;
  /** The comment that approves the head (`testCommand`). */
  command?: string;
}

/** The gespann check of a fork head that waits: for a maintainer (pending), or because of the host (neutral). */
export function waitingCheck(g: Pick<ForkGate, "refused" | "waits">, again: boolean, note?: ScanNote) {
  if (g.waits === "host") {
    return { status: "completed" as const, conclusion: "neutral" as const, title: "Skipped: this instance does not test pull requests from forks", summary: `${cap(g.refused ?? "")}.` };
  }
  const push = again ? "The approval held for an earlier commit only: this push needs a new `/gespann test` naming it. " : "";
  const scanned = note?.scan ? `\n\n${renderScan(note.scan, note.fileUrl, note.command)}` : note?.error ? `\n\ngespann could not scan this commit (${note.error}). Read the change yourself.` : "";
  // What to do comes first, ready to copy; a commit the scan calls malicious gets its own command from the scan.
  const command = note?.command && note.scan?.level !== "malicious" ? `**To test this commit, a maintainer comments on the PR:**\n\n\`\`\`\n${note.command}\n\`\`\`\n\n` : "";
  return {
    status: "queued" as const,
    title: note?.scan?.level === "malicious" ? "Waiting for a maintainer: the scan says this commit looks malicious" : "Waiting for a maintainer: comment /gespann test <commit>",
    summary: `${command}${push}${cap(g.refused ?? "")}. Approve only code you have read: it runs in a fresh sandbox of the project, next to the agent's sign-in, and against fakes of every outside service. A new push from the fork needs a new \`/gespann test\` with its commit.${scanned}`,
  };
}

const cap = (s: string) => `${s[0]?.toUpperCase() ?? ""}${s.slice(1)}`;
