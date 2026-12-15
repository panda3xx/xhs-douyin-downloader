#!/usr/bin/env node
'use strict';

const path = require('node:path');
const { extractXhsUrls, parseXhsUrl } = require('./parser');
const { extractDouyinUrls, parseDouyinUrl } = require('./douyinParser');
const { downloadNoteItems } = require('./downloader');
const { AppStore } = require('./store');

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 0 || args.includes('-h') || args.includes('--help')) {
    console.log(`
小红书无水印解析下载 CLI（自用版）

用法:
  node src/cli.js "<小红书分享口令或链接>" [--out <目录>] [--format jpg|png|original] [--cookie "<cookie>"]
`);
    process.exit(0);
  }

  const store = new AppStore(path.resolve(__dirname, '..'));
  let outDir = store.settings.downloadDir;
  let imageFormat = store.settings.imageFormat;
  let cookie = store.settings.cookie;
  const textParts = [];

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--out' && args[i + 1]) outDir = path.resolve(args[++i]);
    else if (args[i] === '--format' && args[i + 1]) imageFormat = args[++i];
    else if (args[i] === '--cookie' && args[i + 1]) cookie = args[++i];
    else textParts.push(args[i]);
  }

  const fullText = textParts.join(' ');
  const tasks = [
    ...extractXhsUrls(fullText).map((url) => ({ platform: 'xhs', url })),
    ...extractDouyinUrls(fullText).map((url) => ({ platform: 'douyin', url })),
  ];
  if (tasks.length === 0) {
    console.error('❌ 未找到有效的小红书或抖音链接');
    process.exit(1);
  }

  for (const t of tasks) {
    console.log(`\n🔎 正在解析 [${t.platform === 'douyin' ? '抖音' : '小红书'}]: ${t.url}`);
    const note =
      t.platform === 'douyin' ? await parseDouyinUrl(t.url) : await parseXhsUrl(t.url, { cookie });
    console.log(`  标题: ${note.title} | 作者: ${note.author.nickname}`);
    console.log(`  素材: 图片 ${note.counts.images} 张，Live 实况视频 ${note.counts.liveVideos} 个，视频 ${note.counts.videos} 个`);
    const res = await downloadNoteItems(note, null, outDir, { imageFormat });
    console.log(`  ✅ 已保存 ${res.saved.length} 个文件到: ${res.noteDir}`);
    if (res.errors.length) {
      res.errors.forEach((e) => console.error(`  ⚠️ 失败 [${e.label}]: ${e.error}`));
    }
  }
}

main().catch((err) => {
  console.error('❌ 错误:', err.message);
  process.exit(1);
});
