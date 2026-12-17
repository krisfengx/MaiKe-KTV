'use strict';
/**
 * 开发启动器：先起 Vite（localhost:5173），等它真的能访问后再起 Electron。
 * 之前 npm run dev 只起 Electron，Vite 没开就会 ERR_CONNECTION_REFUSED + 黑屏。
 */
const { spawn } = require('child_process');
const path = require('path');

const root = path.resolve(__dirname, '../../..');
const webDir = path.join(root, 'apps/web');
const shellDir = path.join(root, 'apps/shell');
let vite = null;
let electron = null;
let stopping = false;

function cleanup(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const child of [electron, vite]) {
    if (child && !child.killed) {
      try { child.kill(); } catch { /* 忽略 */ }
    }
  }
  process.exit(code);
}
process.on('SIGINT', () => cleanup(0));
process.on('SIGTERM', () => cleanup(0));

console.log('[dev] 启动 Vite (http://localhost:5173)…');
const viteBin = path.join(webDir, 'node_modules', 'vite', 'bin', 'vite.js');
vite = spawn('node', [viteBin], { cwd: webDir, stdio: 'inherit', env: process.env });
vite.on('exit', (code) => {
  if (!stopping) {
    console.error('[dev] Vite 已退出，关闭 Electron');
    cleanup(code || 1);
  }
});

async function waitForVite() {
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    try {
      const r = await fetch('http://localhost:5173/', { signal: AbortSignal.timeout(1000) });
      if (r.ok) return;
    } catch { /* 还没起来 */ }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error('Vite 启动超时：http://localhost:5173/ 无法访问');
}

waitForVite().then(() => {
  if (stopping) return;
  console.log('[dev] Vite 已就绪，启动 Electron…');
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  const electronCli = path.join(shellDir, 'node_modules', 'electron', 'cli.js');
  const args = [electronCli, '.', '--dev', '--disable-gpu', '--in-process-gpu'];
  if (process.env.KTV_DEBUG_PORT) args.push(`--remote-debugging-port=${process.env.KTV_DEBUG_PORT}`);
  electron = spawn('node', args, {
    cwd: shellDir, stdio: 'inherit', env,
  });
  electron.on('exit', (code) => {
    if (!stopping) {
      console.log('[dev] Electron 已退出，关闭 Vite');
      cleanup(code || 0);
    }
  });
}).catch((e) => {
  console.error('[dev]', e.message);
  cleanup(1);
});
