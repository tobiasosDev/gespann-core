export interface TrackerPolicy {
  linearTeams: string[];
  jiraProjects: string[];
  confluenceSpaces: string[];
  publishDetails: boolean;
}

const DEFAULT: TrackerPolicy = { linearTeams: [], jiraProjects: [], confluenceSpaces: [], publishDetails: false };

export function readTrackerPolicy(raw: string | null | undefined): TrackerPolicy {
  if (!raw) return DEFAULT;
  try {
    return parseTrackerPolicy(JSON.parse(raw));
  } catch {
    return DEFAULT;
  }
}

export function parseTrackerPolicy(raw: unknown): TrackerPolicy {
  if (!raw || typeof raw !== "object") throw new Error("Enter tracker settings as an object.");
  const keys = (value: unknown, limit?: number) => {
    if (!Array.isArray(value) || value.some((k) => typeof k !== "string" || !/^[\w~]{1,64}$/.test(k))) {
      throw new Error("Enter valid tracker keys separated by commas or spaces.");
    }
    if (limit !== undefined && value.length > limit) throw new Error(`Enter up to ${limit} keys in this tracker field.`);
    return [...new Set((value as string[]).map((k) => k.toUpperCase()))];
  };
  const policy = raw as Partial<TrackerPolicy>;
  if (typeof policy.publishDetails !== "boolean") throw new Error("Choose whether to publish tracker details.");
  return {
    linearTeams: keys(policy.linearTeams, 30),
    // An upgraded repository may have more than 30 projects in its run history.
    jiraProjects: keys(policy.jiraProjects),
    confluenceSpaces: keys(policy.confluenceSpaces, 30),
    publishDetails: policy.publishDetails,
  };
}

export type TrackerIssueTitle = { ref: string; title: string };

/** Projects seen in this repository's pre-upgrade verdicts, bound to their Jira site. */
export function legacyJiraProjects(raw: string | null, site: string | null | undefined): string[] {
  if (!raw || !site) return [];
  const saved = JSON.parse(raw) as { site: string; projects?: string[]; issues?: string[] };
  if (saved.site !== site) return [];
  // The earlier migration recorded issue keys instead of their projects.
  return saved.projects ?? [...new Set(saved.issues?.map((issue) => issue.split("-")[0]!) ?? [])];
}

/** The public report can show issue titles, but every generated detail may incorporate tracker context. */
export function restrictedTrackerReport(raw: string | null, policy: string | null, isPrivate: boolean, oldRunHasTrackerGoals: boolean): TrackerIssueTitle[] | null {
  if (isPrivate || readTrackerPolicy(policy).publishDetails) return null;
  if (raw) return JSON.parse(raw) as TrackerIssueTitle[];
  // Earlier runs have no context marker. A tracker goal is enough to withhold their generated text.
  return oldRunHasTrackerGoals ? [] : null;
}
