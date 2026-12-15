'use strict';

const vm = require('node:vm');

/**
 * 小红书公开分享链接解析器
 *
 * 支持：
 *   1. 从整段分享口令中自动提取一条或多条链接（xhslink.com / xiaohongshu.com/explore / discovery/item）
 *   2. 手动跟随 302 重定向保留 xsec_token / xsec_source 参数，并在跨域名跳转后向 xiaohongshu.com 正确附带用户 Cookie
 *   3. 兼容解析桌面端 (note.noteDetailMap) 与移动端 (noteData.data.noteData) 的 window.__INITIAL_STATE__（含 Map/Set/undefined）
 *   4. 提取无水印高清原图 (imageList)、Live Photo 实况图视频流 (h264 / EF4 等动态编码键)、
 *      以及视频笔记无水印原片 (originVideoKey -> stream)
 */

const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const URL_REGEX =
  /https?:\/\/(?:[a-zA-Z0-9-]+\.)?(?:xhslink\.com|xiaohongshu\.com)\/[^\s"'<>，。！？、；：（）【】《》]+/g;

function extractXhsUrls(text) {
  if (!text) return [];
  const matches = String(text).match(URL_REGEX) || [];
  const seen = new Set();
  const out = [];
  for (let u of matches) {
    // 清理尾部可能混入的标点
    u = u.replace(/[.,;!?)\]}]+$/, '');
    if (!seen.has(u)) {
      seen.add(u);
      out.push(u);
    }
  }
  return out;
}

function normalizeUrlProtocol(url) {
  if (!url) return '';
  const s = String(url).trim();
  if (s.startsWith('//')) return 'https:' + s;
  if (s.startsWith('http://')) return 'https://' + s.slice(7);
  return s;
}

/**
 * 清洗小红书图片 URL，尽量获取无水印最高清原画直链
 * 常见形式：
 *   - https://sns-webpic-qc.xhscdn.com/20250101/.../1040g00830...!...nd_dft_wlteh_webp_3
 *   - http://sns-webpic-qc.xhscdn.com/.../spectrum/1040g0k030...!nd_dft_wgth_webp_3
 * 去掉 `!` 后的水印/缩放样式参数（或使用官方无水印原图路径）即可拿到干净原图
 */
function buildWatermarkFreeImageUrl(imgItem) {
  if (!imgItem || typeof imgItem !== 'object') return '';

  // 优先从 infoList 中找 WB_DFT（默认大图），其次 urlDefault / urlPre / url
  let raw = '';
  if (Array.isArray(imgItem.infoList)) {
    const dft = imgItem.infoList.find((x) => x && x.imageScene === 'WB_DFT' && x.url);
    const prv = imgItem.infoList.find((x) => x && x.imageScene === 'WB_PRV' && x.url);
    raw = (dft && dft.url) || (prv && prv.url) || '';
  }
  if (!raw) raw = imgItem.urlDefault || imgItem.url || imgItem.urlPre || '';
  raw = normalizeUrlProtocol(raw);

  // 尝试提取 traceId / fileId（非 spectrum 旧结构可直接走 ci.xiaohongshu.com 无水印）
  const fileId = imgItem.fileId || imgItem.traceId || '';
  if (raw) {
    // 提取路径中的 token（若包含 /spectrum/ 必须保留完整路径；否则去掉 ! 后面的样式后缀往往是无水印高清图，
    // 但新版 sns-webpic-qc 带有签名的 URL 去掉 ! 后可能 403，因此保留原始直链作为 fallback，同时把 nd_dft_wlteh_webp_3 换成无水印格式）
    // 实测：xhscdn.com 的 urlDefault 本身在网页端即无小红书右下角水印！
    return raw;
  }
  if (fileId) {
    return `https://ci.xiaohongshu.com/${fileId}?imageView2/2/w/format/png`;
  }
  return '';
}

