mod media;
mod models;
mod parser_douyin;
mod parser_xhs;
mod proxy;
mod store;

use models::{
    ClientSettingsView, ClientStateResponse, DownloadNoteResponse, MediaItem, ParseErrorItem,
    ParseResponse, ParsedNote, QrLoginResponse, SavedFileInfo, SettingsPatch,
    SingleConvertResponse,
};
use reqwest::header::{HeaderMap, HeaderValue, COOKIE, REFERER, USER_AGENT};
use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::time::Duration;
use store::AppStore;
use tauri::{AppHandle, Manager, State, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;
use tokio::sync::Mutex;

pub struct AppState {
    pub store: Mutex<AppStore>,
    pub proxy_port: u16,
    pub ffmpeg_bin: PathBuf,
}

#[tauri::command]
async fn get_state(state: State<'_, AppState>) -> Result<ClientStateResponse, String> {
    let guard = state.store.lock().await;
    Ok(ClientStateResponse {
        settings: guard.to_client_view(),
        history: guard.history.clone(),
        proxy_port: state.proxy_port,
    })
}

#[tauri::command]
async fn update_settings(
    state: State<'_, AppState>,
    patch: SettingsPatch,
) -> Result<ClientSettingsView, String> {
    let mut guard = state.store.lock().await;
    guard.update_settings(patch)
}

#[tauri::command]
async fn clear_history(state: State<'_, AppState>) -> Result<(), String> {
    let mut guard = state.store.lock().await;
    guard.clear_history()
}

#[tauri::command]
async fn parse_links(state: State<'_, AppState>, text: String) -> Result<ParseResponse, String> {
    let xhs_urls = parser_xhs::extract_xhs_urls(&text);
    let dy_urls = parser_douyin::extract_douyin_urls(&text);

    let mut tasks: Vec<(String, String)> = Vec::new();
    for u in xhs_urls {
        tasks.push(("xhs".to_string(), u));
    }
    for u in dy_urls {
        tasks.push(("douyin".to_string(), u));
    }

    if tasks.is_empty() {
        return Err("未识别到有效的小红书或抖音链接".to_string());
    }

    let cookie = {
        let guard = state.store.lock().await;
        guard.settings.cookie.clone()
    };

    let mut notes = Vec::new();
    let mut errors = Vec::new();

    for (platform, url) in tasks {
        let res = if platform == "xhs" {
            parser_xhs::parse_xhs_url(&url, &cookie).await
        } else {
            parser_douyin::parse_douyin_url(&url).await
        };
        match res {
            Ok(note) => notes.push(note),
            Err(err) => errors.push(ParseErrorItem {
                url,
                platform,
                error: err,
            }),
        }
    }

    let history = {
        let mut guard = state.store.lock().await;
        for n in &notes {
            let _ = guard.push_history(n);
        }
        guard.history.clone()
    };

    if notes.is_empty() && !errors.is_empty() {
        return Err(errors[0].error.clone());
    }

    Ok(ParseResponse {
        ok: true,
        notes,
        errors,
        history,
    })
}

#[tauri::command]
async fn download_note(
    state: State<'_, AppState>,
    note: ParsedNote,
    indices: Option<Vec<usize>>,
) -> Result<DownloadNoteResponse, String> {
    let (base_dir, image_format) = {
        let guard = state.store.lock().await;
        (
            PathBuf::from(&guard.settings.download_dir),
            guard.settings.image_format.clone(),
        )
    };
    media::download_note_items(&note, indices, &base_dir, &image_format, &state.ffmpeg_bin).await
}

#[tauri::command]
async fn download_item(
    state: State<'_, AppState>,
    item: MediaItem,
    title: String,
) -> Result<SavedFileInfo, String> {
    let (base_dir, image_format) = {
        let guard = state.store.lock().await;
        (
            PathBuf::from(&guard.settings.download_dir),
            guard.settings.image_format.clone(),
        )
    };
    let stem = format!("{}_{}", title, item.label);
    media::download_item_to_dir(&item, &stem, &base_dir, &image_format, &state.ffmpeg_bin).await
}

#[tauri::command]
async fn to_wechat_gif(
    state: State<'_, AppState>,
    item: MediaItem,
    title: String,
    sub_dir: Option<String>,
    file_stem: Option<String>,
) -> Result<SingleConvertResponse, String> {
    let base_dir = {
        let guard = state.store.lock().await;
        PathBuf::from(&guard.settings.download_dir)
    };
    media::convert_item_to_wechat_gif(
        &item,
        &title,
        &base_dir,
        sub_dir.as_deref(),
        file_stem.as_deref(),
        &state.ffmpeg_bin,
    )
    .await
}

#[tauri::command]
async fn to_tg_sticker(
    state: State<'_, AppState>,
    item: MediaItem,
    title: String,
    sub_dir: Option<String>,
    file_stem: Option<String>,
) -> Result<SingleConvertResponse, String> {
    let base_dir = {
        let guard = state.store.lock().await;
        PathBuf::from(&guard.settings.download_dir)
    };
    media::convert_item_to_telegram_sticker(
        &item,
        &title,
        &base_dir,
        sub_dir.as_deref(),
        file_stem.as_deref(),
        &state.ffmpeg_bin,
    )
    .await
}

#[tauri::command]
async fn open_dir(
    app: AppHandle,
    state: State<'_, AppState>,
    dir: Option<String>,
) -> Result<(), String> {
    let target = match dir.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
        Some(d) => PathBuf::from(d),
        None => {
            let guard = state.store.lock().await;
            PathBuf::from(&guard.settings.download_dir)
        }
    };
    let _ = fs::create_dir_all(&target);
    app.opener()
        .open_path(target.to_string_lossy().to_string(), None::<&str>)
        .map_err(|e| format!("打开目录失败: {e}"))
}

