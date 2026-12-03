import { createHmac, createSign, timingSafeEqual } from "node:crypto";
const API = "https://api.github.com";
const HEADERS = { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "gespann" };
export class GithubError extends Error {
    status;
    constructor(status, message) {
        super(`GitHub ${status}: ${message}`);
        this.status = status;
    }
}
async function request(token, method, path, body, fetchImpl = fetch, signal) {
    const res = await fetchImpl(path.startsWith("http") ? path : `${API}${path}`, {
        method,
        ...(signal ? { signal } : {}),
        headers: { ...HEADERS, Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    if (!res.ok)
        throw new GithubError(res.status, `${method} ${path}: ${text.slice(0, 300)}`);
    return (text ? JSON.parse(text) : {});
}
const b64url = (b) => Buffer.from(b).toString("base64url");
/** RS256 JWT that authenticates as the app itself (10 minutes). */
export function appJwt(appId, privateKey, at = Math.floor(Date.now() / 1000)) {
    const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const body = b64url(JSON.stringify({ iat: at - 60, exp: at + 540, iss: appId }));
    const sig = createSign("RSA-SHA256").update(`${head}.${body}`).sign(privateKey);
    return `${head}.${body}.${b64url(sig)}`;
}
/** GitHub signs webhook bodies with HMAC-SHA256 of the webhook secret. */
export function verifySignature(secret, body, header) {
    if (!header?.startsWith("sha256="))
        return false;
    const want = Buffer.from(`sha256=${createHmac("sha256", secret).update(body).digest("hex")}`);
    const got = Buffer.from(header);
    return want.length === got.length && timingSafeEqual(want, got);
}
const MAX_ISSUES = 5;
/** The name of gespann's own check; it never waits for itself. */
export const CHECK_NAME = "gespann/verify";
const FAILED = new Set(["failure", "timed_out", "cancelled", "action_required", "startup_failure", "stale", "error"]);
export function otherChecks(runs, statuses, slug) {
    const out = { pending: [], failed: [], passed: [], statuses: statuses !== null };
    for (const r of runs) {
        if (r.name === CHECK_NAME || (slug && r.app?.slug === slug))
            continue;
        if (r.status !== "completed")
            out.pending.push(r.name);
        else if (FAILED.has(r.conclusion ?? ""))
            out.failed.push(r.name);
        else
            out.passed.push(r.name);
    }
    for (const s of statuses ?? []) {
        if (s.context === CHECK_NAME)
            continue;
        if (s.state === "pending")
            out.pending.push(s.context);
        else if (FAILED.has(s.state))
            out.failed.push(s.context);
        else
            out.passed.push(s.context);
    }
    return out;
}
/**
 * Issues the PR text closes with GitHub's keywords: `Fixes #12`, `closes owner/repo#3`,
 * `Resolves https://github.com/owner/repo/issues/4`. A bare mention (`#12`, `Refs #12`) is no goal of this PR.
 */
export function closingRefs(text, repo) {
    const out = [];
    const re = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+(?:https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/|([\w.-]+\/[\w.-]+))?#?(\d+)\b/gi;
    for (const m of text.matchAll(re)) {
        // A number only counts with `#` or as an issue URL: "fixes 3 bugs" is no reference.
        if (!m[1] && !m[0].includes("#"))
            continue;
        const r = { repo: m[1] ?? m[2] ?? repo, number: Number(m[3]) };
        if (!out.some((o) => o.repo.toLowerCase() === r.repo.toLowerCase() && o.number === r.number))
            out.push(r);
    }
    return out;
}
export class Github {
    app;
    fetchImpl;
    tokens = new Map();
    constructor(app, fetchImpl = fetch) {
        this.app = app;
        this.fetchImpl = fetchImpl;
    }
    get slug() {
        return this.app.slug;
    }
    installUrl() {
        return `https://github.com/apps/${this.app.slug}/installations/new`;
    }
    /**
     * An installation token, cached until shortly before it expires. `readOnly` narrows it to reading
     * code: that is the one handed into sandboxes, where pull request code runs.
     */
    async installationToken(installationId, readOnly = false, signal) {
        const key = `${installationId}:${readOnly ? "read" : "full"}`;
        const cached = this.tokens.get(key);
        if (cached && cached.expires > Date.now() + 5 * 60_000)
            return cached.token;
        const body = readOnly ? { permissions: { contents: "read", metadata: "read" } } : {};
        const r = await request(appJwt(this.app.appId, this.app.privateKey), "POST", `/app/installations/${installationId}/access_tokens`, body, this.fetchImpl, signal);
        this.tokens.set(key, { token: r.token, expires: Date.parse(r.expires_at) });
        return r.token;
    }
    async asInstallation(installationId, method, path, body) {
        return request(await this.installationToken(installationId), method, path, body, this.fetchImpl);
    }
    authorizeUrl(redirectUri, state) {
        const u = new URL("https://github.com/login/oauth/authorize");
        u.searchParams.set("client_id", this.app.clientId);
        u.searchParams.set("redirect_uri", redirectUri);
        u.searchParams.set("state", state);
        return u.toString();
    }
    async exchangeCode(code, redirectUri) {
        return this.userToken({ code, redirect_uri: redirectUri });
    }
    /** A new user token for a refresh token. GitHub accepts each refresh token once. */
    async refreshUserToken(refresh) {
        return this.userToken({ grant_type: "refresh_token", refresh_token: refresh });
    }
    async userToken(grant) {
        const res = await this.fetchImpl("https://github.com/login/oauth/access_token", {
            method: "POST",
            headers: { Accept: "application/json", "Content-Type": "application/json", "User-Agent": "gespann" },
            body: JSON.stringify({ client_id: this.app.clientId, client_secret: this.app.clientSecret, ...grant }),
        });
        // GitHub answers a refused code or refresh token with 200 and `error`; other statuses are outages.
        const body = await res.json().catch(() => null);
        const r = (body && typeof body === "object" ? body : {});
        const text = (v) => (typeof v === "string" && v ? v : null);
        if (!res.ok)
            throw new GithubError(res.status, text(r.error_description) ?? "token endpoint failed");
        if (text(r.error))
            throw new GithubError(400, text(r.error_description) ?? text(r.error) ?? "");
        // An unreadable or incomplete answer is an outage too, not a refusal.
        const access = text(r.access_token);
        if (!access || (r.refresh_token !== undefined && !text(r.refresh_token)))
            throw new GithubError(502, "no usable token in GitHub's answer");
        return { access, refresh: text(r.refresh_token) };
    }
    async user(userToken) {
        return request(userToken, "GET", "/user", undefined, this.fetchImpl);
    }
    /**
     * The user's verified primary address. It needs the app's "Email addresses" permission (read); an
     * app without it gets the public profile address, which GitHub also only allows when verified.
     */
    async verifiedEmail(userToken, publicEmail) {
        try {
            const list = await request(userToken, "GET", "/user/emails", undefined, this.fetchImpl);
            const primary = list.find((e) => e.primary && e.verified);
            if (primary)
                return primary.email;
        }
        catch {
            // No permission for the list: the public address below.
        }
        return publicEmail || null;
    }
    /** Installations of this app the user can access. */
    async userInstallations(userToken) {
        const r = await request(userToken, "GET", "/user/installations?per_page=100", undefined, this.fetchImpl);
        return r.installations.map((i) => ({ id: i.id, account: i.account.login }));
    }
    /** Repositories of one installation that this user can access (user token). */
    async userRepos(userToken, installationId) {
        const out = [];
        for (let page = 1;; page++) {
            const r = await request(userToken, "GET", `/user/installations/${installationId}/repositories?per_page=100&page=${page}`, undefined, this.fetchImpl);
            out.push(...r.repositories);
            if (r.repositories.length < 100)
                break;
        }
        return out;
    }
    async installationRepos(installationId) {
        const out = [];
        for (let page = 1; page <= 10; page++) {
            const r = await this.asInstallation(installationId, "GET", `/installation/repositories?per_page=100&page=${page}`);
            out.push(...r.repositories);
            if (r.repositories.length < 100)
                break;
        }
        return out;
    }
    /** Whether the repository is private right now, read by its id (stays right across renames). `signal` ends the token and the lookup together. */
    async repoPrivate(installationId, repoId, signal) {
        const r = await request(await this.installationToken(installationId, false, signal), "GET", `/repositories/${repoId}`, undefined, this.fetchImpl, signal);
        if (typeof r.private !== "boolean")
            throw new Error(`GET /repositories/${repoId} answered no visibility`);
        return r.private;
    }
    /** The repository's branch names, at most 1000 (repositories with agent branches have many). */
    async branches(installationId, repo) {
        const out = [];
        for (let page = 1; page <= 10; page++) {
            const r = await this.asInstallation(installationId, "GET", `/repos/${repo}/branches?per_page=100&page=${page}`);
            out.push(...r.map((b) => b.name));
            if (r.length < 100)
                break;
        }
        return out;
    }
    async pull(installationId, repo, pr) {
        return this.asInstallation(installationId, "GET", `/repos/${repo}/pulls/${pr}`);
    }
    /**
     * The description of an issue or PR as GitHub renders it. Images uploaded to a private repository
     * carry a signed address there that works for a few minutes without a GitHub login.
     */
    async bodyHtml(installationId, repo, number) {
        const token = await this.installationToken(installationId);
        const res = await this.fetchImpl(`${API}/repos/${repo}/issues/${number}`, { headers: { ...HEADERS, Accept: "application/vnd.github.full+json", Authorization: `Bearer ${token}` } });
        const text = await res.text();
        if (!res.ok)
            throw new GithubError(res.status, `GET /repos/${repo}/issues/${number}: ${text.slice(0, 300)}`);
        return String(JSON.parse(text).body_html ?? "");
    }
    /**
     * The issues of this repository that this PR says it resolves: GitHub's own list (closing keywords
     * and issues linked in the sidebar) plus closing keywords in the PR text that GitHub does not count,
     * e.g. on a PR into a branch other than the default. Issues of other repositories are left out: their
     * text would reach this repository's sandbox and PR comment, which may be public while they are not.
     * Throws when GitHub does not answer, so the run can say it judged without them.
     */
    async linkedIssues(installationId, repo, pr, body) {
        const [owner, name] = repo.split("/");
        const found = new Map();
        const q = await this.asInstallation(installationId, "POST", "/graphql", {
            query: "query($owner: String!, $name: String!, $pr: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $pr) { closingIssuesReferences(first: 10) { nodes { number title body url repository { nameWithOwner } } } } } }",
            variables: { owner, name, pr },
        });
        if (q.errors?.length)
            throw new GithubError(422, `closingIssuesReferences: ${q.errors.map((e) => e.message).join("; ").slice(0, 300)}`);
        for (const n of q.data?.repository?.pullRequest?.closingIssuesReferences?.nodes ?? []) {
            if (n.repository.nameWithOwner.toLowerCase() === repo.toLowerCase())
                found.set(n.number, { ref: `#${n.number}`, title: n.title, body: n.body ?? "", url: n.url });
        }
        for (const r of closingRefs(body ?? "", repo)) {
            if (found.size >= MAX_ISSUES)
                break;
            if (r.repo.toLowerCase() !== repo.toLowerCase() || found.has(r.number))
                continue;
            // A number that is no issue (a typo, a PR) is no goal; any other GitHub failure stops the lookup.
            const i = await this.asInstallation(installationId, "GET", `/repos/${repo}/issues/${r.number}`).catch((err) => {
                if (err instanceof GithubError && (err.status === 404 || err.status === 410))
                    return null;
                throw err;
            });
            if (i && !i.pull_request)
                found.set(r.number, { ref: `#${r.number}`, title: i.title, body: i.body ?? "", url: i.html_url });
        }
        return [...found.values()].slice(0, MAX_ISSUES);
    }
    async changedFiles(installationId, repo, pr) {
        const out = [];
        for (let page = 1; page <= 30; page++) {
            const r = await this.asInstallation(installationId, "GET", `/repos/${repo}/pulls/${pr}/files?per_page=100&page=${page}`);
            for (const f of r)
                out.push(f.filename, ...(f.previous_filename ? [f.previous_filename] : []));
            if (r.length < 100)
                break;
        }
        return out;
    }
    /**
     * The files of `base...head` with their diffs, for the scan of a fork head (scan.ts). Both are commits,
     * so a push while gespann reads cannot swap the content under the head it scans. GitHub returns at most
     * 300 files here; `patch` is missing for binary files and very large diffs.
     */
    async compareFiles(installationId, repo, base, head) {
        const r = await this.asInstallation(installationId, "GET", `/repos/${repo}/compare/${base}...${head}?per_page=1`);
        return (r.files ?? []).map((f) => ({ filename: f.filename, status: f.status, ...(f.patch === undefined ? {} : { patch: f.patch }) }));
    }
    /**
     * Check runs (newest per name) and commit statuses on a commit, without gespann's own. A source GitHub
     * refuses for good (403, 404) counts as none; any other error throws, so the caller asks again later.
     */
    async otherChecks(installationId, repo, sha) {
        const refused = (err) => {
            if (err instanceof GithubError && (err.status === 403 || err.status === 404))
                return null;
            throw err;
        };
        const runs = [];
        for (let page = 1; page <= 5; page++) {
            const r = await this.asInstallation(installationId, "GET", `/repos/${repo}/commits/${sha}/check-runs?filter=latest&per_page=100&page=${page}`).catch(refused);
            runs.push(...(r?.check_runs ?? []));
            if ((r?.check_runs.length ?? 0) < 100)
                break;
        }
        const statuses = await this.asInstallation(installationId, "GET", `/repos/${repo}/commits/${sha}/status?per_page=100`).then((r) => r.statuses, refused);
        return otherChecks(runs, statuses, this.app.slug);
    }
    async createCheck(installationId, repo, headSha, detailsUrl) {
        const r = await this.asInstallation(installationId, "POST", `/repos/${repo}/check-runs`, {
            name: CHECK_NAME,
            head_sha: headSha,
            status: "queued",
            details_url: detailsUrl,
        });
        return r.id;
    }
    async updateCheck(installationId, repo, checkId, fields) {
        const body = {};
        if (fields.status)
            body.status = fields.status;
        if (fields.detailsUrl)
            body.details_url = fields.detailsUrl;
        if (fields.conclusion) {
            body.conclusion = fields.conclusion;
            body.completed_at = new Date().toISOString();
        }
        if (fields.title)
            body.output = { title: fields.title, summary: fields.summary ?? "", ...(fields.text ? { text: fields.text } : {}) };
        await this.asInstallation(installationId, "PATCH", `/repos/${repo}/check-runs/${checkId}`, body);
    }
    async comment(installationId, repo, pr, body) {
        return (await this.asInstallation(installationId, "POST", `/repos/${repo}/issues/${pr}/comments`, { body })).id;
    }
    async updateComment(installationId, repo, commentId, body) {
        await this.asInstallation(installationId, "PATCH", `/repos/${repo}/issues/comments/${commentId}`, { body });
    }
    /** Turns a PR into a draft (which GitHub never merges) or back into ready for review. */
    async setDraft(installationId, nodeId, draft) {
        const mutation = draft ? "convertPullRequestToDraft" : "markPullRequestReadyForReview";
        const r = await this.asInstallation(installationId, "POST", "/graphql", {
            query: `mutation($id: ID!) { ${mutation}(input: { pullRequestId: $id }) { pullRequest { isDraft } } }`,
            variables: { id: nodeId },
        });
        if (r.errors?.length)
            throw new GithubError(422, `${mutation}: ${r.errors.map((e) => e.message).join("; ").slice(0, 300)}`);
    }
}
/** Manifest for the one-click GitHub App creation (https://docs.github.com/apps/sharing-github-apps/registering-a-github-app-from-a-manifest). */
export function appManifest(baseUrl, name) {
    return {
        name,
        url: baseUrl,
        hook_attributes: { url: `${baseUrl}/github/webhook`, active: true },
        redirect_url: `${baseUrl}/setup/github/created`,
        callback_urls: [`${baseUrl}/auth/github/callback`],
        setup_url: `${baseUrl}/auth/github`,
        setup_on_update: true,
        public: true,
        // contents: write only because GitHub requires it to switch a PR to draft and back (the merge
        // gate); the token handed into sandboxes is narrowed to contents: read.
        // emails: read, for the address gespann mails when a project's tests keep failing.
        default_permissions: { checks: "write", contents: "write", metadata: "read", pull_requests: "write", issues: "write", statuses: "read", emails: "read" },
        // issue_comment: "/gespann approve" releases a PR the merge gate holds.
        default_events: ["pull_request", "issue_comment"],
    };
}
export async function convertManifest(code, fetchImpl = fetch) {
    const res = await fetchImpl(`${API}/app-manifests/${encodeURIComponent(code)}/conversions`, { method: "POST", headers: HEADERS });
    if (!res.ok)
        throw new GithubError(res.status, (await res.text()).slice(0, 300));
    return (await res.json());
}
