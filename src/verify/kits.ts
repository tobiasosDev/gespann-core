import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { type HostBlock, IGNORE_OPTION, readHostBlocks } from "./blocks.ts";

/**
 * Building blocks (docs/kits.md): services a copy often needs, kept once in gespann so a recipe names
 * them in `uses` instead of scripting them again. Each one runs as a Docker container on the sandbox,
 * starts before `setup`, appends its addresses to $GESPANN_ENV once ready and is removed at the end.
 * A host can add blocks of its own (blocks.ts); those run as a process instead of a container.
 */

export interface KitOption {
  about: string;
  /** `env`: the name of an environment variable the block sets. `path`: a file, relative to the repo. `url`, `text`: see blocks.ts. */
  kind: "version" | "name" | "env" | "path" | "url" | "text";
  default?: string;
}

export interface Kit {
  name: string;
  /** What it stands in for, in a few words (Setup page, recipe check). */
  about: string;
  /** `service`: the real software (a database). `fake`: a stand-in for an outside provider. */
  kind: "service" | "fake";
  options: Record<string, KitOption>;
  /** The variables it sets, for these options. */
  provides(o: Options): string[];
  /** One line for the tester; `$VAR` is filled in from $GESPANN_ENV once the block is up. */
  note(o: Options): string;
  /** The container's image, its port(s) and what `docker run` adds. */
  image(o: Options): string;
  ports: number[];
  args?(o: Options): string[];
  /** Shell that exits 0 once the block answers; `$c` is the container, `$p<port>` its host ports. */
  check(o: Options): string;
  /** `KEY=value` lines it appends to $GESPANN_ENV once ready (values may use `$p<port>`). */
  exports(o: Options): string[];
  /** Shell run once after the block is ready (a seed); `$c` is the container. */
  once?(o: Options): string | undefined;
}

export type Options = Record<string, string>;

/** The tester's sheet in $GESPANN_WORK: each block the copy runs, its addresses filled in. */
export const KITS_FILE = "kits.md";

/** What a recipe's `uses` entry turns into: a background service with its ready check, and its removal. */
export interface KitUse {
  kit: string;
  options: Options;
  about: string;
  /** `fake`: the report names it as a stand-in. */
  kind: Kit["kind"];
  /** One of the host's blocks: it writes down the calls it does not cover (blocks.ts). */
  host?: boolean;
  provides: string[];
  note: string;
  run: string;
  ready: string;
  readyTimeout: number;
  /** Runs once after the block is ready, with the run's time left (a seed); a failure fails the run. */
  once?: string;
  /** Removes the container; exits non-zero only when it is still there afterwards. */
  stop: string;
}

const q = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
/** A value a recipe author wrote, in double quotes so `$GESPANN_PROJECT` still expands. */
const dq = (s: string) => `"${s.replace(/(["\\`])/g, "\\$1")}"`;

export const KITS: Record<string, Kit> = {
  postgres: {
    name: "postgres",
    about: "PostgreSQL database",
    kind: "service",
    options: {
      version: { about: "major version of the postgres image", kind: "version", default: "16" },
      database: { about: "database the app uses", kind: "name", default: "app" },
      env: { about: "variable that gets the connection URL", kind: "env", default: "DATABASE_URL" },
      seed: { about: "SQL file loaded once the database is up", kind: "path" },
    },
    provides: (o) => [o.env as string],
    note: (o) => `PostgreSQL runs at $${o.env} (user postgres, password gespann, database ${o.database}); the app's data is there.`,
    image: (o) => `postgres:${o.version}-alpine`,
    ports: [5432],
    args: (o) => ["-e", "POSTGRES_PASSWORD=gespann", "-e", `POSTGRES_DB=${o.database}`],
    // Over TCP: the image's first-start server listens on the socket only, so this waits for the real one.
    check: () => `docker exec "$c" pg_isready -q -h 127.0.0.1 -U postgres`,
    exports: (o) => [`${o.env}=postgres://postgres:gespann@127.0.0.1:$p5432/${o.database}`],
    once: (o) => (o.seed ? `docker exec -i "$c" psql -v ON_ERROR_STOP=1 -q -U postgres -d ${q(o.database as string)} < ${dq(o.seed)}` : undefined),
  },
  redis: {
    name: "redis",
    about: "Redis cache and queue",
    kind: "service",
    options: {
      version: { about: "major version of the redis image", kind: "version", default: "7" },
      env: { about: "variable that gets the connection URL", kind: "env", default: "REDIS_URL" },
    },
    provides: (o) => [o.env as string],
    note: (o) => `Redis runs at $${o.env}.`,
    image: (o) => `redis:${o.version}-alpine`,
    ports: [6379],
    check: () => `docker exec "$c" redis-cli ping | grep -q PONG`,
    exports: (o) => [`${o.env}=redis://127.0.0.1:$p6379`],
  },
  mail: {
    name: "mail",
    about: "Mail inbox (Mailpit) instead of a mail provider",
    kind: "fake",
    options: {},
    provides: () => ["SMTP_HOST", "SMTP_PORT", "SMTP_URL", "MAIL_UI"],
    note: () => "Every mail the app sends over SMTP lands in a test inbox instead of reaching anyone: open $MAIL_UI in the browser to read it and follow its links.",
    image: () => "axllent/mailpit:v1.27",
    ports: [1025, 8025],
    check: () => `curl -fsS "http://127.0.0.1:$p8025/readyz" >/dev/null`,
    exports: () => ["SMTP_HOST=127.0.0.1", "SMTP_PORT=$p1025", "SMTP_URL=smtp://127.0.0.1:$p1025", "MAIL_UI=http://127.0.0.1:$p8025"],
  },
  oauth: {
    name: "oauth",
    about: "OAuth / OpenID Connect sign-in provider",
    kind: "fake",
    options: {
      issuer: { about: "issuer id, the last part of the issuer URL", kind: "name", default: "default" },
    },
    provides: () => ["OAUTH_ISSUER", "OAUTH_CLIENT_ID", "OAUTH_CLIENT_SECRET"],
    note: () => "Sign-in through the OAuth provider at $OAUTH_ISSUER is a stand-in: its login page takes any user name and needs no password, so you can sign in as any user.",
    image: () => "ghcr.io/navikt/mock-oauth2-server:3.0.1",
    ports: [8080],
    args: () => ["-e", 'JSON_CONFIG={"interactiveLogin":true}'],
    check: (o) => `curl -fsS "http://127.0.0.1:$p8080/${o.issuer}/.well-known/openid-configuration" >/dev/null`,
    exports: (o) => [`OAUTH_ISSUER=http://127.0.0.1:$p8080/${o.issuer}`, "OAUTH_CLIENT_ID=gespann", "OAUTH_CLIENT_SECRET=gespann"],
  },
};

