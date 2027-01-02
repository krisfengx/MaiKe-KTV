/**
 * 音高分析子进程（主进程 fork）
 * ============================
 * 把 ffmpeg 解码 + Phonalyze 逐帧 F0 + 逐字聚合放到独立进程，
 * 避免 CPU 密集计算卡住 Electron 主进程和播放。
 */
'use strict';

const pitch = require('./index');

process.on('message', async (msg) => {
  const { filePath, wordLines, dataRoot, songId } = msg || {};
  try {
    const result = await pitch.analyzeFile({
      filePath,
      wordLines,
      onProgress: (p) => process.send?.({ type: 'progress', p }),
    });
    await pitch.saveCache(dataRoot, songId, result);
    process.send?.({ type: 'done', result });
  } catch (e) {
    process.send?.({ type: 'error', error: e?.message || String(e) });
  } finally {
    setTimeout(() => process.exit(0), 50);
  }
});
