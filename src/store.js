'use strict';

const fs = require('node:fs');
const path = require('node:path');

class AppStore {
  constructor(projectRoot) {
    this.projectRoot = projectRoot;
    this.dataDir = path.join(projectRoot, 'data');
    this.file = path.join(this.dataDir, 'store.json');
    fs.mkdirSync(this.dataDir, { recursive: true });

    this.settings = {
      downloadDir: path.join(projectRoot, 'downloads'),
      imageFormat: 'jpg', // 'jpg' | 'png' | 'original'
      cookie: '',
      theme: 'light', // 'light' | 'dark'
    };
    this.history = [];
    this.load();
  }

  load() {
    if (!fs.existsSync(this.file)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (raw.settings) this.settings = { ...this.settings, ...raw.settings };
      if (Array.isArray(raw.history)) this.history = raw.history.slice(0, 50);
    } catch (_) {}
  }

  save() {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ settings: this.settings, history: this.history }, null, 2), 'utf8');
      fs.renameSync(tmp, this.file);
    } catch (_) {}
  }

  updateSettings(patch) {
    if (!patch || typeof patch !== 'object') return this.settings;
    this.settings = { ...this.settings, ...patch };
    this.save();
    return this.settings;
  }

  pushHistory(note) {
    const entry = {
      platform: note.platform || 'xhs',
      noteId: note.noteId,
      title: note.title,
      author: note.author.nickname,
      noteType: note.noteType,
      counts: note.counts,
      sourceUrl: note.sourceUrl,
      parsedAt: new Date().toISOString(),
    };
    this.history = [
      entry,
      ...this.history.filter((h) => !(h.noteId === note.noteId && (h.platform || 'xhs') === entry.platform)),
    ].slice(0, 40);
    this.save();
    return this.history;
  }

  clearHistory() {
    this.history = [];
    this.save();
  }
}

module.exports = { AppStore };
