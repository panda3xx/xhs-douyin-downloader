use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthorInfo {
    pub nickname: String,
    pub user_id: String,
    pub avatar: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaItem {
    pub index: usize,
    pub kind: String, // "image" | "live_video" | "video" | "cover"
    pub label: String,
    pub url: String,
    #[serde(default)]
    pub backup_urls: Vec<String>,
    #[serde(default)]
    pub audio_url: String,
    #[serde(default)]
    pub audio_backup_urls: Vec<String>,
    #[serde(default)]
    pub cover_url: String,
    pub ext: String,
    #[serde(default)]
    pub width: u32,
    #[serde(default)]
    pub height: u32,
    #[serde(default)]
    pub duration: u32,
    #[serde(default)]
    pub is_live_photo: bool,
    #[serde(default)]
    pub platform: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaCounts {
    pub total: usize,
    pub images: usize,
    pub live_videos: usize,
    pub videos: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedNote {
    pub platform: String, // "xhs" | "douyin"
    pub note_id: String,
    pub title: String,
    pub desc: String,
    pub author: AuthorInfo,
    #[serde(default)]
    pub tags: Vec<String>,
    pub note_type: String, // "video" | "live" | "image"
    pub source_url: String,
    pub counts: MediaCounts,
    pub items: Vec<MediaItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    pub download_dir: String,
    pub image_format: String, // "jpg" | "png" | "original"
    pub cookie: String,
    pub theme: String, // "light" | "dark"
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientSettingsView {
    pub download_dir: String,
    pub image_format: String,
    pub theme: String,
    pub has_cookie: bool,
    pub cookie_preview: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsPatch {
    pub download_dir: Option<String>,
    pub image_format: Option<String>,
    pub cookie: Option<String>,
    pub theme: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    pub platform: String,
    pub note_id: String,
    pub title: String,
    pub author: String,
    pub note_type: String,
    pub counts: MediaCounts,
    pub source_url: String,
    pub parsed_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientStateResponse {
    pub settings: ClientSettingsView,
    pub history: Vec<HistoryEntry>,
    pub proxy_port: u16,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParseErrorItem {
    pub url: String,
    pub platform: String,
    pub error: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParseResponse {
    pub ok: bool,
    pub notes: Vec<ParsedNote>,
    pub errors: Vec<ParseErrorItem>,
    pub history: Vec<HistoryEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedFileInfo {
    pub label: String,
    pub kind: String,
    pub path: String,
    pub size: u64,
    pub ext: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadNoteResponse {
    pub ok: bool,
    pub note_dir: String,
    pub saved: Vec<SavedFileInfo>,
    pub errors: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SingleConvertResponse {
    pub ok: bool,
    pub path: String,
    pub size: u64,
    pub ext: String,
    pub dir: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QrLoginResponse {
    pub ok: bool,
    pub cancelled: bool,
    pub count: usize,
    pub nickname: String,
    pub error: String,
}