#[tauri::command]
async fn pick_dir(app: AppHandle, default_path: Option<String>) -> Result<Option<String>, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let mut builder = app.dialog().file().set_title("选择下载保存目录");
    if let Some(p) = default_path.filter(|s| !s.trim().is_empty()) {
        let pb = PathBuf::from(&p);
        if pb.exists() {
            builder = builder.set_directory(pb);
        }
    }
    builder.pick_folder(move |folder| {
        let result = folder.and_then(|f| f.into_path().ok()).map(|p| p.to_string_lossy().to_string());
        let _ = tx.send(result);
    });
    rx.await.map_err(|_| "目录选择已取消".to_string())
}

#[tauri::command]
async fn read_clipboard(app: AppHandle) -> Result<String, String> {
    app.clipboard()
        .read_text()
        .map_err(|e| format!("读取剪贴板失败: {e}"))
}

fn extract_logged_in_user_from_html(html: &str) -> Option<String> {
    let state = parser_xhs::extract_initial_state_from_html(html).ok()??;
    let user = state.get("user")?;
    let logged_in = user
        .get("loggedIn")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let info = user.get("userInfo").unwrap_or(&Value::Null);
    let guest = info.get("guest").and_then(|v| v.as_bool()).unwrap_or(false);
    let user_id = info
        .get("userId")
        .or_else(|| info.get("user_id"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let nickname = info
        .get("nickname")
        .or_else(|| info.get("nickName"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    if (logged_in && !guest) || (!guest && !user_id.is_empty()) {
        return Some(nickname);
    }
    None
}

async fn verify_xhs_login(cookie_header: &str) -> Option<String> {
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(12))
        .build()
        .ok()?;

    let mut current_url = "https://www.xiaohongshu.com/explore".to_string();
    for _ in 0..4 {
        let mut headers = HeaderMap::new();
        headers.insert(USER_AGENT, HeaderValue::from_static(parser_xhs::DESKTOP_UA));
        headers.insert(
            reqwest::header::ACCEPT,
            HeaderValue::from_static("text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"),
        );
        headers.insert(
            reqwest::header::ACCEPT_LANGUAGE,
            HeaderValue::from_static("zh-CN,zh;q=0.9"),
        );
        headers.insert(REFERER, HeaderValue::from_static("https://www.xiaohongshu.com/"));
        headers.insert(COOKIE, HeaderValue::from_str(cookie_header).ok()?);

        let resp = client.get(&current_url).headers(headers).send().await.ok()?;
        if resp.status().is_redirection() {
            let loc = resp.headers().get("location")?.to_str().ok()?;
            if loc.contains("/login") || loc.contains("captcha") {
                return None;
            }
            let base = url::Url::parse(&current_url).ok()?;
            current_url = base.join(loc).ok()?.to_string();
            continue;
        }
        if !resp.status().is_success() {
            return None;
        }
        let raw_bytes = resp.bytes().await.ok()?;
        let html = String::from_utf8_lossy(&raw_bytes);
        return extract_logged_in_user_from_html(&html);
    }
    None
}

#[tauri::command]
async fn xhs_qr_login(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<QrLoginResponse, String> {
    if let Some(existing) = app.get_webview_window("xhs-login") {
        let _ = existing.close();
        tokio::time::sleep(Duration::from_millis(250)).await;
    }

    let login_url = tauri::Url::parse("https://www.xiaohongshu.com/explore")
        .map_err(|e| format!("无效登录地址: {e}"))?;

    WebviewWindowBuilder::new(&app, "xhs-login", WebviewUrl::External(login_url.clone()))
        .title("扫码登录小红书（登录后自动保存）")
        .inner_size(980.0, 740.0)
        .center()
        .incognito(true)
        .user_agent(parser_xhs::DESKTOP_UA)
        .build()
        .map_err(|e| format!("打开登录窗口失败: {e}"))?;

    let root_url = tauri::Url::parse("https://www.xiaohongshu.com/").unwrap();
    let apex_url = tauri::Url::parse("https://xiaohongshu.com/").unwrap();
    let edith_url = tauri::Url::parse("https://edith.xiaohongshu.com/").unwrap();

    let mut last_sig = String::new();

    for tick in 0..180u32 {
        tokio::time::sleep(Duration::from_millis(1200)).await;
        let Some(win) = app.get_webview_window("xhs-login") else {
            return Ok(QrLoginResponse {
                ok: false,
                cancelled: true,
                count: 0,
                nickname: String::new(),
                error: String::new(),
            });
        };

        let mut merged: HashMap<String, String> = HashMap::new();
        for u in [&login_url, &root_url, &apex_url, &edith_url] {
            if let Ok(list) = win.cookies_for_url(u.clone()) {
                for c in list {
                    merged.insert(c.name().to_string(), c.value().to_string());
                }
            }
        }

        if merged.contains_key("web_session") && merged.len() >= 2 {
            let sig = format!(
                "{}|{}|{}",
                merged.get("web_session").map(String::as_str).unwrap_or(""),
                merged.get("id_token").map(String::as_str).unwrap_or(""),
                merged.len()
            );
            if sig == last_sig && tick % 4 != 0 {
                continue;
            }
            last_sig = sig;

            let cookie_str = merged
                .iter()
                .map(|(k, v)| format!("{k}={v}"))
                .collect::<Vec<_>>()
                .join("; ");

            if let Some(nickname) = verify_xhs_login(&cookie_str).await {
                let count = merged.len();
                {
                    let mut guard = state.store.lock().await;
                    guard.update_settings(SettingsPatch {
                        download_dir: None,
                        image_format: None,
                        cookie: Some(cookie_str),
                        theme: None,
                    })?;
                }
                let _ = win.close();
                return Ok(QrLoginResponse {
                    ok: true,
                    cancelled: false,
                    count,
                    nickname,
                    error: String::new(),
                });
            }
        }
    }

    if let Some(win) = app.get_webview_window("xhs-login") {
        let _ = win.close();
    }
    Ok(QrLoginResponse {
        ok: false,
        cancelled: false,
        count: 0,
        nickname: String::new(),
        error: "等待扫码超时，请重试".to_string(),
    })
}

#[tauri::command]
async fn xhs_logout(state: State<'_, AppState>) -> Result<(), String> {
    let mut guard = state.store.lock().await;
    guard
        .update_settings(SettingsPatch {
            download_dir: None,
            image_format: None,
            cookie: Some(String::new()),
            theme: None,
        })
        .map(|_| ())
}

fn resolve_data_and_download_dirs(app: &tauri::App) -> (PathBuf, PathBuf) {
    let app_data = app
        .path()
        .app_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("xhs-douyin-downloader"));
    let default_dl = app
        .path()
        .download_dir()
        .unwrap_or_else(|_| app_data.clone())
        .join("XhsDouyinDownloader");

    #[cfg(windows)]
    {
        if let Ok(exe) = std::env::current_exe() {
            if let Some(exe_dir) = exe.parent() {
                let probe = exe_dir.join(".portable_write_test");
                if fs::write(&probe, b"ok").is_ok() {
                    let _ = fs::remove_file(&probe);
                    return (exe_dir.join("data"), exe_dir.join("downloads"));
                }
            }
        }
    }

    (app_data.join("data"), default_dl)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let (data_root, default_dl) = resolve_data_and_download_dirs(app);
            let resource_dir = app.path().resource_dir().ok();
            let ffmpeg_bin = media::resolve_ffmpeg_path(resource_dir.as_deref());
            let app_store = AppStore::load(data_root, default_dl);
            let proxy_port = tauri::async_runtime::block_on(proxy::start_proxy_server())
                .unwrap_or(0);

            app.manage(AppState {
                store: Mutex::new(app_store),
                proxy_port,
                ffmpeg_bin,
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_state,
            update_settings,
            clear_history,
            parse_links,
            download_note,
            download_item,
            to_wechat_gif,
            to_tg_sticker,
            open_dir,
            pick_dir,
            read_clipboard,
            xhs_qr_login,
            xhs_logout
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_extract_logged_in_user_from_html() {
        let guest_html = r#"<script>window.__INITIAL_STATE__={"user":{"loggedIn":false,"userInfo":{}}}</script>"#;
        assert_eq!(extract_logged_in_user_from_html(guest_html), None);

        let guest_flag_html = r#"<script>window.__INITIAL_STATE__={"user":{"loggedIn":false,"userInfo":{"guest":true,"userId":"g1"}}}</script>"#;
        assert_eq!(extract_logged_in_user_from_html(guest_flag_html), None);

        let authed_html = r#"<script>window.__INITIAL_STATE__={"user":{"loggedIn":true,"userInfo":{"guest":false,"userId":"5f1234","nickname":"测试用户"}}}</script>"#;
        assert_eq!(
            extract_logged_in_user_from_html(authed_html),
            Some("测试用户".to_string())
        );
    }
}
