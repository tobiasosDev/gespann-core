import type { LinkedIssue, PullRequest } from "./github.ts";

/**
 * Linear issues a PR resolves, read with the project owner's Linear API key (Settings → Linear).
 * They set the PR's goal like GitHub issues do: the tester gets their title and description.
 */

const API = "https://api.linear.app/graphql";
export const MAX_REFS = 10;
const MAX_ISSUES = 5;

export class LinearError extends Error {}

/** The workspace an API key belongs to, shown in Settings. */
export interface LinearWorkspace {
  name: string;
  urlKey: string;
}

type Node = { identifier: string; title: string; description: string | null; url: string };

async function gql<T>(key: string, query: string, variables: Record<string, unknown>, fetchImpl: typeof fetch): Promise<T> {
  const res = await fetchImpl(API, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
    headers: { "Content-Type": "application/json", Authorization: key, "User-Agent": "gespann" },
    body: JSON.stringify({ query, variables }),
  });
  const text = await res.text();
  let json: { data?: T; errors?: { message: string }[] } = {};
  try {
    json = JSON.parse(text);
  } catch {
    throw new LinearError(`Linear ${res.status}: ${text.slice(0, 200)}`);
  }
  if (!res.ok || json.errors?.length || !json.data) {
    throw new LinearError(`Linear ${res.status}: ${(json.errors?.map((e) => e.message).join("; ") || text).slice(0, 300)}`);
  }
  return json.data;
}

/** Checks a key and names its workspace; throws when Linear refuses it. */
export async function linearWorkspace(key: string, fetchImpl: typeof fetch = fetch): Promise<LinearWorkspace> {
  const d = await gql<{ viewer: { organization: LinearWorkspace } }>(key, "query { viewer { organization { name urlKey } } }", {}, fetchImpl);
  return { name: d.viewer.organization.name, urlKey: d.viewer.organization.urlKey };
}

export const ID = String.raw`([A-Za-z][A-Za-z0-9]{0,9}-\d{1,7})`;
export const CLOSING = String.raw`(?:close[sd]?|closing|fix(?:e[sd]|ing)?|resolve[sd]?|resolving|complete[sd]?|completing)`;

/** A Linear id the PR names, and the workspaces when it names it only by URL (`linear.app/<workspace>/issue/…`). */
export interface LinearRef {
  id: string;
  workspaces?: string[];
}

/**
 * Linear issue ids (`ENG-123`) this PR resolves, the way Linear links a PR: an id in the branch name or
 * the title, and in the description after a closing word (`Fixes ENG-123`, `Closes https://linear.app/acme/issue/ENG-123/…`,
 * `Fixes [any text](https://linear.app/acme/issue/ENG-123/…)`). A bare mention in the description
 * (`see ENG-123`) is no goal of this PR. Candidates only: Linear says which exist, so `UTF-8` in a
 * title costs nothing.
 */
export function linearRefs(pull: Pick<PullRequest, "title" | "body" | "head">): LinearRef[] {
  const out: LinearRef[] = [];
  const add = (id: string | undefined, workspace?: string) => {
    const up = (id ?? "").toUpperCase();
    const ws = workspace?.toLowerCase();
    const known = out.find((r) => r.id === up);
    // A plain id means the connected workspace's issue; an id named only by URL must be in one of their workspaces.
    if (known) {
      if (!ws) delete known.workspaces;
      else if (known.workspaces && !known.workspaces.includes(ws)) known.workspaces.push(ws);
    } else if (up && out.length < MAX_REFS) out.push({ id: up, ...(ws ? { workspaces: [ws] } : {}) });
  };
  // Linear's branch names: `tobias/eng-123-export-as-csv`.
  for (const m of pull.head.ref.matchAll(new RegExp(String.raw`(?:^|[/_.-])${ID}(?=$|[/_.-])`, "g"))) add(m[1]);
  for (const m of pull.title.matchAll(new RegExp(String.raw`(?<![\w-])${ID}(?![\w-])`, "g"))) add(m[1]);
  const url = String.raw`https://linear\.app/([\w.-]+)/issue/${ID}(?![\w])`;
  // A Markdown link counts by where it points, whatever its text says.
  const body = new RegExp(String.raw`\b${CLOSING}\s*:?\s+(?:\[(?:[^[\]\n]|\[[^[\]\n]*\])*\]\(${url}|${url}|${ID}(?![\w]))`, "gi");
  for (const m of (pull.body ?? "").matchAll(body)) add(m[2] ?? m[4] ?? m[5], m[1] ?? m[3]);
  return out;
}

