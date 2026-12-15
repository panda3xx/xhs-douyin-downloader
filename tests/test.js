'use strict';

const assert = require('node:assert/strict');
const {
  extractXhsUrls,
  extractInitialStateFromHtml,
  locateNoteObject,
  normalizeNoteData,
} = require('../src/parser');
const {
  extractDouyinUrls,
  extractAwemeId,
  toNoWatermarkPlayUrl,
  extractRouterDataFromHtml,
  locateDouyinItem,
  normalizeDouyinItem,
} = require('../src/douyinParser');
const { detectExtFromMagic, sanitizeFilename } = require('../src/downloader');
const { createServerApp } = require('../src/server');

async function main() {
  console.log('=== 1. 口令提取测试 ===');
  const shareText =
    '42 某某发布了一篇小红书笔记，快来看吧！ 😆 abc123 😆 http://xhslink.com/a/FooBar123，复制本条信息打开小红书。\n另一条：https://www.xiaohongshu.com/explore/67a1b2c3d4e5f60718293a4b?xsec_token=XYZ_123&xsec_source=pc_feed。';
  const urls = extractXhsUrls(shareText);
  assert.equal(urls.length, 2);
  assert.equal(urls[0], 'http://xhslink.com/a/FooBar123');
  assert.ok(urls[1].includes('xsec_token=XYZ_123'));
  console.log('  ✅ 多条分享口令提取通过');

  console.log('\n=== 2. __INITIAL_STATE__ 与 Live Photo / 视频解析测试 ===');
  const mockLiveHtml = `
    <html><body><script>window.__INITIAL_STATE__={"extraMap":new Map([]),"note":{"noteDetailMap":{"67a1b2c3d4e5f60718293a4b":{"note":{"noteId":"67a1b2c3d4e5f60718293a4b","type":"normal","title":"综艺表情包合集","desc":"测试实况图","extra":undefined,"user":{"nickname":"测试作者","userId":"u1"},"tagList":[{"name":"表情包"}],"imageList":[{"width":1080,"height":1080,"livePhoto":true,"infoList":[{"imageScene":"WB_DFT","url":"http://sns-webpic-qc.xhscdn.com/test/1.webp"}],"stream":{"EF4":[{"masterUrl":"http://sns-video-bd.xhscdn.com/live1.mp4","width":1080,"height":1080,"weight":62}]}},{"width":1080,"height":1440,"livePhoto":false,"urlDefault":"https://sns-webpic-qc.xhscdn.com/test/2.jpg"}]}}}}}</script></body></html>
  `;
  const st1 = extractInitialStateFromHtml(mockLiveHtml);
  const note1 = locateNoteObject(st1, '67a1b2c3d4e5f60718293a4b');
  const norm1 = normalizeNoteData(note1, 'https://www.xiaohongshu.com/explore/67a1b2c3d4e5f60718293a4b');
  assert.equal(norm1.noteType, 'live');
  assert.equal(norm1.counts.images, 1);
  assert.equal(norm1.counts.liveVideos, 1);
  assert.equal(norm1.items.length, 2);
  assert.equal(norm1.items.find((i) => i.kind === 'live_video').url, 'https://sns-video-bd.xhscdn.com/live1.mp4');
  console.log('  ✅ 桌面端图文 + Live Photo 实况视频解析通过');

  const mockVideoHtml = `
    <html><body><script>window.__INITIAL_STATE__={"noteData":{"data":{"noteData":{"id":"67b1b2c3d4e5f60718293a4c","type":"video","title":"无水印视频测试","desc":"","user":{"nickName":"视频作者"},"imageList":[{"urlDefault":"https://sns-webpic-qc.xhscdn.com/cover.jpg"}],"video":{"consumer":{"originVideoKey":"stream/origin_no_wm.mp4"},"media":{"stream":{"h264":[{"masterUrl":"https://sns-video-bd.xhscdn.com/fallback.mp4","width":1080,"height":1920}]}}}}}}}</script></body></html>
  `;
  const st2 = extractInitialStateFromHtml(mockVideoHtml);
  const note2 = locateNoteObject(st2);
  const norm2 = normalizeNoteData(note2, 'https://www.xiaohongshu.com/discovery/item/67b1b2c3d4e5f60718293a4c');
  assert.equal(norm2.noteType, 'video');
  assert.equal(norm2.counts.videos, 1);
  assert.equal(norm2.items[0].url, 'https://sns-video-bd.xhscdn.com/stream/origin_no_wm.mp4');
  assert.equal(norm2.items[0].backupUrls[0], 'https://sns-video-bd.xhscdn.com/fallback.mp4');
  console.log('  ✅ 移动端视频笔记 originVideoKey 优先 + 备用流降级解析通过');

  console.log('\n=== 2.5 抖音口令、无水印视频与图文实况解析测试 ===');
  const dyShare = '4.89 复制打开抖音，看看【测试作品】 https://v.douyin.com/iRNBxyz/ 05/12';
  const dyUrls = extractDouyinUrls(dyShare);
  assert.equal(dyUrls.length, 1);
  assert.equal(dyUrls[0], 'https://v.douyin.com/iRNBxyz/');
  assert.equal(extractAwemeId('https://www.douyin.com/video/7412345678901234567?modal_id=1'), '7412345678901234567');
  assert.equal(
    toNoWatermarkPlayUrl('https://aweme.snssdk.com/aweme/v1/playwm/?video_id=abc&ratio=720p'),
    'https://aweme.snssdk.com/aweme/v1/play/?video_id=abc&ratio=720p'
  );
  const mockDyVideoHtml = `<html><body><script>window._ROUTER_DATA = {"loaderData":{"video_(id)/page":{"videoInfoRes":{"item_list":[{"aweme_id":"7412345678901234567","desc":"抖音无水印测试 #搞笑","author":{"nickname":"抖音达人"},"video":{"width":1080,"height":1920,"duration":5200,"play_addr":{"url_list":["https://aweme.snssdk.com/aweme/v1/playwm/?video_id=v1"]},"origin_cover":{"url_list":["https://p3-sign.douyinpic.com/cover.jpg"]}}}]}}}}</script></body></html>`;
  const dyItem1 = locateDouyinItem(extractRouterDataFromHtml(mockDyVideoHtml));
  const dyNorm1 = normalizeDouyinItem(dyItem1, 'https://www.iesdouyin.com/share/video/7412345678901234567/');
  assert.equal(dyNorm1.platform, 'douyin');
  assert.equal(dyNorm1.counts.videos, 1);
  assert.equal(dyNorm1.items[0].url, 'https://aweme.snssdk.com/aweme/v1/play/?video_id=v1');

  const mockDySlidesHtml = `<html><body><script>window._ROUTER_DATA = {"loaderData":{"slides_(id)/page":{"videoInfoRes":{"item_list":[{"aweme_id":"7412345678901234568","desc":"抖音实况图文","author":{"nickname":"图文作者"},"images":[{"width":1080,"height":1080,"url_list":["https://p3-sign.douyinpic.com/i1.jpeg"],"video":{"play_addr":{"url_list":["https://aweme.snssdk.com/aweme/v1/playwm/?video_id=live1"]}}}]}]}}}}</script></body></html>`;
  const dyNorm2 = normalizeDouyinItem(locateDouyinItem(extractRouterDataFromHtml(mockDySlidesHtml)));
  assert.equal(dyNorm2.counts.images, 0);
  assert.equal(dyNorm2.counts.liveVideos, 1);
  assert.equal(dyNorm2.items.length, 1);
  assert.ok(dyNorm2.items.find((i) => i.kind === 'live_video').url.includes('/play/'));
  console.log('  ✅ 抖音无水印视频 + 图文实况解析通过');

  console.log('\n=== 3. 文件魔数识别与文件名清洗测试 ===');
  assert.equal(detectExtFromMagic(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])), '.jpg');
  assert.equal(detectExtFromMagic(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0, 0, 0, 0])), '.png');
  assert.equal(detectExtFromMagic(Buffer.from('RIFF\x00\x00\x00\x00WEBP', 'binary')), '.webp');
  assert.equal(detectExtFromMagic(Buffer.from('\x00\x00\x00\x18ftypmp42', 'binary')), '.mp4');
  assert.equal(sanitizeFilename('测试:标题/含*非法?字符...'), '测试_标题_含_非法_字符');
  console.log('  ✅ 魔数检测与文件名清洗通过');

  console.log('\n=== 4. HTTP 服务与代理域名白名单冒烟测试 ===');
  const { server } = createServerApp();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    const rState = await fetch(`http://127.0.0.1:${port}/api/state`);
    assert.equal(rState.status, 200);
    const stJson = await rState.json();
    assert.ok(stJson.settings.downloadDir);

    const rHtml = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(rHtml.status, 200);
    assert.ok((await rHtml.text()).includes('小红书 & 抖音无水印解析下载'));

    // 安全检查：非小红书域名必须 403 拒绝代理
    const rBlocked = await fetch(`http://127.0.0.1:${port}/api/proxy?url=${encodeURIComponent('https://example.com/a.jpg')}`);
    assert.equal(rBlocked.status, 403);
    console.log(`  ✅ HTTP 服务与防 SSRF 域名白名单测试通过 (端口 ${port})`);
  } finally {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }

  console.log('\n🎉 全部测试通过！');
}

main().catch((err) => {
  console.error('❌ 测试失败:', err);
  process.exit(1);
});
