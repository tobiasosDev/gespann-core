// Also embedded in the orchestrator for a fresh device-login sandbox.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function installTool(name, lock, env) {
  if (name === 'grok') {
    const platform = ({darwin: 'macos', linux: 'linux'})[process.platform];
    const arch = ({arm64: 'aarch64', x64: 'x86_64'})[process.arch];
    const target = platform + '-' + arch;
    const checksum = lock.sha256[target];
    if (!checksum) throw new Error('No reviewed Grok binary for ' + target);
    const dir = join(env.HOME, '.grok', 'bin');
    mkdirSync(dir, { recursive: true });
    const stage = mkdtempSync(join(dir, '.install-'));
    try {
      const compressed = join(stage, 'download.gz'), binary = join(stage, 'grok');
      const url = 'https://storage.googleapis.com/grok-build-public-artifacts/cli/grok-' + lock.version + '-' + target + '.gz';
      execFileSync('curl', ['--proto', '=https', '--proto-redir', '=https', '-fsSL', '--max-time', '180', '-o', compressed, url], {env});
      const fd = openSync(binary, 'wx', 0o600);
      try { execFileSync('gzip', ['-dc', compressed], {env, stdio: ['ignore', fd, 'inherit']}); }
      finally { closeSync(fd); }
      const sum = createHash('sha256').update(readFileSync(binary)).digest('hex');
      if (sum !== checksum) throw new Error('Could not verify the Grok executable.');
      chmodSync(binary, 0o755);
      renameSync(binary, join(dir, 'grok'));
    } finally { rmSync(stage, {recursive:true,force:true}); }
    return;
  }
  const prefix = env.NPM_CONFIG_PREFIX || execFileSync('npm', ['prefix','-g'], {env,encoding:'utf8'}).trim();
  const bin = join(prefix, 'bin');
  const root = join(prefix, 'lib', 'gespann-tools');
  mkdirSync(bin, {recursive:true});
  mkdirSync(root, {recursive:true});
  const digest = createHash('sha256').update(JSON.stringify(lock)).digest('hex');
  const final = join(root, digest);
  const stage = mkdtempSync(join(root, '.install-'));
  try {
    if (!existsSync(final)) {
      writeFileSync(join(stage,'package.json'), JSON.stringify(lock.packages['']));
      writeFileSync(join(stage,'package-lock.json'), JSON.stringify(lock));
      execFileSync('npm', ['ci','--no-audit','--no-fund'], {cwd:stage,env,stdio:'inherit'});
      if (!existsSync(join(stage,'node_modules','.bin',name))) throw new Error('Could not install ' + name);
      try { renameSync(stage, final); } catch (err) { if (!existsSync(final)) throw err; }
    }
    symlinkSync(join(final,'node_modules','.bin',name), join(bin,'.' + name + '-' + process.pid));
    renameSync(join(bin,'.' + name + '-' + process.pid), join(bin,name));
  } finally { rmSync(stage, {recursive:true,force:true}); }
}
