import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// The fixture API and the isolated Git HTTPS host share only this fixture state.
export function checkoutTokens(stateDir) {
  const directory = join(stateDir, "checkout-tokens");
  const visibilityFile = join(stateDir, "git-public-repositories.json");
  const tokenPath = (token) => /^fixture-checkout-token-[0-9a-f-]{36}$/.test(token) ? join(directory, token) : null;
  function readState(file) {
    try {
      return JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      return null;
    }
  }
  function read(token) {
    const path = tokenPath(token);
    if (!path) return null;
    const record = readState(path);
    return record?.expires > Date.now() ? record : null;
  }
  return {
    publishVisibility(repositories) {
      const publicRepos = repositories.filter((repo) => !repo.private).map((repo) => repo.full_name);
      const temporary = visibilityFile + ".tmp";
      writeFileSync(temporary, JSON.stringify(publicRepos));
      renameSync(temporary, visibilityFile);
    },
    isPublic(repo) {
      return readState(visibilityFile)?.includes(repo) ?? false;
    },
    issue(repositories) {
      const token = `fixture-checkout-token-${randomUUID()}`;
      const expires = Date.now() + 3_600_000;
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      writeFileSync(tokenPath(token), JSON.stringify({ repos: repositories.map((repo) => repo.full_name), expires }), { mode: 0o600, flag: "wx" });
      return { token, repositories, expires_at: new Date(expires).toISOString(), permissions: { contents: "read" } };
    },
    revoke(token) {
      if (!read(token)) return false;
      rmSync(tokenPath(token), { force: true });
      return true;
    },
    gitStatus(authorization, repo) {
      const basic = authorization?.match(/^Basic ([A-Za-z0-9+/=]+)$/i)?.[1];
      const credential = basic && Buffer.from(basic, "base64").toString("utf8").match(/^x-access-token:(.+)$/);
      const record = credential && read(credential[1]);
      if (!record) return 401;
      return record.repos.includes(repo) ? 200 : 404;
    },
  };
}