function pickBestStreamUrl(streamObj) {
  if (!streamObj || typeof streamObj !== 'object') return { url: '', backups: [], codec: '' };
  // 优先 H.264 及新版 EF4，其次 H.265 / EF5 / AV1 / EF6 / EF7，并兜底遍历所有数组字段
  const preferred = ['h264', 'EF4', 'h265', 'EF5', 'av1', 'EF6', 'EF7'];
  const allKeys = [...preferred, ...Object.keys(streamObj).filter((k) => !preferred.includes(k))];
  for (const codec of allKeys) {
    const list = streamObj[codec];
    if (!Array.isArray(list) || list.length === 0) continue;
    // 按分辨率/码率/权重降序挑选最高清一条
    const sorted = [...list]
      .filter((s) => s && (s.masterUrl || (Array.isArray(s.backupUrls) && s.backupUrls.length)))
      .sort((a, b) => {
        const areaA = (Number(a.width) || 0) * (Number(a.height) || 0);
        const areaB = (Number(b.width) || 0) * (Number(b.height) || 0);
        if (areaB !== areaA) return areaB - areaA;
        const bitDiff = (Number(b.videoBitrate) || 0) - (Number(a.videoBitrate) || 0);
        if (bitDiff !== 0) return bitDiff;
        return (Number(b.weight) || 0) - (Number(a.weight) || 0);
      });
    if (sorted.length > 0) {
      const best = sorted[0];
      const master = normalizeUrlProtocol(best.masterUrl || best.backupUrls[0] || '');
      const backups = (Array.isArray(best.backupUrls) ? best.backupUrls : [])
        .map(normalizeUrlProtocol)
        .filter(Boolean);
      if (master) {
        return {
          url: master,
          backups,
          codec,
          width: Number(best.width) || 0,
          height: Number(best.height) || 0,
        };
      }
    }
  }
  return { url: '', backups: [], codec: '' };
}

function toPlainObject(val, depth = 0) {
  if (depth > 28 || val === null || typeof val !== 'object') return val;
  if (val instanceof Map || (val.constructor && val.constructor.name === 'Map')) {
    const obj = {};
    for (const [k, v] of val.entries()) obj[String(k)] = toPlainObject(v, depth + 1);
    return obj;
  }
  if (val instanceof Set || (val.constructor && val.constructor.name === 'Set')) {
    return Array.from(val, (item) => toPlainObject(item, depth + 1));
  }
  if (Array.isArray(val)) return val.map((item) => toPlainObject(item, depth + 1));
  const out = {};
  for (const k of Object.keys(val)) out[k] = toPlainObject(val[k], depth + 1);
  return out;
}

/**
 * 从 HTML 中提取 window.__INITIAL_STATE__ 并安全转换为纯 JS 对象（兼容 undefined / new Map / new Set）
 */
