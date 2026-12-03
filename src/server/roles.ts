export type ProjectRole = "read" | "run" | "manage";

export function githubRole(permissions?: { admin?: boolean; push?: boolean }): ProjectRole {
  if (permissions?.admin === true) return "manage";
  return permissions?.push === true ? "run" : "read";
}

export function permits(role: ProjectRole | null, required: ProjectRole): boolean {
  return role === "manage" || role === required || (role === "run" && required === "read");
}

export const roleNeeded = {
  run: "GitHub write access is required to run tests or change release notes.",
  manage: "Only the project creator or a GitHub repository admin can change project settings.",
  add: "A GitHub repository admin must add this project.",
};
