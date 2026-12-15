(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const els = {
    urlInput: $('urlInput'),
    parseBtn: $('parseBtn'),
    pasteParseBtn: $('pasteParseBtn'),
    clearInputBtn: $('clearInputBtn'),
    errorBox: $('errorBox'),
    resultsSection: $('resultsSection'),
    historyList: $('historyList'),
    clearHistoryBtn: $('clearHistoryBtn'),
    openDirBtn: $('openDirBtn'),
    settingsBtn: $('settingsBtn'),
    cookieBadge: $('cookieBadge'),
    qrLoginTopBtn: $('qrLoginTopBtn'),
    qrLoginModalBtn: $('qrLoginModalBtn'),
    settingsModal: $('settingsModal'),
    closeSettingsBtn: $('closeSettingsBtn'),
    cancelSettingsBtn: $('cancelSettingsBtn'),
    saveSettingsBtn: $('saveSettingsBtn'),
    clearCookieBtn: $('clearCookieBtn'),
    downloadDirInput: $('downloadDirInput'),
    pickDirBtn: $('pickDirBtn'),
    imageFormatSelect: $('imageFormatSelect'),
    cookieInput: $('cookieInput'),
    cookieStatusText: $('cookieStatusText'),
    toast: $('toast'),
  };

  let toastTimer = null;
  function showToast(msg) {
    els.toast.textContent = msg;
    els.toast.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => els.toast.classList.add('hidden'), 3000);
  }

  function formatBytes(b) {
    if (!b) return '';
    if (b < 1024) return `${b} B`;
    if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
    return `${(b / (1024 * 1024)).toFixed(2)} MB`;
  }

  function esc(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  async function api(url, opts = {}) {
    const r = await fetch(url, opts);
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || `请求失败 (${r.status})`);
    return data;
  }

  function proxyUrl(u) {
    return `/api/proxy?url=${encodeURIComponent(u)}`;
  }

  function renderHistory(list) {
    if (!list || list.length === 0) {
      els.historyList.innerHTML = '<div class="muted">暂无解析记录</div>';
      return;
    }
    els.historyList.innerHTML = '';
    for (const h of list) {
      const row = document.createElement('div');
      row.className = 'history-row';
      const pTag = h.platform === 'douyin' ? '🎵 抖音' : '📕 小红书';
      row.innerHTML = `
        <div>
          <span class="platform-chip ${h.platform === 'douyin' ? 'chip-dy' : 'chip-xhs'}">${pTag}</span>
          <strong>${esc(h.title)}</strong>
          <span class="muted"> · ${esc(h.author)} · 图 ${h.counts.images} / Live ${h.counts.liveVideos} / 视频 ${h.counts.videos}</span>
        </div>
        <span class="muted">点击重新解析</span>
      `;
      row.addEventListener('click', () => {
        els.urlInput.value = h.sourceUrl;
        doParse();
      });
      els.historyList.appendChild(row);
    }
  }

  /**
   * 为批量导出（微信 GIF / TG 贴纸）挑选去重后的目标列表：
   *   - 若某张图是 Live 实况图且已有对应的 live_video，只保留动态 live_video，避免同画面重复导出静态帧
   *   - 视频笔记跳过封面 cover，只转换视频本身
   *   - 纯静态图片全部保留
   */
  function pickStickerBatchItems(note) {
    const liveIndices = new Set(
      note.items.filter((it) => it.kind === 'live_video').map((it) => it.index)
    );
    const hasVideo = note.items.some((it) => it.kind === 'video');
    return note.items.filter((it) => {
      if (it.kind === 'live_image' && liveIndices.has(it.index)) return false;
      if (it.kind === 'cover' && hasVideo) return false;
      return true;
    });
  }

  function renderNotes(notes) {
    els.resultsSection.innerHTML = '';
    for (const note of notes) {
      const card = document.createElement('div');
      card.className = 'note-card';
      const hasLiveOrVideo = note.items.some((i) => i.kind === 'live_video' || i.kind === 'video');
      const batchTargets = pickStickerBatchItems(note);

      const pTag = note.platform === 'douyin' ? '🎵 抖音' : '📕 小红书';
      card.innerHTML = `
        <div class="note-header">
          <div>
            <div class="note-title"><span class="platform-chip ${note.platform === 'douyin' ? 'chip-dy' : 'chip-xhs'}">${pTag}</span>${esc(note.title)}</div>
            <div class="note-meta">
              <span>作者：${esc(note.author.nickname)}</span>
              <span>图片 ${note.counts.images}</span>
              <span>Live 实况视频 ${note.counts.liveVideos}</span>
              <span>视频 ${note.counts.videos}</span>
            </div>
          </div>
          <div class="note-actions">
            <button class="btn btn-wechat btn-sm" data-act="dl-all-wx-gif" title="全部转为适配微信的 GIF（长边≤300px，严格<980KB）">💬 全部保存微信 GIF (${batchTargets.length})</button>
            <button class="btn btn-tg btn-sm" data-act="dl-all-tg" title="全部转为 Telegram 贴纸（动图转 512px ≤256KB WebM，静图转 512px ≤512KB WebP）">✈️ 全部保存 TG 格式 (${batchTargets.length})</button>
            ${
              hasLiveOrVideo
                ? '<button class="btn btn-secondary btn-sm" data-act="dl-videos">🎬 仅保存全部实况/视频</button>'
                : ''
            }
            <button class="btn btn-primary btn-sm" data-act="dl-all">📥 全部保存到本地文件夹</button>
          </div>
        </div>
        ${note.desc ? `<div class="note-desc">${esc(note.desc)}</div>` : ''}
        <div class="media-grid"></div>
      `;

      const grid = card.querySelector('.media-grid');
      note.items.forEach((item) => {
        const isVid = item.kind === 'video' || item.kind === 'live_video';
        const el = document.createElement('div');
        el.className = 'media-item';
        const badgeCls =
          item.kind === 'live_video' ? 'kind-live' : item.kind === 'video' ? 'kind-video' : '';
        const badgeTxt =
          item.kind === 'live_video'
            ? 'LIVE 实况视频'
            : item.kind === 'video'
            ? '无水印视频'
            : item.kind === 'cover'
            ? '封面'
            : '原画图片';

        el.innerHTML = `
          <div class="media-preview">
            ${
              isVid
                ? `<video src="${proxyUrl(item.url)}" poster="${item.coverUrl ? proxyUrl(item.coverUrl) : ''}" controls loop muted playsinline preload="metadata"></video>`
                : `<img src="${proxyUrl(item.url)}" loading="lazy" alt="" />`
            }
            <span class="kind-pill ${badgeCls}">${badgeTxt}</span>
          </div>
          <div class="media-body">
            <div class="media-label">${esc(item.label)}</div>
            <div class="media-btns">
              <button class="btn btn-secondary btn-sm" data-save="1">⬇️ 保存</button>
              <button class="btn btn-wechat btn-sm" data-gif="1">💬 微信 GIF</button>
              <button class="btn btn-tg btn-sm" data-tg="1">✈️ TG 贴纸</button>
            </div>
          </div>
        `;

        el.querySelector('[data-save]').addEventListener('click', async (ev) => {
          const btn = ev.currentTarget;
          btn.disabled = true;
          btn.textContent = '下载中...';
          try {
            const res = await api('/api/download-item', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ item, title: note.title }),
            });
            showToast(`已保存 (${formatBytes(res.size)}) 到 ${res.dir}`);
          } catch (err) {
            showToast(`下载失败: ${err.message}`);
          } finally {
            btn.disabled = false;
            btn.textContent = '⬇️ 保存';
          }
        });

        el.querySelector('[data-gif]').addEventListener('click', async (ev) => {
          const btn = ev.currentTarget;
          btn.disabled = true;
          btn.textContent = '压缩中...';
          try {
            const res = await api('/api/to-wechat-gif', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ item, title: note.title }),
            });
            showToast(`微信 GIF 已生成 (${formatBytes(res.size)})！`);
            await openFolder(res.dir);
          } catch (err) {
            showToast(`转换失败: ${err.message}`);
          } finally {
            btn.disabled = false;
            btn.textContent = '💬 微信 GIF';
          }
        });

        el.querySelector('[data-tg]').addEventListener('click', async (ev) => {
          const btn = ev.currentTarget;
          btn.disabled = true;
          btn.textContent = '转换中...';
          try {
            const res = await api('/api/to-tg-sticker', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ item, title: note.title }),
            });
            showToast(`TG 贴纸 (${res.ext}) 已生成 (${formatBytes(res.size)})！`);
            await openFolder(res.dir);
          } catch (err) {
            showToast(`转换失败: ${err.message}`);
          } finally {
            btn.disabled = false;
            btn.textContent = '✈️ TG 贴纸';
          }
        });

        grid.appendChild(el);
      });

      // 批量转微信 GIF（带实时 1/N 进度）
      const dlAllWxBtn = card.querySelector('[data-act="dl-all-wx-gif"]');
      dlAllWxBtn.addEventListener('click', async () => {
        if (batchTargets.length === 0) return;
        const origLabel = dlAllWxBtn.textContent;
        dlAllWxBtn.disabled = true;
        const subDir = `${note.title}_${(note.noteId || '').slice(-6)}_WeChat_GIFs`;
        let ok = 0;
        let fail = 0;
        let outDir = '';
        for (let i = 0; i < batchTargets.length; i++) {
          dlAllWxBtn.textContent = `💬 转微信 GIF (${i + 1}/${batchTargets.length})...`;
          try {
            const num = String(i + 1).padStart(3, '0');
            const res = await api('/api/to-wechat-gif', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                item: batchTargets[i],
                title: note.title,
                subDir,
                fileStem: `${num}_${note.title}`,
              }),
            });
            ok += 1;
            outDir = res.dir;
          } catch (_) {
            fail += 1;
          }
        }
        dlAllWxBtn.disabled = false;
        dlAllWxBtn.textContent = origLabel;
        if (ok > 0) {
          showToast(fail > 0 ? `微信 GIF 完成：成功 ${ok}，失败 ${fail}` : `✅ 已全部保存 ${ok} 个微信 GIF 表情包！`);
          if (outDir) await openFolder(outDir);
        } else {
          showToast('批量转换微信 GIF 失败，请检查网络或重试');
        }
      });

      // 批量转 Telegram 贴纸格式（带实时 1/N 进度）
      const dlAllTgBtn = card.querySelector('[data-act="dl-all-tg"]');
      dlAllTgBtn.addEventListener('click', async () => {
        if (batchTargets.length === 0) return;
        const origLabel = dlAllTgBtn.textContent;
        dlAllTgBtn.disabled = true;
        const subDir = `${note.title}_${(note.noteId || '').slice(-6)}_TG_Stickers`;
        let ok = 0;
        let fail = 0;
        let outDir = '';
        for (let i = 0; i < batchTargets.length; i++) {
          dlAllTgBtn.textContent = `✈️ 转 TG 格式 (${i + 1}/${batchTargets.length})...`;
          try {
            const num = String(i + 1).padStart(3, '0');
            const res = await api('/api/to-tg-sticker', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                item: batchTargets[i],
                title: note.title,
                subDir,
                fileStem: `${num}_${note.title}`,
              }),
            });
            ok += 1;
            outDir = res.dir;
          } catch (_) {
            fail += 1;
          }
        }
        dlAllTgBtn.disabled = false;
        dlAllTgBtn.textContent = origLabel;
        if (ok > 0) {
          showToast(fail > 0 ? `TG 贴纸完成：成功 ${ok}，失败 ${fail}` : `✅ 已全部保存 ${ok} 个 Telegram 贴纸！`);
          if (outDir) await openFolder(outDir);
        } else {
          showToast('批量转换 TG 格式失败，请检查网络或重试');
        }
      });

      const dlAllBtn = card.querySelector('[data-act="dl-all"]');
      dlAllBtn.addEventListener('click', async () => {
        dlAllBtn.disabled = true;
        dlAllBtn.textContent = '正在下载全部...';
        try {
          const res = await api('/api/download-note', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ note }),
          });
          showToast(`已保存 ${res.saved.length} 个文件！`);
          await openFolder(res.noteDir);
        } catch (err) {
          showToast(`下载失败: ${err.message}`);
        } finally {
          dlAllBtn.disabled = false;
          dlAllBtn.textContent = '📥 全部保存到本地文件夹';
        }
      });

      const dlVidBtn = card.querySelector('[data-act="dl-videos"]');
      if (dlVidBtn) {
        dlVidBtn.addEventListener('click', async () => {
          const indices = note.items
            .map((it, idx) => (it.kind === 'live_video' || it.kind === 'video' ? idx : -1))
            .filter((i) => i >= 0);
          dlVidBtn.disabled = true;
          dlVidBtn.textContent = '正在保存视频...';
          try {
            const res = await api('/api/download-note', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ note, indices }),
            });
            showToast(`已保存 ${res.saved.length} 个实况/视频！`);
            await openFolder(res.noteDir);
          } catch (err) {
            showToast(`下载失败: ${err.message}`);
          } finally {
            dlVidBtn.disabled = false;
            dlVidBtn.textContent = '🎬 仅保存全部实况/视频';
          }
        });
      }

      els.resultsSection.appendChild(card);
    }
  }

  async function doParse() {
    const text = els.urlInput.value.trim();
    if (!text) return showToast('请先粘贴小红书分享口令或链接');
    els.errorBox.classList.add('hidden');
    els.parseBtn.disabled = true;
    els.parseBtn.textContent = '解析中...';
    try {
      const res = await api('/api/parse', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
      });
      renderNotes(res.notes);
      renderHistory(res.history);
      if (res.errors && res.errors.length > 0) {
        els.errorBox.textContent = `部分链接解析失败：${res.errors.map((e) => e.error).join('；')}`;
        els.errorBox.classList.remove('hidden');
      }
      showToast(`成功解析 ${res.notes.length} 篇笔记`);
    } catch (err) {
      els.errorBox.textContent = err.message;
      els.errorBox.classList.remove('hidden');
    } finally {
      els.parseBtn.disabled = false;
      els.parseBtn.textContent = '🔍 开始解析';
    }
  }

  els.parseBtn.addEventListener('click', doParse);
  els.clearInputBtn.addEventListener('click', () => {
    els.urlInput.value = '';
    els.errorBox.classList.add('hidden');
  });
  async function openFolder(dir) {
    if (window.desktopApi && window.desktopApi.isDesktop) {
      const target = dir || els.downloadDirInput.value.trim();
      if (target) return window.desktopApi.openPath(target);
    }
    return api('/api/open-dir', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(dir ? { dir } : {}),
    });
  }

  els.pasteParseBtn.addEventListener('click', async () => {
    try {
      const clip =
        window.desktopApi && window.desktopApi.isDesktop
          ? await window.desktopApi.readClipboard()
          : await navigator.clipboard.readText();
      if (!clip) return showToast('剪贴板为空');
      els.urlInput.value = clip;
      doParse();
    } catch (_) {
      showToast('未获取到剪贴板内容，请手动 Ctrl+V 粘贴');
    }
  });
  els.urlInput.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') doParse();
  });

  els.openDirBtn.addEventListener('click', () => openFolder(''));
  els.clearHistoryBtn.addEventListener('click', async () => {
    await api('/api/history/clear', { method: 'POST' });
    renderHistory([]);
  });

  // 设置弹窗
  async function loadState() {
    const data = await api('/api/state');
    els.downloadDirInput.value = data.settings.downloadDir;
    els.imageFormatSelect.value = data.settings.imageFormat;
    els.cookieBadge.textContent = data.settings.hasCookie ? '已配置 Cookie ✓' : '未配置 Cookie';
    els.cookieBadge.className = data.settings.hasCookie ? 'badge badge-ok' : 'badge';
    els.cookieStatusText.textContent = data.settings.hasCookie
      ? `当前已保存 Cookie：${data.settings.cookiePreview}（留空保存将保留原 Cookie）`
      : '当前未配置 Cookie';
    renderHistory(data.history);
  }

  els.settingsBtn.addEventListener('click', async () => {
    els.cookieInput.value = '';
    await loadState();
    els.settingsModal.classList.remove('hidden');
  });
  const closeSettings = () => els.settingsModal.classList.add('hidden');
  els.closeSettingsBtn.addEventListener('click', closeSettings);
  els.cancelSettingsBtn.addEventListener('click', closeSettings);

  els.pickDirBtn.addEventListener('click', async () => {
    if (window.desktopApi && window.desktopApi.isDesktop) {
      const picked = await window.desktopApi.pickOutputDir(els.downloadDirInput.value.trim());
      if (picked) els.downloadDirInput.value = picked;
      return;
    }
    const res = await api('/api/pick-dir', { method: 'POST' });
    if (res.ok && res.path) els.downloadDirInput.value = res.path;
  });

  els.saveSettingsBtn.addEventListener('click', async () => {
    const patch = {
      downloadDir: els.downloadDirInput.value.trim(),
      imageFormat: els.imageFormatSelect.value,
    };
    if (els.cookieInput.value.trim()) {
      patch.cookie = els.cookieInput.value.trim();
    }
    await api('/api/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    await loadState();
    closeSettings();
    showToast('设置已保存');
  });

  async function triggerQrLogin(btn) {
    if (!window.desktopApi || !window.desktopApi.loginXhsQr) {
      showToast('扫码一键获取需要在桌面客户端（XhsDouyinDownloader.exe）中使用');
      return;
    }
    const origText = btn.textContent;
    btn.disabled = true;
    btn.textContent = '等待扫码登录...';
    showToast('已打开小红书官方登录窗口，请用小红书 App 扫码登录');
    try {
      const res = await window.desktopApi.loginXhsQr();
      if (res && res.ok && res.cookie) {
        await api('/api/settings', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ cookie: res.cookie }),
        });
        await loadState();
        els.cookieInput.value = '';
        const who = res.nickname ? `（账号：${res.nickname}）` : '';
        showToast(`✅ 小红书登录成功${who}，已保存 ${res.count || ''} 项 Cookie！`);
      } else if (res && res.cancelled) {
        showToast('已取消扫码登录');
      } else {
        showToast(`获取 Cookie 失败: ${(res && res.error) || '未知错误'}`);
      }
    } catch (err) {
      showToast(`扫码登录异常: ${err.message}`);
    } finally {
      btn.disabled = false;
      btn.textContent = origText;
    }
  }

  els.qrLoginTopBtn.addEventListener('click', () => triggerQrLogin(els.qrLoginTopBtn));
  els.qrLoginModalBtn.addEventListener('click', () => triggerQrLogin(els.qrLoginModalBtn));

  els.clearCookieBtn.addEventListener('click', async () => {
    await api('/api/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cookie: '' }),
    });
    if (window.desktopApi && window.desktopApi.logoutXhsSession) {
      await window.desktopApi.logoutXhsSession();
    }
    els.cookieInput.value = '';
    await loadState();
    showToast('Cookie 与登录会话已清除');
  });

  loadState().catch((err) => showToast(err.message));
})();
