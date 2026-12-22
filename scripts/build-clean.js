'use strict';

/**
 * 干净的构建入口。
 *
 * WorkBuddy 等工具会往 shell 里注入：
 *   NODE_OPTIONS=--require=.../node-language-shim.cjs
 * Vite 子进程继承这个 NODE_OPTIONS 后会静默退出（npm 只报 exit 1，没有具体错误）。
 *
 * 这个脚本只影响构建子进程，不改用户全局环境。
 */
const { spawnSync } = require('child_process');

const env = { ...process.env };
delete env.NODE_OPTIONS;
delete env.ELECTRON_RUN_AS_NODE;

const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const r = spawnSync(npm, ['run', 'build'], {
  stdio: 'inherit',
  env,
  shell: process.platform === 'win32',
});

process.exit(r.status == null ? 1 : r.status);
