(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const els = {
    navWorkbench: $('navWorkbench'),
    navHistory: $('navHistory'),
    tabWorkbench: $('tabWorkbench'),
    tabHistory: $('tabHistory'),
    historyCountPill: $('historyCountPill'),
    themeLightBtn: $('themeLightBtn'),
    themeDarkBtn: $('themeDarkBtn'),
    urlInput: $('urlInput'),
    parseBtn: $('parseBtn'),
    pasteParseBtn: $('pasteParseBtn'),
    clearInputBtn: $('clearInputBtn'),
    errorBox: $('errorBox'),
    emptyState: $('emptyState'),
    quickHistoryWrap: $('quickHistoryWrap'),
    quickHistoryChips: $('quickHistoryChips'),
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

  const tauriInvoke =
    window.__TAURI__ && window.__TAURI__.core && typeof window.__TAURI__.core.invoke === 'function'
      ? window.__TAURI__.core.invoke
      : null;

  let proxyPort = 0;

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

  function formatErr(err) {
    if (!err) return '未知错误';
    if (typeof err === 'string') return err;
    return err.message || String(err);
  }

  async function invokeCmd(cmd, args = {}) {
    if (!tauriInvoke) {
      throw new Error('需要在桌面客户端环境中运行');
    }
    try {
      return await tauriInvoke(cmd, args);
    } catch (err) {
      throw new Error(formatErr(err));
    }
  }

  function proxyUrl(u) {
    if (!u) return '';
    if (proxyPort > 0) {
      return `http://127.0.0.1:${proxyPort}/proxy?url=${encodeURIComponent(u)}`;
    }
    return u;
  }

  // ------------------------- 主题与侧边栏导航 -------------------------
  function applyTheme(theme) {
    const t = theme === 'dark' ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', t);
    els.themeLightBtn.classList.toggle('active', t === 'light');
    els.themeDarkBtn.classList.toggle('active', t === 'dark');
  }

  async function setTheme(theme) {
    applyTheme(theme);
    try {
      await invokeCmd('update_settings', { patch: { theme } });
    } catch (_) {}
  }

  els.themeLightBtn.addEventListener('click', () => setTheme('light'));
  els.themeDarkBtn.addEventListener('click', () => setTheme('dark'));

  function switchTab(tab) {
    const isWb = tab !== 'history';
    els.tabWorkbench.classList.toggle('hidden', !isWb);
    els.tabHistory.classList.toggle('hidden', isWb);
    els.navWorkbench.classList.toggle('active', isWb);
    els.navHistory.classList.toggle('active', !isWb);
  }

  els.navWorkbench.addEventListener('click', () => switchTab('workbench'));
  els.navHistory.addEventListener('click', () => switchTab('history'));

  async function openFolder(dir) {
    try {
      await invokeCmd('open_dir', { dir: dir || null });
    } catch (err) {
      showToast(formatErr(err));
    }
  }

  // ------------------------- 历史记录渲染 -------------------------
  function renderHistory(list) {
    const items = Array.isArray(list) ? list : [];
    els.historyCountPill.textContent = String(items.length);

    if (items.length > 0) {
      els.quickHistoryWrap.classList.remove('hidden');
      els.quickHistoryChips.innerHTML = '';
      for (const h of items.slice(0, 4)) {
        const chip = document.createElement('button');
        chip.className = 'quick-chip';
        chip.textContent = `${h.platform === 'douyin' ? '[抖音]' : '[小红书]'} ${h.title.slice(0, 18)}`;
        chip.addEventListener('click', () => {
          els.urlInput.value = h.sourceUrl;
          doParse();
        });
        els.quickHistoryChips.appendChild(chip);
      }
    } else {
      els.quickHistoryWrap.classList.add('hidden');
    }

    if (items.length === 0) {
      els.historyList.innerHTML = '<div class="muted">暂无解析记录</div>';
      return;
    }

    els.historyList.innerHTML = '';
    for (const h of items) {
      const row = document.createElement('div');
      row.className = 'history-row';
      const pTag = h.platform === 'douyin' ? '抖音' : '小红书';
      row.innerHTML = `
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          <span class="platform-chip ${h.platform === 'douyin' ? 'chip-dy' : 'chip-xhs'}">${pTag}</span>
          <strong>${esc(h.title)}</strong>
          <span style="font-size:12px;color:var(--text-secondary);">· ${esc(h.author)} · 图 ${h.counts.images} / 实况 ${h.counts.liveVideos} / 视频 ${h.counts.videos}</span>
        </div>
        <span style="font-size:12px;color:var(--text-muted);white-space:nowrap;">重新解析 →</span>
      `;
      row.addEventListener('click', () => {
        switchTab('workbench');
        els.urlInput.value = h.sourceUrl;
        doParse();
      });
      els.historyList.appendChild(row);
    }
  }

  // ------------------------- 笔记解析卡片渲染 -------------------------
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
    els.emptyState.classList.toggle('hidden', Array.isArray(notes) && notes.length > 0);

    for (const note of notes) {
      const card = document.createElement('div');
      card.className = 'note-card';
      const hasLiveOrVideo = note.items.some((i) => i.kind === 'live_video' || i.kind === 'video');
      const batchTargets = pickStickerBatchItems(note);
      const pTag = note.platform === 'douyin' ? '抖音' : '小红书';

      const summaryParts = [];
      if (note.counts.liveVideos > 0) summaryParts.push(`${note.counts.liveVideos} 个 Live 实况`);
      if (note.counts.videos > 0) summaryParts.push(`${note.counts.videos} 个视频`);
      if (note.counts.images > 0) summaryParts.push(`${note.counts.images} 张图片`);

      card.innerHTML = `
        <div class="note-header">
          <div>
            <div class="note-title">
              <span class="platform-chip ${note.platform === 'douyin' ? 'chip-dy' : 'chip-xhs'}">${pTag}</span>
              <span>${esc(note.title)}</span>
            </div>
            <div class="note-meta">
              <span>${esc(note.author.nickname)}</span>
              <span>·</span>
              <span>${summaryParts.join(' · ') || `${note.items.length} 项`}</span>
            </div>
          </div>
          <div class="note-actions">
            <button class="btn btn-wechat btn-sm" data-act="dl-all-wx-gif" type="button">全部转微信 GIF (${batchTargets.length})</button>
            <button class="btn btn-tg btn-sm" data-act="dl-all-tg" type="button">全部转 TG 格式 (${batchTargets.length})</button>
            ${
              hasLiveOrVideo
                ? '<button class="btn btn-glass btn-sm" data-act="dl-videos" type="button">仅存视频</button>'
                : ''
            }
            <button class="btn btn-glass btn-sm" data-act="dl-all" type="button">保存原片</button>
          </div>
        </div>
        ${note.desc ? `<div class="note-desc">${esc(note.desc)}</div>` : ''}
        <div class="media-grid"></div>
      `;

      const grid = card.querySelector('.media-grid');
      note.items.forEach((item, idx) => {
        const isVid = item.kind === 'video' || item.kind === 'live_video';
        const el = document.createElement('div');
        el.className = 'media-item';
        const num = String(idx + 1).padStart(2, '0');
        const badgeCls =
          item.kind === 'live_video' ? 'kind-live' : item.kind === 'video' ? 'kind-video' : '';
        const badgeTxt =
          item.kind === 'live_video'
            ? `LIVE · ${num}`
            : item.kind === 'video'
            ? '无水印视频'
            : item.kind === 'cover'
            ? '封面'
            : `图 · ${num}`;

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
              <button class="card-btn card-btn-save" data-save="1">保存</button>
              <button class="card-btn card-btn-wx" data-gif="1">微信 GIF</button>
              <button class="card-btn card-btn-tg" data-tg="1">TG 贴纸</button>
            </div>
          </div>
        `;

        el.querySelector('[data-save]').addEventListener('click', async (ev) => {
          const btn = ev.currentTarget;
          btn.disabled = true;
          btn.textContent = '下载中';
          try {
            const res = await invokeCmd('download_item', { item, title: note.title });
            showToast(`已保存 (${formatBytes(res.size)})`);
          } catch (err) {
            showToast(`下载失败: ${formatErr(err)}`);
          } finally {
            btn.disabled = false;
            btn.textContent = '保存';
          }
        });

        el.querySelector('[data-gif]').addEventListener('click', async (ev) => {
          const btn = ev.currentTarget;
          btn.disabled = true;
          btn.textContent = '压缩中';
          try {
            const res = await invokeCmd('to_wechat_gif', {
              item,
              title: note.title,
              subDir: null,
              fileStem: null,
            });
            showToast(`微信 GIF 已生成 (${formatBytes(res.size)})`);
            await openFolder(res.dir);
          } catch (err) {
            showToast(`转换失败: ${formatErr(err)}`);
          } finally {
            btn.disabled = false;
            btn.textContent = '微信 GIF';
          }
        });

        el.querySelector('[data-tg]').addEventListener('click', async (ev) => {
          const btn = ev.currentTarget;
          btn.disabled = true;
          btn.textContent = '转换中';
          try {
            const res = await invokeCmd('to_tg_sticker', {
              item,
              title: note.title,
              subDir: null,
              fileStem: null,
            });
            showToast(`TG 贴纸 (${res.ext}) 已生成 (${formatBytes(res.size)})`);
            await openFolder(res.dir);
          } catch (err) {
            showToast(`转换失败: ${formatErr(err)}`);
          } finally {
            btn.disabled = false;
            btn.textContent = 'TG 贴纸';
          }
        });

        grid.appendChild(el);
      });

      // 批量转微信 GIF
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
          dlAllWxBtn.textContent = `微信 GIF (${i + 1}/${batchTargets.length})`;
          try {
            const num = String(i + 1).padStart(3, '0');
            const res = await invokeCmd('to_wechat_gif', {
              item: batchTargets[i],
              title: note.title,
              subDir,
              fileStem: `${num}_${note.title}`,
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
          showToast(fail > 0 ? `完成：成功 ${ok}，失败 ${fail}` : `已保存 ${ok} 个微信 GIF`);
          if (outDir) await openFolder(outDir);
        } else {
          showToast('转换失败');
        }
      });

      // 批量转 Telegram 格式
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
          dlAllTgBtn.textContent = `TG 格式 (${i + 1}/${batchTargets.length})`;
          try {
            const num = String(i + 1).padStart(3, '0');
            const res = await invokeCmd('to_tg_sticker', {
              item: batchTargets[i],
              title: note.title,
              subDir,
              fileStem: `${num}_${note.title}`,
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
          showToast(fail > 0 ? `完成：成功 ${ok}，失败 ${fail}` : `已保存 ${ok} 个 TG 贴纸`);
          if (outDir) await openFolder(outDir);
        } else {
          showToast('转换失败');
        }
      });

      // 全部保存原片
      const dlAllBtn = card.querySelector('[data-act="dl-all"]');
      dlAllBtn.addEventListener('click', async () => {
        dlAllBtn.disabled = true;
        dlAllBtn.textContent = '下载中...';
        try {
          const res = await invokeCmd('download_note', { note, indices: null });
          showToast(`已保存 ${res.saved.length} 个文件`);
          await openFolder(res.noteDir);
        } catch (err) {
          showToast(`下载失败: ${formatErr(err)}`);
        } finally {
          dlAllBtn.disabled = false;
          dlAllBtn.textContent = '保存原片';
        }
      });

      const dlVidBtn = card.querySelector('[data-act="dl-videos"]');
      if (dlVidBtn) {
        dlVidBtn.addEventListener('click', async () => {
          const indices = note.items
            .map((it, idx) => (it.kind === 'live_video' || it.kind === 'video' ? idx : -1))
            .filter((i) => i >= 0);
          dlVidBtn.disabled = true;
          dlVidBtn.textContent = '保存中...';
          try {
            const res = await invokeCmd('download_note', { note, indices });
            showToast(`已保存 ${res.saved.length} 个视频`);
            await openFolder(res.noteDir);
          } catch (err) {
            showToast(`下载失败: ${formatErr(err)}`);
          } finally {
            dlVidBtn.disabled = false;
            dlVidBtn.textContent = '仅存视频';
          }
        });
      }

      els.resultsSection.appendChild(card);
    }
  }

  // ------------------------- 解析控制 -------------------------
  async function doParse() {
    const text = els.urlInput.value.trim();
    if (!text) return showToast('请先粘贴小红书或抖音链接');
    els.errorBox.classList.add('hidden');
    els.parseBtn.disabled = true;
    els.parseBtn.textContent = '解析中...';
    try {
      const res = await invokeCmd('parse_links', { text });
      renderNotes(res.notes);
      renderHistory(res.history);
      if (res.errors && res.errors.length > 0) {
        els.errorBox.textContent = `部分链接解析失败：${res.errors.map((e) => e.error).join('；')}`;
        els.errorBox.classList.remove('hidden');
      }
      showToast(`已解析 ${res.notes.length} 篇作品`);
    } catch (err) {
      els.errorBox.textContent = formatErr(err);
      els.errorBox.classList.remove('hidden');
    } finally {
      els.parseBtn.disabled = false;
      els.parseBtn.textContent = '解析';
    }
  }

  async function pasteAndParse() {
    try {
      let clip = '';
      if (tauriInvoke) {
        clip = await invokeCmd('read_clipboard');
      } else {
        clip = await navigator.clipboard.readText();
      }
      if (!clip || !clip.trim()) return showToast('剪贴板为空');
      els.urlInput.value = clip;
      doParse();
    } catch (_) {
      showToast('读取剪贴板失败');
    }
  }

  els.parseBtn.addEventListener('click', doParse);
  els.pasteParseBtn.addEventListener('click', pasteAndParse);
  els.clearInputBtn.addEventListener('click', () => {
    els.urlInput.value = '';
    els.errorBox.classList.add('hidden');
  });
  els.urlInput.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') doParse();
  });

  els.openDirBtn.addEventListener('click', () => openFolder(''));
  els.clearHistoryBtn.addEventListener('click', async () => {
    try {
      await invokeCmd('clear_history');
      renderHistory([]);
      showToast('历史记录已清空');
    } catch (err) {
      showToast(`清空失败: ${formatErr(err)}`);
    }
  });

  // ------------------------- 设置 & 扫码登录 -------------------------
  async function loadState() {
    const data = await invokeCmd('get_state');
    if (data.proxyPort) {
      proxyPort = data.proxyPort;
    }
    applyTheme(data.settings.theme || 'light');
    els.downloadDirInput.value = data.settings.downloadDir;
    els.imageFormatSelect.value = data.settings.imageFormat;
    els.cookieBadge.textContent = data.settings.hasCookie ? '已登录' : '未登录';
    els.cookieBadge.className = data.settings.hasCookie ? 'status-dot status-on' : 'status-dot status-off';
    els.qrLoginTopBtn.textContent = data.settings.hasCookie ? '重新登录' : '扫码登录';
    els.cookieStatusText.textContent = data.settings.hasCookie
      ? `已保存：${data.settings.cookiePreview}`
      : '未登录';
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
  const settingsBackdrop = els.settingsModal.querySelector('.modal-backdrop');
  if (settingsBackdrop) settingsBackdrop.addEventListener('click', closeSettings);

  els.pickDirBtn.addEventListener('click', async () => {
    try {
      const picked = await invokeCmd('pick_dir', {
        defaultPath: els.downloadDirInput.value.trim() || null,
      });
      if (picked) els.downloadDirInput.value = picked;
    } catch (_) {}
  });

  els.saveSettingsBtn.addEventListener('click', async () => {
    const patch = {
      downloadDir: els.downloadDirInput.value.trim(),
      imageFormat: els.imageFormatSelect.value,
      cookie: null,
      theme: null,
    };
    if (els.cookieInput.value.trim()) {
      patch.cookie = els.cookieInput.value.trim();
    }
    try {
      await invokeCmd('update_settings', { patch });
      await loadState();
      closeSettings();
      showToast('偏好设置已保存');
    } catch (err) {
      showToast(`保存失败: ${formatErr(err)}`);
    }
  });

  async function triggerQrLogin(btn) {
    const origText = btn.textContent;
    let succeeded = false;
    btn.disabled = true;
    btn.textContent = '等待扫码...';
    showToast('已打开小红书登录窗口，请扫码登录');
    try {
      const res = await invokeCmd('xhs_qr_login');
      if (res && res.ok) {
        succeeded = true;
        await loadState();
        els.cookieInput.value = '';
        const who = res.nickname ? `（${res.nickname}）` : '';
        showToast(`登录成功${who}`);
      } else if (res && res.cancelled) {
        showToast('已取消扫码登录');
      } else {
        showToast(`登录失败: ${(res && res.error) || '未知错误'}`);
      }
    } catch (err) {
      showToast(`扫码登录异常: ${formatErr(err)}`);
    } finally {
      btn.disabled = false;
      if (!succeeded || btn !== els.qrLoginTopBtn) {
        btn.textContent = origText;
      }
    }
  }

  els.qrLoginTopBtn.addEventListener('click', () => triggerQrLogin(els.qrLoginTopBtn));
  els.qrLoginModalBtn.addEventListener('click', () => triggerQrLogin(els.qrLoginModalBtn));

  els.clearCookieBtn.addEventListener('click', async () => {
    try {
      await invokeCmd('xhs_logout');
      els.cookieInput.value = '';
      await loadState();
      showToast('登录会话已清除');
    } catch (err) {
      showToast(`清除失败: ${formatErr(err)}`);
    }
  });

  loadState().catch((err) => showToast(formatErr(err)));
})();