function extractInitialStateFromHtml(html) {
  if (!html) return null;
  const marker = 'window.__INITIAL_STATE__=';
  const startIdx = html.indexOf(marker);
  if (startIdx < 0) return null;

  const rest = html.slice(startIdx + marker.length);
  const endIdx = rest.indexOf('</script>');
  let rawText = (endIdx >= 0 ? rest.slice(0, endIdx) : rest).trim();
  if (rawText.endsWith(';')) rawText = rawText.slice(0, -1).trim();

  // 先尝试标准 JSON.parse（最快）；遇到新版 SSR 的 new Map([]) / new Set([]) 再走隔离沙箱求值
  const sanitized = rawText
    .replace(/:\s*undefined\b/g, ':null')
    .replace(/,\s*undefined\b/g, ',null')
    .replace(/\[\s*undefined\b/g, '[null');
  try {
    return JSON.parse(sanitized);
  } catch (_) {
    try {
      const evaluated = vm.runInNewContext(`(${rawText})`, Object.create(null), { timeout: 600 });
      return toPlainObject(evaluated);
    } catch (err) {
      throw new Error(`解析页面 __INITIAL_STATE__ 失败: ${err.message}`);
    }
  }
}

/**
 * 从 __INITIAL_STATE__ 中定位核心 note 对象（兼容桌面端与移动端页面结构）
 */
function locateNoteObject(state, hintedNoteId = '') {
  if (!state || typeof state !== 'object') return null;

  // 1. 桌面端结构：state.note.noteDetailMap[noteId].note
  const detailMap = state.note && state.note.noteDetailMap;
  if (detailMap && typeof detailMap === 'object') {
    if (hintedNoteId && detailMap[hintedNoteId] && detailMap[hintedNoteId].note) {
      const n = detailMap[hintedNoteId].note;
      if (Object.keys(n).length > 0) return n;
    }
    for (const key of Object.keys(detailMap)) {
      const entry = detailMap[key];
      if (entry && entry.note && (entry.note.noteId || entry.note.title || entry.note.imageList || entry.note.video)) {
        return entry.note;
      }
    }
  }

  // 2. 移动端结构：state.noteData.data.noteData
  const mobileNote = state.noteData && state.noteData.data && state.noteData.data.noteData;
  if (mobileNote && typeof mobileNote === 'object' && Object.keys(mobileNote).length > 0) {
    return mobileNote;
  }

  return null;
}

/**
 * 将小红书原始 note 对象整理为干净统一的数据结构
 */
function normalizeNoteData(note, sourceUrl = '') {
  const noteId = String(note.noteId || note.id || '');
  const title = String(note.title || '').trim();
  const desc = String(note.desc || '').trim();
  const user = note.user || {};
  const author = {
    nickname: String(user.nickname || user.nickName || '小红书用户'),
    userId: String(user.userId || user.id || ''),
    avatar: normalizeUrlProtocol(user.avatar || ''),
  };
  const tags = Array.isArray(note.tagList)
    ? note.tagList.map((t) => t && t.name).filter(Boolean)
    : [];

  const noteType = note.type === 'video' ? 'video' : 'normal';
  const items = [];

  // 1. 视频笔记
  if (noteType === 'video' || (note.video && (note.video.consumer || note.video.media))) {
    const video = note.video || {};
    const consumerKey = video.consumer && video.consumer.originVideoKey;
    const streamPick = pickBestStreamUrl(video.media && video.media.stream);

    // 优先使用无水印原片直链，备用 stream.h264 masterUrl
    const originUrl = consumerKey ? `https://sns-video-bd.xhscdn.com/${consumerKey}` : '';
    const primaryUrl = originUrl || streamPick.url;
    const backupUrls = [];
    if (originUrl && streamPick.url && streamPick.url !== originUrl) {
      backupUrls.push(streamPick.url);
    }
    for (const b of streamPick.backups) {
      if (b !== primaryUrl && !backupUrls.includes(b)) backupUrls.push(b);
    }

    const coverImg =
      Array.isArray(note.imageList) && note.imageList.length > 0
        ? buildWatermarkFreeImageUrl(note.imageList[0])
        : '';

    if (primaryUrl) {
      items.push({
        index: 1,
        kind: 'video',
        label: '无水印视频',
        url: primaryUrl,
        backupUrls,
        coverUrl: coverImg,
        ext: '.mp4',
        width: streamPick.width || Number(video.capa && video.capa.width) || 0,
        height: streamPick.height || Number(video.capa && video.capa.height) || 0,
        duration: Number(video.capa && video.capa.duration) || 0,
      });
    }
    if (coverImg) {
      items.push({
        index: 2,
        kind: 'cover',
        label: '视频封面',
        url: coverImg,
        backupUrls: [],
        coverUrl: coverImg,
        ext: '.jpg',
      });
    }
  }

  // 2. 图文 / Live Photo 实况图笔记（实况图只保留实况动图视频项，不重复展示静态帧）
  if (noteType !== 'video' && Array.isArray(note.imageList)) {
    note.imageList.forEach((img, idx) => {
      const imgUrl = buildWatermarkFreeImageUrl(img);
      const isLive = Boolean(img && img.livePhoto);
      const livePick = isLive ? pickBestStreamUrl(img.stream) : { url: '', backups: [] };

      if (isLive && livePick.url) {
        items.push({
          index: idx + 1,
          kind: 'live_video',
          label: `图 ${idx + 1}（Live 实况）`,
          url: livePick.url,
          backupUrls: livePick.backups,
          coverUrl: imgUrl,
          ext: '.mp4',
          width: livePick.width || Number(img.width) || 0,
          height: livePick.height || Number(img.height) || 0,
          isLivePhoto: true,
        });
      } else if (imgUrl) {
        items.push({
          index: idx + 1,
          kind: 'image',
          label: `图 ${idx + 1}`,
          url: imgUrl,
          backupUrls: [],
          coverUrl: imgUrl,
          ext: '.jpg',
          width: Number(img.width) || 0,
          height: Number(img.height) || 0,
          isLivePhoto: false,
        });
      }
    });
  }

  const liveCount = items.filter((i) => i.kind === 'live_video').length;
  const imageCount = items.filter((i) => i.kind === 'image' || i.kind === 'live_image').length;
  const videoCount = items.filter((i) => i.kind === 'video').length;

  return {
    platform: 'xhs',
    noteId,
    title: title || desc.slice(0, 32) || `小红书笔记_${noteId}`,
    desc,
    author,
    tags,
    noteType: videoCount > 0 ? 'video' : liveCount > 0 ? 'live' : 'image',
    sourceUrl,
    counts: { total: items.length, images: imageCount, liveVideos: liveCount, videos: videoCount },
    items,
  };
}

function extractNoteIdFromUrl(url) {
  const m = /\/(?:explore|discovery\/item|user\/profile\/[^/]+)\/([a-fA-F0-9]{24})/.exec(url);
  return m ? m[1] : '';
}

/**
 * 手动跟随重定向，确保跨域名（xhslink.com -> www.xiaohongshu.com）跳转后仍向 xiaohongshu.com 发送用户 Cookie
 * （标准 fetch 的 redirect:'follow' 会在跨域重定向时自动剥离 Cookie 头）
 */
async function fetchXhsWithRedirects(startUrl, cookie) {
  let currentUrl = startUrl;
  for (let hop = 0; hop < 8; hop++) {
    const parsed = new URL(currentUrl);
    const headers = {
      'User-Agent': DESKTOP_UA,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      Referer: 'https://www.xiaohongshu.com/',
    };
    if (cookie && (parsed.hostname === 'xiaohongshu.com' || parsed.hostname.endsWith('.xiaohongshu.com'))) {
      headers.Cookie = cookie;
    }

    const resp = await fetch(currentUrl, {
      method: 'GET',
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(20000),
    });

    if (resp.status >= 300 && resp.status < 400) {
      const loc = resp.headers.get('location');
      if (loc) {
        currentUrl = new URL(loc, currentUrl).toString();
        if (currentUrl.startsWith('http://www.xiaohongshu.com/')) {
          currentUrl = 'https://' + currentUrl.slice(7);
        }
        continue;
      }
    }

    const html = await resp.text();
    return { finalUrl: currentUrl, status: resp.status, html };
  }
  throw new Error('小红书链接重定向次数过多');
}

/**
 * 请求小红书分享链接并解析出无水印媒体列表
 */
async function parseXhsUrl(rawInput, options = {}) {
  const urls = extractXhsUrls(rawInput);
  if (urls.length === 0) {
    throw new Error('未识别到有效的小红书链接（支持 xhslink.com 或 xiaohongshu.com）');
  }
  const targetUrl = urls[0];
  const cookie = String(options.cookie || '').trim();

  const { finalUrl, html } = await fetchXhsWithRedirects(targetUrl, cookie);

  if (finalUrl.includes('/404') || finalUrl.includes('error_code=300031')) {
    throw new Error('笔记无法访问（可能已删除、设为私密，或链接缺少有效的 xsec_token）');
  }
  if (finalUrl.includes('captcha') || finalUrl.includes('website-login/captcha')) {
    throw new Error(
      '小红书触发了安全验证（滑块/登录墙）。请点右上角「📱 扫码登录小红书」重新登录后重试。'
    );
  }
  if (finalUrl.includes('/login?redirectPath=')) {
    throw new Error(
      '小红书要求登录后才能查看该笔记（当前 Cookie 可能已过期或未登录）。请点右上角「📱 扫码登录小红书」重新扫码后再试。'
    );
  }

  const state = extractInitialStateFromHtml(html);
  if (!state) {
    throw new Error(
      '页面未包含笔记数据（可能需要登录态或触发了风控）。请点右上角「📱 扫码登录小红书」登录后重试。'
    );
  }

  const hintedId = extractNoteIdFromUrl(finalUrl);
  const note = locateNoteObject(state, hintedId);
  if (!note) {
    throw new Error(
      '未能从页面中读取到笔记详情（请点右上角「📱 扫码登录小红书」重新登录，或确认粘贴的是完整分享链接）。'
    );
  }

  const parsed = normalizeNoteData(note, finalUrl);
  if (parsed.items.length === 0) {
    throw new Error('已读取到笔记信息，但未找到可下载的图片或视频流');
  }
  return parsed;
}

module.exports = {
  DESKTOP_UA,
  extractXhsUrls,
  extractInitialStateFromHtml,
  locateNoteObject,
  normalizeNoteData,
  parseXhsUrl,
};
