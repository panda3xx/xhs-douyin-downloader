use crate::models::{AppSettings, ClientSettingsView, HistoryEntry, ParsedNote, SettingsPatch};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoreFile {
    settings: AppSettings,
    #[serde(default)]
    history: Vec<HistoryEntry>,
}

pub struct AppStore {
    file_path: PathBuf,
    default_download_dir: PathBuf,
    pub settings: AppSettings,
    pub history: Vec<HistoryEntry>,
}

impl AppStore {
    pub fn load(data_root: PathBuf, default_download_dir: PathBuf) -> Self {
        let file_path = data_root.join("store.json");
        let default_settings = AppSettings {
            download_dir: default_download_dir.to_string_lossy().to_string(),
            image_format: "jpg".to_string(),
            cookie: String::new(),
            theme: "light".to_string(),
        };

        let mut store = Self {
            file_path,
            default_download_dir,
            settings: default_settings,
            history: Vec::new(),
        };

        if let Ok(raw) = fs::read_to_string(&store.file_path) {
            if let Ok(parsed) = serde_json::from_str::<StoreFile>(&raw) {
                store.settings = parsed.settings;
                store.history = parsed.history;
            }
        }

        if store.settings.download_dir.trim().is_empty() {
            store.settings.download_dir = store.default_download_dir.to_string_lossy().to_string();
        }
        if !matches!(
            store.settings.image_format.as_str(),
            "jpg" | "png" | "original"
        ) {
            store.settings.image_format = "jpg".to_string();
        }
        if !matches!(store.settings.theme.as_str(), "light" | "dark") {
            store.settings.theme = "light".to_string();
        }

        let _ = store.save();
        store
    }

    pub fn save(&self) -> Result<(), String> {
        if let Some(parent) = self.file_path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("创建数据目录失败: {e}"))?;
        }
        let payload = StoreFile {
            settings: self.settings.clone(),
            history: self.history.clone(),
        };
        let text = serde_json::to_string_pretty(&payload)
            .map_err(|e| format!("序列化配置失败: {e}"))?;
        fs::write(&self.file_path, text).map_err(|e| format!("写入配置失败: {e}"))?;
        Ok(())
    }

    pub fn to_client_view(&self) -> ClientSettingsView {
        let cookie = self.settings.cookie.trim();
        let has_cookie = !cookie.is_empty();
        let cookie_preview = if !has_cookie {
            String::new()
        } else if cookie.chars().count() > 28 {
            let head: String = cookie.chars().take(16).collect();
            let tail: String = cookie
                .chars()
                .rev()
                .take(8)
                .collect::<String>()
                .chars()
                .rev()
                .collect();
            format!("{head}...{tail}")
        } else {
            "已配置".to_string()
        };

        ClientSettingsView {
            download_dir: self.settings.download_dir.clone(),
            image_format: self.settings.image_format.clone(),
            theme: self.settings.theme.clone(),
            has_cookie,
            cookie_preview,
        }
    }

    pub fn update_settings(&mut self, patch: SettingsPatch) -> Result<ClientSettingsView, String> {
        if let Some(dir) = patch.download_dir {
            let trimmed = dir.trim();
            if !trimmed.is_empty() {
                self.settings.download_dir = trimmed.to_string();
            } else {
                self.settings.download_dir =
                    self.default_download_dir.to_string_lossy().to_string();
            }
        }
        if let Some(fmt) = patch.image_format {
            if matches!(fmt.as_str(), "jpg" | "png" | "original") {
                self.settings.image_format = fmt;
            }
        }
        if let Some(cookie) = patch.cookie {
            self.settings.cookie = cookie.trim().to_string();
        }
        if let Some(theme) = patch.theme {
            if matches!(theme.as_str(), "light" | "dark") {
                self.settings.theme = theme;
            }
        }
        self.save()?;
        Ok(self.to_client_view())
    }

    pub fn push_history(&mut self, note: &ParsedNote) -> Result<Vec<HistoryEntry>, String> {
        let entry = HistoryEntry {
            platform: note.platform.clone(),
            note_id: note.note_id.clone(),
            title: note.title.clone(),
            author: note.author.nickname.clone(),
            note_type: note.note_type.clone(),
            counts: note.counts.clone(),
            source_url: note.source_url.clone(),
            parsed_at: Utc::now().to_rfc3339(),
        };

        self.history.retain(|h| {
            if !entry.note_id.is_empty() && !h.note_id.is_empty() {
                !(h.platform == entry.platform && h.note_id == entry.note_id)
            } else {
                h.source_url != entry.source_url
            }
        });
        self.history.insert(0, entry);
        self.history.truncate(50);
        self.save()?;
        Ok(self.history.clone())
    }

    pub fn clear_history(&mut self) -> Result<(), String> {
        self.history.clear();
        self.save()
    }
}
