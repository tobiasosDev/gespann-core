#!/usr/bin/env node
// A local Claude Code protocol fixture, backed by the same deterministic demo tester.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { performancePr, readsPrGoal, testsDemoPr } from './fixture-goal.mjs';

const agent = basename(process.argv[1]).replace('fixture-', '').replace('.mjs', '');
const credentials = {
  claude: ['CLAUDE_CODE_OAUTH_TOKEN', 'sk-ant-oat01-gespann_fixture_token_0123456789'],
  copilot: ['COPILOT_GITHUB_TOKEN', 'github_pat_gespann_fixture_token_0123456789'],
  grok: ['XAI_API_KEY', 'xai-gespann_fixture_key_0123456789'],
};
const args = process.argv.slice(2);
if (args[0] === 'login' && ((agent === 'copilot' && args[1] === '--device-code') || (agent === 'grok' && args[1] === '--device-auth'))) {
  const state = process.env.ACCEPTANCE_STATE_DIR || '/fixture-state';
  const code = randomBytes(4).toString('hex').toUpperCase().replace(/(.{4})/, '$1-');
  const pending = join(state, `device-${code}`);
  writeFileSync(pending, agent, { mode: 0o666 });
  chmodSync(pending, 0o666);
  const url = agent === 'copilot' ? 'https://github.com/login/device' : 'https://accounts.x.ai/oauth2/device';
  console.log(`To authenticate, visit ${url} and enter code ${code}\nFor this fixture, approve the code at /fixture/device on the acceptance copy.`);
  try {
    const deadline = Date.now() + 14 * 60 * 1000;
    while (readFileSync(pending, 'utf8') !== 'approved' && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 500));
    if (readFileSync(pending, 'utf8') !== 'approved') throw new Error('Fixture device code expired');
    if (agent === 'copilot') {
      const dir = join(homedir(), '.copilot');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'config.json'), JSON.stringify({ authTokens: { fixture: { token: credentials.copilot[1] } }, lastLoggedInUser: { login: 'acceptance-tester' } }), { mode: 0o600 });
    } else {
      const dir = join(homedir(), '.grok');
      mkdirSync(dir, { recursive: true });
      const now = Date.now();
      writeFileSync(join(dir, 'auth.json'), JSON.stringify({ 'https://fixture.invalid::fixture': { key: 'fixture-access-token', refresh_token: 'fixture-refresh-token', user_id: 'fixture-user', email: 'tester@fixture.invalid', create_time: new Date(now).toISOString(), expires_at: new Date(now + 2 * 3600000).toISOString() } }), { mode: 0o600 });
    }
    console.log('Fixture sign-in complete.');
  } finally {
    rmSync(pending, { force: true });
  }
  process.exit(0);
}
const [variable, token] = credentials[agent] ?? [];
const grokAuth = agent === 'grok' && (() => {
  try { return JSON.parse(readFileSync(join(homedir(), '.grok', 'auth.json'), 'utf8'))['https://fixture.invalid::fixture']?.key === 'fixture-access-token'; } catch { return false; }
})();
if (!variable || (process.env[variable] !== token && !grokAuth)) {
  console.error(`Fixture ${agent} rejected the credential.`);
  process.exit(1);
}
delete process.env[variable];
const option = (name) => args[args.indexOf(name) + 1];
const prompt = agent === 'claude' ? readFileSync(0, 'utf8') : agent === 'copilot' ? option('-p') : readFileSync(option('--prompt-file'), 'utf8');
let last;
const work = prompt.match(/Read the PR text in (\/[\w./-]+)\/pr\.md/);
const setup = prompt.match(/Write these files into (\/[\w./-]+) \(not into the repository\)/);
const repair = prompt.match(/The recipe and its scripts are in (\/[\w./-]+) \(verify\.yml/);
const suggest = prompt.match(/Write (\/[\w./-]+): the checks a tester/);
if (work) last = join(work[1], 'last.txt');
else if (setup) last = join(dirname(setup[1]), 'setup-last.txt');
else if (repair) last = join(dirname(repair[1]), 'repair-last.txt');
else if (suggest) last = join(dirname(suggest[1]), 'suggest-last.txt');
else throw new Error('Unsupported fixture Claude prompt');
const modelFlag = agent === 'grok' ? '-m' : '--model';
const model = args.includes(modelFlag) ? option(modelFlag) : 'CLI default';
console.error(`Fixture ${agent} accepted its credential; model: ${model}.`);
const result = spawnSync('/acceptance/fixture-codex.mjs', ['exec', '-o', last], { input: prompt, encoding: 'utf8', env: { ...process.env, ACCEPTANCE_CLAUDE_RUN: '1' } });
if (result.stdout) process.stderr.write(result.stdout);
if (result.stderr) process.stderr.write(result.stderr);
if (result.status !== 0) process.exit(result.status || 1);
const goalSummary = readsPrGoal(prompt) && [42, performancePr.number].some((pr) => testsDemoPr(prompt, pr));
if (work && !goalSummary) {
  const verdictFile = join(dirname(work[1]), 'out', 'verdict.json');
  const verdict = JSON.parse(readFileSync(verdictFile, 'utf8'));
  verdict.summary += ` Fixture ${agent} ran with model ${model}.`;
  writeFileSync(verdictFile, JSON.stringify(verdict) + '\n');
}
const answer = readFileSync(last, 'utf8');
rmSync(last, { force: true });
console.log(JSON.stringify(agent === 'claude' ? { type: 'result', is_error: false, result: answer } : agent === 'copilot' ? { type: 'assistant.message', data: { content: answer } } : { text: answer }));
