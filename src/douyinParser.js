'use strict';

/**
 * 抖音公开分享链接解析器（支持无水印视频、图文合集、实况动图与背景音乐）
 *
 * 流程：
 *   1. 从分享口令提取 v.douyin.com / douyin.com / iesdouyin.com 链接
 *   2. 使用移动端 UA 跟随重定向获取作品 ID (aweme_id)
 *   3. 请求移动端分享页 https://www.iesdouyin.com/share/video/<id>/（或 slides）
 *   4. 解析页面内嵌的 window._ROUTER_DATA -> loaderData -> videoInfoRes.item_list[0]
 *   5. 将 playwm 替换为无水印 play 直链，提取视频 / 图文 / 实况视频 / 封面
 */

const MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';

const DOUYIN_URL_REGEX =
  /https?:\/\/(?:[a-zA-Z0-9-]+\.)?(?:douyin\.com|iesdouyin\.com)\/[^\s"'<>，。！？、；：（）【】《》]+/g;

function extractDouyinUrls(text) {
  if (!text) return [];
  const matches = String(text).match(DOUYIN_URL_REGEX) || [];
  const seen = new Set();
  const out = [];
  for (let u of matches) {
    u = u.replace(/[.,;!?)\]}]+$/, '');
    if (!seen.has(u)) {
      seen.add(u);
      out.push(u);
    }
  }
  return out;
}

function normalizeUrl(url) {
  if (!url) return '';
  const s = String(url).trim();
  if (s.startsWith('//')) return 'https:' + s;
  if (s.startsWith('http://')) return 'https://' + s.slice(7);
  return s;
}

function toNoWatermarkPlayUrl(url) {
  const clean = normalizeUrl(url);
  if (!clean) return '';
  return clean.replace('/playwm/', '/play/').replace('playwm', 'play');
}

