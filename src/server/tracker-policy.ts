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
  const keys = (value: unknown) => {
    if (!Array.isArray(value) || value.length > 30 || value.some((k) => typeof k !== "string" || !/^[\w~]{1,64}$/.test(k))) {
      throw new Error("Enter up to 30 tracker keys per field, separated by commas or spaces.");
    }
    return [...new Set((value as string[]).map((k) => k.toUpperCase()))];
  };
  const policy = raw as Partial<TrackerPolicy>;
  if (typeof policy.publishDetails !== "boolean") throw new Error("Choose whether to publish tracker details.");
  return {
    linearTeams: keys(policy.linearTeams),
    jiraProjects: keys(policy.jiraProjects),
    confluenceSpaces: keys(policy.confluenceSpaces),
    publishDetails: policy.publishDetails,
  };
}

export type TrackerIssueTitle = { ref: string; title: string };

/** A legacy goal only permits the same issue on the same Jira site. */
export function legacyJiraIssues(raw: string | null, site: string): string[] {
  if (!raw) return [];
  const saved = JSON.parse(raw) as { site: string; issues: string[] };
  return saved.site === site ? saved.issues : [];
}

/** The public report can show issue titles, but every generated detail may incorporate tracker context. */
export function restrictedTrackerReport(raw: string | null, policy: string | null, isPrivate: boolean, oldRunHasTrackerGoals: boolean): TrackerIssueTitle[] | null {
  if (isPrivate || readTrackerPolicy(policy).publishDetails) return null;
  if (raw) return JSON.parse(raw) as TrackerIssueTitle[];
  // Earlier runs have no context marker. A tracker goal is enough to withhold their generated text.
  return oldRunHasTrackerGoals ? [] : null;
}