let hostBlocks: HostBlock[] | undefined;

/** Sets the blocks this host adds; returns why some were left out. The server calls it with its module's list. */
export function setHostBlocks(list: unknown): string[] {
  const { blocks, problems } = readHostBlocks(list, Object.keys(KITS));
  hostBlocks = blocks;
  return problems;
}

/** The host's blocks: as set, else from the file `$GESPANN_BLOCKS` names (a sandbox or a CI runner), else none. */
export function hostKits(): HostBlock[] {
  if (hostBlocks) return hostBlocks;
  const file = process.env.GESPANN_BLOCKS;
  if (!file) return [];
  let list: unknown;
  try {
    list = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    throw new Error(`could not read the building blocks in GESPANN_BLOCKS (${file}): ${(err as Error).message}`);
  }
  for (const p of setHostBlocks(list)) process.stderr.write(`GESPANN_BLOCKS: ${p}\n`);
  return hostBlocks ?? [];
}

/** Every block a recipe can name here. */
export const kitNames = (): string[] => [...Object.keys(KITS), ...hostKits().map((b) => b.name)];
export const isKit = (name: string): boolean => Object.hasOwn(KITS, name) || hostKits().some((b) => b.name === name);

const hostOptions = (b: HostBlock): Record<string, KitOption> => ({ ...b.options, ignore: IGNORE_OPTION });

const NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,62}$/;
const VERSION_RE = /^[0-9][0-9.]{0,15}$/;
const ENV_RE = /^[A-Z][A-Z0-9_]{1,63}$/;

