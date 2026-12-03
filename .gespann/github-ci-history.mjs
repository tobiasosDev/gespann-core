const context = "fixture/ci";
const checkName = "fixture/ci-check";
const rateLimitSeconds = 15;

function page(url, items, wrap = (rows) => rows) {
  const integer = (name, fallback) => {
    const value = Number(url.searchParams.get(name));
    return Number.isSafeInteger(value) && value > 0 ? value : fallback;
  };
  const size = Math.min(integer("per_page", 30), 100);
  const number = integer("page", 1);
  const headers = new Headers();
  if (number * size < items.length) {
    const next = new URL(url);
    next.searchParams.set("page", String(number + 1));
    headers.set("link", `<${next.href}>; rel="next"`);
  }
  return Response.json(wrap(items.slice((number - 1) * size, number * size)), { headers });
}

export function createCiFixture(saved, demoId) {
  const history = new Map(saved.ciHistory ?? []);
  let limitedUntil = saved.ciLimitedUntil ?? 0;
  const key = (repoId, head) => `${repoId}:${head}`;
  for (const [head, state] of saved.upstreamOverrides ?? []) {
    if (!history.has(key(demoId, head))) history.set(key(demoId, head), [state]);
  }
  const attempts = (repoId, head) => history.get(key(repoId, head)) ?? ["success"];

  return {
    snapshot: () => ({ ciHistory: [...history], ciLimitedUntil: limitedUntil }),
    state: (repoId, head) => attempts(repoId, head)[0],
    update(repoId, head, action) {
      if (action === "limit") limitedUntil = Date.now() + rateLimitSeconds * 1000;
      else if (action === "reset") {
        history.delete(key(repoId, head));
        limitedUntil = 0;
      } else {
        const previous = history.get(key(repoId, head)) ?? [];
        if (previous[0] !== action) history.set(key(repoId, head), [action, ...previous]);
      }
    },
    read(url, repoId, head, endpoint, publishedChecks, appSlug, upstream) {
      if (upstream && Date.now() < limitedUntil && !url.searchParams.has("check_name")) {
        return Response.json({ message: "Fixture installation rate limit" }, {
          status: 429, headers: { "retry-after": String(Math.ceil((limitedUntil - Date.now()) / 1000)) },
        });
      }
      const states = upstream ? attempts(repoId, head) : [];
      const statuses = states.map((state, index) => ({
        id: states.length - index, context, state,
        target_url: `https://fixture-ci.example.test/${head}/${states.length - index}`,
      }));
      if (endpoint === "status") return page(url, statuses.slice(0, 1), (rows) => ({
        state: statuses[0]?.state ?? "pending", statuses: rows, total_count: statuses.length ? 1 : 0,
      }));
      if (endpoint === "statuses") return page(url, statuses);

      const runs = [
        ...[...publishedChecks].filter(([, check]) => check.head_sha === head)
          .map(([id, check]) => ({ ...check, id, app: { slug: appSlug } })),
        ...states.map((state, index) => ({
          id: 1_000_000 + states.length - index, name: checkName, head_sha: head, app: { slug: "fixture-ci" },
          status: state === "pending" ? "in_progress" : "completed", conclusion: state === "pending" ? null : state,
        })),
      ].sort((a, b) => b.id - a.id);
      const name = url.searchParams.get("check_name");
      const seen = new Set();
      const selected = runs.filter((run) => {
        if (name && run.name !== name) return false;
        if (url.searchParams.get("filter") === "all") return true;
        const group = `${run.app.slug}:${run.name}`;
        if (seen.has(group)) return false;
        seen.add(group);
        return true;
      });
      return page(url, selected, (rows) => ({ total_count: selected.length, check_runs: rows }));
    },
  };
}
