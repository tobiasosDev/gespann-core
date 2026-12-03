import { appendFileSync, existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { readOptional } from "./restart-state.mjs";

const logDir = join(process.env.ACCEPTANCE_STATE_DIR ?? process.env.DATA_DIR, "fixture-codex-models");

// Default and External worker each share their own state directory with their Codex stand-in.
export function enableModelLog() {
  mkdirSync(logDir, { recursive: true });
}

export function recordModel(lastFile, args, openRouter) {
  const attempt = basename(dirname(dirname(lastFile)));
  if (!/^[a-f0-9]{12}$/.test(attempt) || !existsSync(logDir)) return;
  const { values: { model } } = parseArgs({
    args,
    options: { model: { type: "string", short: "m" } },
    strict: false,
  });
  const time = new Date().toISOString().slice(11, 19);
  const argument = model === undefined ? "no model argument (Codex default)" : `model argument ${JSON.stringify(model)}`;
  const file = join(logDir, attempt);
  const pending = `${file}.${process.pid}.tmp`;
  const responses = openRouter ? `\n${time} Fixture OpenRouter Responses API returned ${openRouter}` : "";
  writeFileSync(pending, `${time} Fixture Codex received ${argument}${responses}\n`);
  renameSync(pending, file);
}

export function modelLog(token) {
  // The workers use the first and second 12 characters of the run token for their two attempts.
  if (typeof token !== "string" || !/^[a-f0-9]{24}/.test(token)) return "";
  return [token.slice(0, 12), token.slice(12, 24)]
    .map((attempt) => readOptional(join(logDir, attempt)) ?? "")
    .join("");
}

export function recordOperatorPrompt(lastFile, prompt, candidates) {
  const attempt = basename(dirname(dirname(lastFile)));
  if (!/^[a-f0-9]{12}$/.test(attempt) || !existsSync(logDir)) return;
  const rules = prompt.split("\n").filter((line) => /operator setting|operator or admin setting/i.test(line));
  appendFileSync(join(logDir, attempt), `Fixture operator candidates: ${JSON.stringify(candidates)}\nFixture operator prompt lines:\n${rules.length ? rules.join("\n") : "(none)"}\n`);
}

export function recordCiPrompt(lastFile, { rules, planned, omitted }) {
  const attempt = basename(dirname(dirname(lastFile)));
  if (!/^[a-f0-9]{12}$/.test(attempt) || !existsSync(logDir)) return;
  appendFileSync(join(logDir, attempt), [
    "Fixture CI prompt lines:",
    ...rules,
    `Fixture smoke checks to run: ${planned.map(({ name }) => name).join(", ") || "(none)"}`,
    `Fixture smoke checks omitted: ${omitted.join(", ") || "(none)"}`,
    "",
  ].join("\n"));
}
