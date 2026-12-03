import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// The fixture API and the isolated Git HTTPS host share only this fixture state.
export function checkoutTokens(stateDir) {
  const directory = join(stateDir, "checkout-tokens");
  const visibilityFile = join(stateDir, "git-public-repositories.json");
  const accessFile = join(stateDir, "git-repository-access.json");
  const tokenPath = (token) => /^fixture-checkout-token-[0-9a-f-]{36}$/.test(token) ? join(directory, token) : null;
  function readState(path) {
    try {
      return JSON.parse(readFileSync(path, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      return null;
    }
  }
  function read(token) {
    const path = tokenPath(token);
    const record = path && readState(path);
    return record?.expires > Date.now() ? record : null;
  }
  const isPublic = (repo) => readState(visibilityFile)?.includes(repo) ?? false;
  return {
    publishVisibility(repositories) {
      const publicRepos = repositories.filter((repo) => !repo.private).map((repo) => repo.full_name);
      const temporary = visibilityFile + ".tmp";
      writeFileSync(temporary, JSON.stringify(publicRepos));
      renameSync(temporary, visibilityFile);
    },
    isPublic,
    publishAccess(repositories) {
      const temporary = accessFile + ".tmp";
      writeFileSync(temporary, JSON.stringify(repositories));
      renameSync(temporary, accessFile);
    },
    issue(installation, repositories) {
      const token = `fixture-checkout-token-${randomUUID()}`;
      const expires = Date.now() + 3_600_000;
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const ids = new Set(repositories.map((repo) => repo.id));
      const revisions = Object.fromEntries((readState(accessFile) ?? [])
        .filter((repo) => repo.installation === installation && ids.has(repo.id))
        .map((repo) => [repo.id, repo.revision]));
      writeFileSync(tokenPath(token), JSON.stringify({ installation, revisions, expires }), { mode: 0o600, flag: "wx" });
      return { token, repositories, expires_at: new Date(expires).toISOString(), permissions: { contents: "read" } };
    },
    revokeInstallation(installation) {
      let tokens;
      try {
        tokens = readdirSync(directory);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        return;
      }
      for (const token of tokens) {
        if (read(token)?.installation === installation) rmSync(tokenPath(token), { force: true });
      }
    },
    revoke(token) {
      if (!read(token)) return false;
      rmSync(tokenPath(token), { force: true });
      return true;
    },
    gitStatus(authorization, repo) {
      if (!authorization && isPublic(repo)) return 200;
      const basic = authorization?.match(/^Basic ([A-Za-z0-9+/=]+)$/i)?.[1];
      const credential = basic && Buffer.from(basic, "base64").toString("utf8").match(/^x-access-token:(.+)$/);
      const record = credential && read(credential[1]);
      if (!record) return 401;
      if (isPublic(repo)) return 200;
      const current = readState(accessFile)?.find(({ name }) => name === repo);
      return current && current.installation === record.installation && record.revisions?.[current.id] === current.revision
        ? 200 : 404;
    },
  };
}