/** Checks one option value; returns the problem or nothing. */
function badOption(o: KitOption, v: string): string | undefined {
  if (o.kind === "version" && !VERSION_RE.test(v)) return "a version such as 16";
  if (o.kind === "name" && !NAME_RE.test(v)) return "letters, digits, _ . -";
  if (o.kind === "env" && (!ENV_RE.test(v) || v.startsWith("GESPANN_"))) return "an environment variable in upper case, not starting with GESPANN_";
  if (o.kind === "path" && (v.startsWith("/") || v.split("/").includes("..") || /["`\\\n]/.test(v))) return "a file relative to the repo, or under $GESPANN_PROJECT";
  if ((o.kind === "url" || o.kind === "text") && /[\r\n]/.test(v)) return "one line";
  if (o.kind === "url" && !/^(https?:\/\/|\$)[^\s"'`\\]+$/.test(v)) return "an http address on the copy, such as http://127.0.0.1:3000/webhook or $APP_URL/webhook";
  return undefined;
}

/**
 * Turns one `uses` entry into the service it runs. `raw` options as written; returns the problems
 * instead when the kit or an option is unknown or invalid.
 */
export function useKit(name: string, raw: Record<string, unknown>, at: string): KitUse | string[] {
  const kit = Object.hasOwn(KITS, name) ? KITS[name] : undefined;
  const block = kit ? undefined : hostKits().find((b) => b.name === name);
  const known = kit?.options ?? (block && hostOptions(block));
  if (!known) return [`${at}: unknown building block "${name}"; known: ${kitNames().join(", ")}`];
  const problems: string[] = [];
  const options: Options = {};
  for (const [k, v] of Object.entries(raw)) {
    const o = Object.hasOwn(known, k) ? known[k] : undefined;
    if (!o) {
      problems.push(`${at}.${k}: unknown option of ${name}${Object.keys(known).length ? `; known: ${Object.keys(known).join(", ")}` : ", which takes none"}`);
      continue;
    }
    const s = typeof v === "number" ? String(v) : v;
    if (typeof s !== "string" || !s.trim()) {
      problems.push(`${at}.${k}: must be a non-empty string`);
      continue;
    }
    const bad = badOption(o, s);
    if (bad) problems.push(`${at}.${k}: ${bad}`);
    else options[k] = s;
  }
  if (problems.length) return problems;
  for (const [k, o] of Object.entries(known)) if (options[k] === undefined && o.default !== undefined) options[k] = o.default;

  if (block) return hostUse(block, options);
  if (!kit) return problems;

  const container = `gespann-$GESPANN_RUN-${name}`;
  const publish = kit.ports.flatMap((p) => ["-p", `127.0.0.1::${p}`]);
  const run = [
    `c="${container}"`,
    // A container a crashed run left behind would hold the name.
    `docker rm -f -v "$c" >/dev/null 2>&1`,
    `exec docker run --rm --name "$c" ${[...publish, ...(kit.args?.(options) ?? [])].map(q).join(" ")} ${q(kit.image(options))}`,
  ].join("\n");
  const ports = kit.ports.map((p) => `p${p}=$(docker port "$c" ${p}/tcp 2>/dev/null | head -1 | sed 's/.*://') && [ -n "$p${p}" ] || exit 1`);
  const once = kit.once?.(options);
  const ready = [
    `c="${container}"`,
    ...ports,
    `${kit.check(options)} || exit 1`,
    // Once only: the check runs again until it passes, and a later line wins anyway.
    `cat >> "$GESPANN_ENV" <<EOF\n${kit.exports(options).join("\n")}\nEOF`,
  ].join("\n");
  return {
    kit: name,
    options,
    about: kit.about,
    kind: kit.kind,
    provides: kit.provides(options),
    note: kit.note(options),
    run,
    ready,
    // The first run pulls the image.
    readyTimeout: 180,
    ...(once ? { once: `c="${container}"\n${once}` } : {}),
    // `docker rm` fails while `--rm` is already removing the stopped container: wait up to 20 s until Docker
    // answers that it is gone. A Docker that does not answer never counts as gone.
    stop: `c="${container}"\ndocker rm -f -v "$c" >/dev/null 2>&1 && exit 0\nfor i in $(seq \${GESPANN_KIT_STOP_WAIT:-20}); do ids=$(docker ps -aq --filter "name=^$c$") && [ -z "$ids" ] && exit 0; sleep 1; done\nexit 1`,
  };
}

/** A host block runs as a process of the runner (`gespann verify block`), which teardown stops like any service. */
function hostUse(block: HostBlock, options: Options): KitUse {
  const bin = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "../bin.ts" : "../bin.js", import.meta.url));
  const env = `"$GESPANN_WORK/block-${block.name}.env"`;
  return {
    kit: block.name,
    options,
    about: block.about,
    kind: "fake",
    host: true,
    provides: Object.keys(block.provides),
    note: block.note,
    run: `rm -f ${env}\nexec ${q(process.execPath)} ${q(bin)} verify block ${q(block.name)} --options ${q(JSON.stringify(options))} --vars-file ${env}`,
    ready: `[ -s ${env} ] || exit 1\ncat ${env} >> "$GESPANN_ENV"`,
    readyTimeout: 30,
    stop: ":",
  };
}

/** The catalog as the Setup page and the setup agent see it. */
export function catalog(): { name: string; about: string; kind: Kit["kind"]; provides: string[]; options: { name: string; about: string; default?: string }[] }[] {
  const listed = (options: Record<string, KitOption>) => Object.entries(options).map(([n, o]) => ({ name: n, about: o.about, ...(o.default !== undefined ? { default: o.default } : {}) }));
  const own = Object.values(KITS).map((k) => {
    const defaults = Object.fromEntries(Object.entries(k.options).flatMap(([n, o]) => (o.default !== undefined ? [[n, o.default]] : [])));
    return { name: k.name, about: k.about, kind: k.kind, provides: k.provides(defaults), options: listed(k.options) };
  });
  const host = hostKits().map((b) => ({ name: b.name, about: b.about, kind: "fake" as const, provides: Object.keys(b.provides), options: listed(hostOptions(b)) }));
  return [...own, ...host];
}
