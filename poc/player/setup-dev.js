#!/usr/bin/env node
'use strict';

/**
 * Developer bootstrap:
 *   1. install npm deps for apps/web and apps/shell
 *   2. download libVLC / mpv / Node / ffmpeg runtimes into resources/runtime
 *   3. generate test media with bundled ffmpeg
 *   4. build web frontend
 *
 * Usage:
 *   npm run setup
 *   node poc/player/setup-dev.js --skip-install
 *   node poc/player/setup-dev.js --skip-runtimes --skip-build
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const repoRoot = path.resolve(__dirname, '..', '..');
const playerDir = __dirname;
const flags = new Set(process.argv.slice(2));
const isWin = process.platform === 'win32';

function log(msg) { console.log(`\n[setup] ${msg}`); }

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, {
    cwd: opts.cwd || repoRoot,
    stdio: 'inherit',
    env: process.env,
  });
  if (r.error) throw r.error;
  if (r.status !== 0) {
    throw new Error(`${cmd} ${args.join(' ')} failed (exit ${r.status})`);
  }
}

function npmCmd() {
  return isWin ? 'npm.cmd' : 'npm';
}

/** Windows 下直接 spawn npm.cmd 会 EINVAL，需要走 shell */
function runNpm(args, cwd = repoRoot) {
  const r = spawnSync(npmCmd(), args, {
    cwd,
    stdio: 'inherit',
    env: process.env,
    shell: isWin,
  });
  if (r.error) throw r.error;
  if (r.status !== 0) {
    throw new Error(`npm ${args.join(' ')} failed (exit ${r.status})`);
  }
}

/** Prefer PowerShell 7 (pwsh); fall back to Windows built-in powershell 5.1 */
function powershell() {
  if (!isWin) return { cmd: 'pwsh', prefix: ['-NoProfile', '-File'] };
  const probe = spawnSync('pwsh', ['-NoProfile', '-Command', 'exit 0'], { stdio: 'ignore' });
  if (!probe.error && probe.status === 0) {
    return { cmd: 'pwsh', prefix: ['-NoProfile', '-File'] };
  }
  return { cmd: 'powershell', prefix: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File'] };
}

function runPs(script) {
  const ps = powershell();
  const file = path.join(playerDir, script);
  if (!fs.existsSync(file)) throw new Error(`missing script: ${file}`);
  log(`run ${script} (${ps.cmd})`);
  run(ps.cmd, [...ps.prefix, file]);
}

function installDeps() {
  for (const dir of ['apps/web', 'apps/shell']) {
    log(`install deps: ${dir}`);
    runNpm(['install', '--no-audit', '--no-fund'], path.join(repoRoot, dir));
  }
}

function downloadRuntimes() {
  runPs('fetch-vlc.ps1');
  runPs('fetch-mpv.ps1');
  runPs('fetch-node.ps1');
  runPs('fetch-ffmpeg.ps1');
  runPs('make-testmedia.ps1');
}

function buildWeb() {
  log('build web frontend');
  runNpm(['run', 'build:web']);
}

function main() {
  log(`repo: ${repoRoot}`);
  if (!flags.has('--skip-install')) installDeps();
  else log('skip npm install (--skip-install)');
  if (!flags.has('--skip-runtimes')) downloadRuntimes();
  else log('skip runtime downloads (--skip-runtimes)');
  if (!flags.has('--skip-build')) buildWeb();
  else log('skip web build (--skip-build)');

  log('setup complete');
  console.log('  start: npm start');
  console.log('  dev:   npm run dev');
  console.log('  test:  npm test');
}

try {
  main();
} catch (e) {
  console.error(`\n[setup] failed: ${e.message}`);
  process.exit(1);
}