/** `acme` of `https://linear.app/acme/issue/ENG-1/…`. */
const workspaceOf = (url: string) => /^https:\/\/linear\.app\/([\w.-]+)\//.exec(url)?.[1]?.toLowerCase();

const FIELDS = "identifier title description url";

/**
 * The Linear issues a PR resolves: the ids in branch, title and closing words, plus issues the PR is
 * attached to in Linear (its GitHub integration, or a link added by hand). Ids Linear does not know are
 * left out. Throws when Linear does not answer, so the run can say it judged without them.
 */
export async function linearIssues(
  key: string, pull: Pick<PullRequest, "title" | "body" | "head" | "html_url">, fetchImpl: typeof fetch = fetch,
  scope: { teams?: string[]; repoUrl?: string; unread?: string[] } = {},
): Promise<LinkedIssue[]> {
  const refs = linearRefs(pull);
  const allowed = refs.filter((r) => scope.teams?.includes(r.id.split("-")[0]!));
  const filter = allowed.map((r) => {
    const [team, num] = r.id.split("-");
    return { team: { key: { eqIgnoreCase: team } }, number: { eq: Number(num) } };
  });
  const query = `query($url: String!, $repoUrl: String!, $filter: IssueFilter!, $byId: Boolean!) {
    attachmentsForURL(url: $url, first: 10) { nodes { issue { ${FIELDS} } } }
    repo: attachmentsForURL(url: $repoUrl, first: 10) { nodes { issue { ${FIELDS} } } }
    issues(filter: $filter, first: ${MAX_REFS}) @include(if: $byId) { nodes { ${FIELDS} } }
  }`;
  const d = await gql<{ attachmentsForURL: { nodes: { issue: Node | null }[] }; repo?: { nodes: { issue: Node | null }[] }; issues?: { nodes: Node[] } }>(
    key,
    query,
    { url: pull.html_url, repoUrl: scope.repoUrl ?? pull.html_url, filter: { or: filter }, byId: filter.length > 0 },
    fetchImpl,
  );
  const found = new Map<string, LinkedIssue>();
  const byRef = new Map((d.issues?.nodes ?? []).map((n) => [n.identifier.toUpperCase(), n]));
  // The order the PR names them in, then what Linear attached.
  // An id named by the URL of another workspace is not this workspace's issue of the same id.
  const named = allowed.map((r) => byRef.get(r.id)).filter((n, i) => n && (!allowed[i]?.workspaces || allowed[i].workspaces.includes(workspaceOf(n.url) ?? "")));
  const attached = [...d.attachmentsForURL.nodes, ...(d.repo?.nodes ?? [])].map((a) => a.issue);
  const nodes = [...named, ...attached];
  const skipped = refs.filter((r) => !nodes.some((n) => n?.identifier.toUpperCase() === r.id));
  if (skipped.length) scope.unread?.push(`Linear issue goals not read: ${skipped.map((r) => r.id).join(", ")}. Link the issue to this PR or repository in Linear, or allow its team in project Setup.`);
  for (const n of nodes) {
    if (!n || found.has(n.identifier)) continue;
    found.set(n.identifier, { ref: n.identifier, title: n.title, body: n.description ?? "", url: n.url });
  }
  return [...found.values()].slice(0, MAX_ISSUES);
}
