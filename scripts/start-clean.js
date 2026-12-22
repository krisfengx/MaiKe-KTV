'use strict';

/**
 * 干净的应用启动入口。
 *
 * WorkBuddy 往 shell 注入的两个环境变量会坑 Electron：
 *   ELECTRON_RUN_AS_NODE=1  → electron.exe 当普通 node 跑，main.js 里 app 是 undefined
 *   NODE_OPTIONS=--require=... → 子进程继承后可能出现难以定位的启动异常
 *
 * 这个脚本只在启动子进程里删掉它们，不改用户全局环境。
 */
const { spawnSync } = require('child_process');

const env = { ...process.env };
delete env.NODE_OPTIONS;
delete env.ELECTRON_RUN_AS_NODE;

const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const r = spawnSync(npm, ['run', 'start'], {
  stdio: 'inherit',
  env,
  shell: process.platform === 'win32',
});

process.exit(r.status == null ? 1 : r.status);