function extractAwemeId(url) {
  const patterns = [
    /\/(?:video|note|slides|share\/video|share\/note|share\/slides)\/(\d{15,22})/,
    /[?&]modal_id=(\d{15,22})/,
    /\/(\d{18,22})(?:[/?#]|$)/,
  ];
  for (const re of patterns) {
    const m = re.exec(url);
    if (m) return m[1];
  }
  return '';
}

/**
 * 从移动端分享页 HTML 提取 window._ROUTER_DATA JSON
 */
function extractRouterDataFromHtml(html) {
  if (!html) return null;
  const re = /window\._ROUTER_DATA\s*=\s*(\{[\s\S]*?\})\s*<\/script>/;
  const m = re.exec(html);
  if (!m) return null;
  const raw = m[1].trim().replace(/;$/, '');
  const sanitized = raw
    .replace(/:\s*undefined\b/g, ':null')
    .replace(/,\s*undefined\b/g, ',null')
    .replace(/\[\s*undefined\b/g, '[null');
  try {
    return JSON.parse(sanitized);
  } catch (err) {
    throw new Error(`解析抖音 _ROUTER_DATA 失败: ${err.message}`);
  }
}

/**
 * 从 _ROUTER_DATA.loaderData 中定位 item_list[0]
 */
function locateDouyinItem(routerData) {
  if (!routerData || typeof routerData !== 'object') return null;
  const loaderData = routerData.loaderData;
  if (!loaderData || typeof loaderData !== 'object') return null;

  for (const key of Object.keys(loaderData)) {
    const page = loaderData[key];
    if (!page || typeof page !== 'object') continue;
    const itemList =
      (page.videoInfoRes && page.videoInfoRes.item_list) ||
      (page.noteInfoRes && page.noteInfoRes.item_list) ||
      page.item_list;
    if (Array.isArray(itemList) && itemList.length > 0 && itemList[0]) {
      return itemList[0];
    }
  }
  return null;
}

/**
 * 将抖音原始作品对象转换为与小红书一致的统一数据结构
 */
function normalizeDouyinItem(raw, sourceUrl = '') {
  const awemeId = String(raw.aweme_id || '');
  const desc = String(raw.desc || '').trim();
  const title = desc.split(/\r?\n/)[0].slice(0, 48) || `抖音作品_${awemeId}`;
  const authorObj = raw.author || {};
  const author = {
    nickname: String(authorObj.nickname || '抖音用户'),
    userId: String(authorObj.uid || authorObj.sec_uid || ''),
    avatar: normalizeUrl(
      (authorObj.avatar_thumb && authorObj.avatar_thumb.url_list && authorObj.avatar_thumb.url_list[0]) || ''
    ),
  };

  const tags = Array.isArray(raw.text_extra)
    ? raw.text_extra.map((t) => t && t.hashtag_name).filter(Boolean)
    : [];

  const items = [];

  // 1. 抖音图文 / 实况合集（实况图只保留实况动图项，不重复展示静态帧）
  if (Array.isArray(raw.images) && raw.images.length > 0) {
    raw.images.forEach((img, idx) => {
      const urls = (Array.isArray(img.url_list) ? img.url_list : []).map(normalizeUrl).filter(Boolean);
      const bestImg = urls.find((u) => !u.includes('.heic')) || urls[0] || '';
      const liveUrls =
        img.video && img.video.play_addr && Array.isArray(img.video.play_addr.url_list)
          ? img.video.play_addr.url_list.map(toNoWatermarkPlayUrl).filter(Boolean)
          : [];
      const isLive = liveUrls.length > 0;

      if (isLive) {
        items.push({
          index: idx + 1,
          kind: 'live_video',
          label: `图 ${idx + 1}（Live 实况）`,
          url: liveUrls[0],
          backupUrls: liveUrls.slice(1),
          coverUrl: bestImg,
          ext: '.mp4',
          width: Number(img.video.width || img.width) || 0,
          height: Number(img.video.height || img.height) || 0,
          isLivePhoto: true,
          platform: 'douyin',
        });
      } else if (bestImg) {
        items.push({
          index: idx + 1,
          kind: 'image',
          label: `图 ${idx + 1}`,
          url: bestImg,
          backupUrls: urls.slice(1),
          coverUrl: bestImg,
          ext: '.jpg',
          width: Number(img.width) || 0,
          height: Number(img.height) || 0,
          isLivePhoto: false,
          platform: 'douyin',
        });
      }
    });
  } else if (raw.video) {
    // 2. 抖音短视频
    const video = raw.video;
    const rawList = (video.play_addr && Array.isArray(video.play_addr.url_list) ? video.play_addr.url_list : [])
      .map(toNoWatermarkPlayUrl)
      .filter(Boolean);
    const coverUrl = normalizeUrl(
      (video.origin_cover && video.origin_cover.url_list && video.origin_cover.url_list[0]) ||
        (video.cover && video.cover.url_list && video.cover.url_list[0]) ||
        ''
    );

    if (rawList.length > 0) {
      items.push({
        index: 1,
        kind: 'video',
        label: '无水印视频',
        url: rawList[0],
        backupUrls: rawList.slice(1),
        coverUrl,
        ext: '.mp4',
        width: Number(video.width) || 0,
        height: Number(video.height) || 0,
        duration: Number(video.duration) ? Math.round(Number(video.duration) / 1000) : 0,
        platform: 'douyin',
      });
    }
    if (coverUrl) {
      items.push({
        index: 2,
        kind: 'cover',
        label: '视频封面',
        url: coverUrl,
        backupUrls: [],
        coverUrl,
        ext: '.jpg',
        platform: 'douyin',
      });
    }
  }

  const liveCount = items.filter((i) => i.kind === 'live_video').length;
  const imageCount = items.filter((i) => i.kind === 'image' || i.kind === 'live_image').length;
  const videoCount = items.filter((i) => i.kind === 'video').length;

  return {
    platform: 'douyin',
    noteId: awemeId,
    title,
    desc,
    author,
    tags,
    noteType: videoCount > 0 ? 'video' : liveCount > 0 ? 'live' : 'image',
    sourceUrl,
    counts: { total: items.length, images: imageCount, liveVideos: liveCount, videos: videoCount },
    items,
  };
}

async function resolvePlayRedirectIfNeeded(url) {
  if (!url || (!url.includes('aweme.snssdk.com') && !url.includes('iesdouyin.com/aweme/v1/play'))) {
    return url;
  }
  try {
    const resp = await fetch(url, {
      method: 'GET',
      headers: { 'User-Agent': MOBILE_UA, Referer: 'https://www.douyin.com/' },
      redirect: 'manual',
      signal: AbortSignal.timeout(12000),
    });
    const loc = resp.headers.get('location');
    if (loc) return normalizeUrl(loc);
  } catch (_) {}
  return url;
}

/**
 * 解析一条抖音分享链接（v.douyin.com / douyin.com / iesdouyin.com）
 */
async function parseDouyinUrl(rawInput, options = {}) {
  const urls = extractDouyinUrls(rawInput);
  if (urls.length === 0) {
    throw new Error('未识别到有效的抖音链接');
  }
  const inputUrl = urls[0];
  const cookie = String(options.douyinCookie || '').trim();
  const baseHeaders = {
    'User-Agent': MOBILE_UA,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'zh-CN,zh;q=0.9',
  };
  if (cookie) baseHeaders.Cookie = cookie;

  // 第一步：跟随短链重定向拿到最终 URL 与 aweme_id
  let finalUrl = inputUrl;
  let html = '';
  const firstResp = await fetch(inputUrl, {
    method: 'GET',
    headers: baseHeaders,
    redirect: 'follow',
    signal: AbortSignal.timeout(20000),
  });
  finalUrl = firstResp.url || inputUrl;
  html = await firstResp.text();

  let routerData = extractRouterDataFromHtml(html);
  let rawItem = locateDouyinItem(routerData);

  // 如果直链是桌面版 douyin.com/video/xxx（不含 _ROUTER_DATA），自动转查 iesdouyin 移动分享页
  if (!rawItem) {
    const awemeId = extractAwemeId(finalUrl) || extractAwemeId(inputUrl);
    if (!awemeId) {
      throw new Error('未能从抖音链接中提取作品 ID，请确认复制的是完整的抖音分享链接');
    }
    const isSlides = finalUrl.includes('/note/') || finalUrl.includes('/slides/');
    const shareUrls = isSlides
      ? [
          `https://www.iesdouyin.com/share/slides/${awemeId}/`,
          `https://www.iesdouyin.com/share/video/${awemeId}/`,
        ]
      : [
          `https://www.iesdouyin.com/share/video/${awemeId}/`,
          `https://www.iesdouyin.com/share/slides/${awemeId}/`,
        ];

    for (const shareUrl of shareUrls) {
      const r = await fetch(shareUrl, {
        method: 'GET',
        headers: baseHeaders,
        redirect: 'follow',
        signal: AbortSignal.timeout(20000),
      });
      const text = await r.text();
      const rd = extractRouterDataFromHtml(text);
      const found = locateDouyinItem(rd);
      if (found) {
        rawItem = found;
        finalUrl = r.url || shareUrl;
        break;
      }
    }
  }

  if (!rawItem) {
    throw new Error(
      '未能读取到该抖音作品数据（可能已删除、设为私密，或触发了风控验证）。请尝试重新在抖音 App 点击分享复制链接。'
    );
  }

  const parsed = normalizeDouyinItem(rawItem, finalUrl);
  if (parsed.items.length === 0) {
    throw new Error('已读取到抖音作品信息，但未找到可下载的视频或图片');
  }

  // 解析无水印视频的 302 真实 CDN 直链，提升播放器预览与下载稳定性
  for (const item of parsed.items) {
    if (item.kind === 'video' || item.kind === 'live_video') {
      item.url = await resolvePlayRedirectIfNeeded(item.url);
    }
  }

  return parsed;
}

module.exports = {
  MOBILE_UA,
  extractDouyinUrls,
  extractAwemeId,
  toNoWatermarkPlayUrl,
  extractRouterDataFromHtml,
  locateDouyinItem,
  normalizeDouyinItem,
  parseDouyinUrl,
};
