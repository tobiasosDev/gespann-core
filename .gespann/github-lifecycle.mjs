import { verify } from "node:crypto";

export function validAppJwt(bearer, appId, publicKey) {
  const jwt = bearer?.match(/^Bearer ([\w-]+)\.([\w-]+)\.([\w-]+)$/);
  if (!jwt || !publicKey) return false;
  try {
    const [, header, body, signature] = jwt;
    const { alg } = JSON.parse(Buffer.from(header, "base64url").toString());
    const { iat, exp, iss } = JSON.parse(Buffer.from(body, "base64url").toString());
    const now = Math.floor(Date.now() / 1000);
    return alg === "RS256" && String(iss) === appId && Number.isInteger(iat) && Number.isInteger(exp)
      && iat <= now && exp > now && exp <= now + 600
      && verify("RSA-SHA256", Buffer.from(`${header}.${body}`), publicKey, Buffer.from(signature, "base64url"));
  } catch {
    return false;
  }
}

// Model the demo repository separately. The other seeded repositories stay on the original installation.
export function createLifecycle(saved, repositories, originalInstallation) {
  const demo = repositories[0];
  const originalName = demo.full_name;
  const transferredName = "fixture-transferred/gespann-demo";
  let demoInstallation = saved.demoInstallation ?? originalInstallation;
  let state = saved.state ?? "active";
  let checkoutRevision = saved.checkoutRevision ?? 0;
  const authorizations = new Map(saved.authorizations);
  const removedMembers = new Set(saved.removedMembers);
  if (saved.transferred) {
    demo.full_name = transferredName;
    demo.default_branch = "release";
  }
  const idFor = (repo) => repo.id === demo.id ? demoInstallation : originalInstallation;
  const accountFor = (id) => id === demoInstallation && demo.full_name === transferredName
    ? "fixture-transferred" : originalName.split("/")[0];
  const repos = (installation) => repositories.filter((repo) =>
    idFor(repo) === installation && (repo.id !== demo.id || state === "active"));

  return {
    snapshot: () => ({ demoInstallation, state, checkoutRevision, transferred: demo.full_name === transferredName, authorizations: [...authorizations], removedMembers: [...removedMembers] }),
    checkoutAccess: () => [...new Set([originalInstallation, demoInstallation])].flatMap((installation) =>
      repos(installation).map(({ id, full_name }) => ({
        id, name: full_name, installation, revision: id === demo.id ? checkoutRevision : 0,
      }))),
    idFor,
    suspended: (id) => id === demoInstallation && state === "suspended",
    knowsInstallation: (id) => id === originalInstallation || (id === demoInstallation && state !== "deleted"),
    repoInstallation(repo) {
      if (repo.id === demo.id && ["deleted", "removed"].includes(state)) return null;
      return { id: idFor(repo), suspended_at: repo.id === demo.id && state === "suspended" ? new Date().toISOString() : null };
    },
    tokenFor: ({ id }) => `fixture-user-token-${id}${authorizations.has(id) ? `-${authorizations.get(id)}` : ""}`,
    installationsFor: (account) => [...new Set([originalInstallation, demoInstallation])]
      .filter((id) => repos(id).some((repo) => repo.id !== demo.id || !removedMembers.has(account.id)))
      .map((id) => ({ id, account: { login: accountFor(id) } })),
    reposFor: (installation, account) => repos(installation).filter((repo) => repo.id !== demo.id || !removedMembers.has(account?.id)),
    change(action, account) {
      const repo = { id: demo.id, full_name: demo.full_name, private: demo.private, default_branch: demo.default_branch };
      let installation = demoInstallation;
      let event;
      let payload = { action };
      switch (action) {
        case "revoke":
          authorizations.set(account.id, (authorizations.get(account.id) ?? 0) + 1);
          event = "github_app_authorization";
          payload = { action: "revoked", repository: undefined, installation: undefined, sender: { ...account, type: "User" } };
          break;
        case "remove-member":
        case "restore-member":
          if (action === "remove-member") removedMembers.add(account.id);
          else removedMembers.delete(account.id);
          event = "member";
          payload = { action: action === "remove-member" ? "removed" : "added", member: { ...account, type: "User" } };
          break;
        case "remove-repository":
        case "restore-repository":
          if (!["active", "removed"].includes(state)) return null;
          // Re-adding the repository must not restore an earlier scoped grant.
          if (state === "active" && action === "remove-repository") checkoutRevision++;
          state = action === "remove-repository" ? "removed" : "active";
          event = "installation_repositories";
          payload = { repository: undefined, action: state === "removed" ? "removed" : "added", repositories_removed: state === "removed" ? [repo] : [], repositories_added: state === "active" ? [repo] : [] };
          break;
        case "transfer":
          if (demo.full_name === transferredName || state !== "active") return null;
          demo.full_name = transferredName;
          demo.default_branch = "release";
          demoInstallation++;
          event = "repository";
          payload = { action: "transferred", changes: { owner: { from: { user: { login: originalName.split("/")[0] } } } } };
          break;
        case "delete":
        case "suspend":
        case "unsuspend":
        case "reinstall":
          if (demoInstallation === originalInstallation || (action === "unsuspend" && state !== "suspended") ||
              (action === "reinstall" && state !== "deleted") || (["suspend", "delete"].includes(action) && state !== "active")) return null;
          if (action === "reinstall") installation = ++demoInstallation;
          state = ({ delete: "deleted", suspend: "suspended", unsuspend: "active", reinstall: "active" })[action];
          event = "installation";
          payload = { repository: undefined, action: ({ delete: "deleted", suspend: "suspend", unsuspend: "unsuspend", reinstall: "created" })[action], repositories: [repo] };
          break;
        default: return null;
      }
      return { event, payload, installation };
    },
  };
}
