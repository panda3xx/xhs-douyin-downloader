use crate::models::{AuthorInfo, MediaCounts, MediaItem, ParsedNote};
use regex::Regex;
use reqwest::header::{HeaderMap, HeaderValue, ACCEPT, ACCEPT_LANGUAGE, COOKIE, REFERER, USER_AGENT};
use reqwest::redirect::Policy;
use serde_json::Value;
use std::collections::HashSet;
use std::time::Duration;
use url::Url;

pub const DESKTOP_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

pub fn extract_xhs_urls(text: &str) -> Vec<String> {
    let re = Regex::new(
        r#"https?://(?:[a-zA-Z0-9-]+\.)?(?:xhslink\.com|xiaohongshu\.com)/[^\s"'<>，。！？、；：（）【】《》]+"#,
    )
    .expect("valid xhs regex");
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for m in re.find_iter(text) {
        let cleaned = m
            .as_str()
            .trim_end_matches(|c: char| matches!(c, '.' | ',' | ';' | '!' | '?' | ')' | ']' | '}'))
            .to_string();
        if !cleaned.is_empty() && seen.insert(cleaned.clone()) {
            out.push(cleaned);
        }
    }
    out
}

fn normalize_url_protocol(url: &str) -> String {
    let s = url.trim();
    if let Some(rest) = s.strip_prefix("//") {
        format!("https://{rest}")
    } else if let Some(rest) = s.strip_prefix("http://") {
        format!("https://{rest}")
    } else {
        s.to_string()
    }
}

fn build_watermark_free_image_url(img: &Value) -> String {
    let mut raw = String::new();
    if let Some(info_list) = img.get("infoList").and_then(|v| v.as_array()) {
        for scene in ["WB_DFT", "WB_PRV"] {
            if let Some(found) = info_list.iter().find(|x| {
                x.get("imageScene").and_then(|s| s.as_str()) == Some(scene)
                    && x.get("url").and_then(|u| u.as_str()).map(|s| !s.is_empty()).unwrap_or(false)
            }) {
                raw = found["url"].as_str().unwrap_or("").to_string();
                break;
            }
        }
    }
    if raw.is_empty() {
        for key in ["urlDefault", "url", "urlPre"] {
            if let Some(s) = img.get(key).and_then(|v| v.as_str()) {
                if !s.is_empty() {
                    raw = s.to_string();
                    break;
                }
            }
        }
    }
    if !raw.is_empty() {
        return normalize_url_protocol(&raw);
    }
    let file_id = img
        .get("fileId")
        .or_else(|| img.get("traceId"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if !file_id.is_empty() {
        return format!("https://ci.xiaohongshu.com/{file_id}?imageView2/2/w/format/png");
    }
    String::new()
}

struct StreamPick {
    url: String,
    backups: Vec<String>,
    audio_url: String,
    audio_backups: Vec<String>,
    width: u32,
    height: u32,
}

fn json_u64(v: &Value, keys: &[&str]) -> u64 {
    for k in keys {
        if let Some(n) = v.get(*k).and_then(|x| x.as_u64()) {
            return n;
        }
    }
    0
}

fn json_str<'a>(v: &'a Value, keys: &[&str]) -> &'a str {
    for k in keys {
        if let Some(s) = v.get(*k).and_then(|x| x.as_str()) {
            if !s.is_empty() {
                return s;
            }
        }
    }
    ""
}

fn json_str_vec(v: &Value, keys: &[&str]) -> Vec<String> {
    for k in keys {
        if let Some(arr) = v.get(*k).and_then(|x| x.as_array()) {
            let list: Vec<String> = arr
                .iter()
                .filter_map(|u| u.as_str())
                .map(normalize_url_protocol)
                .filter(|s| !s.is_empty())
                .collect();
            if !list.is_empty() {
                return list;
            }
        }
    }
    Vec::new()
}

fn is_watermarked_stream(s: &Value, master_url: &str) -> bool {
    let stream_type = json_u64(s, &["streamType", "stream_type"]);
    let stream_desc = json_str(s, &["streamDesc", "stream_desc"]).to_ascii_lowercase();
    if stream_type == 259 || stream_desc == "web_259" || stream_desc.contains("watermark") {
        return true;
    }
    if master_url.contains("/stream/79/") && master_url.contains("_259.") {
        return true;
    }
    false
}

fn pick_best_audio_stream(media_v2: Option<&Value>, prefer_audio_id: Option<u64>) -> (String, Vec<String>) {
    let Some(audio_obj) = media_v2
        .and_then(|m| m.get("audio_stream").or_else(|| m.get("audioStream")))
        .and_then(|v| v.as_object())
    else {
        return (String::new(), Vec::new());
    };

    let mut tracks: Vec<&Value> = Vec::new();
    for arr in audio_obj.values() {
        if let Some(list) = arr.as_array() {
            for item in list {
                let master = json_str(item, &["master_url", "masterUrl"]);
                let backups = json_str_vec(item, &["backup_urls", "backupUrls"]);
                if !master.is_empty() || !backups.is_empty() {
                    tracks.push(item);
                }
            }
        }
    }
    if tracks.is_empty() {
        return (String::new(), Vec::new());
    }

    tracks.sort_by(|a, b| {
        let a_pref = prefer_audio_id
            .map(|id| json_u64(a, &["stream_type", "streamType"]) == id)
            .unwrap_or(false);
        let b_pref = prefer_audio_id
            .map(|id| json_u64(b, &["stream_type", "streamType"]) == id)
            .unwrap_or(false);
        b_pref.cmp(&a_pref).then_with(|| {
            json_u64(b, &["audio_bitrate", "audioBitrate", "avg_bitrate", "avgBitrate"])
                .cmp(&json_u64(a, &["audio_bitrate", "audioBitrate", "avg_bitrate", "avgBitrate"]))
        })
    });

    let best = tracks[0];
    let backups = json_str_vec(best, &["backup_urls", "backupUrls"]);
    let master = {
        let m = normalize_url_protocol(json_str(best, &["master_url", "masterUrl"]));
        if !m.is_empty() {
            m
        } else {
            backups.first().cloned().unwrap_or_default()
        }
    };
    (master, backups)
}

fn pick_best_stream_url(stream: Option<&Value>) -> StreamPick {
    pick_best_video_stream(stream, None)
}

fn pick_best_video_stream(stream: Option<&Value>, media_v2: Option<&Value>) -> StreamPick {
    let empty = StreamPick {
        url: String::new(),
        backups: Vec::new(),
        audio_url: String::new(),
        audio_backups: Vec::new(),
        width: 0,
        height: 0,
    };

    let v2_stream = media_v2
        .and_then(|m| m.get("stream"))
        .filter(|v| v.as_object().map(|o| !o.is_empty()).unwrap_or(false));
    let Some(obj) = v2_stream.or(stream).and_then(|v| v.as_object()) else {
        return empty;
    };

    struct Candidate {
        url: String,
        backups: Vec<String>,
        audio_url: String,
        audio_backups: Vec<String>,
        width: u32,
        height: u32,
        video_bitrate: u64,
        weight: u64,
        is_watermarked: bool,
        has_audio: bool,
        is_dash: bool,
    }

    let mut all: Vec<Candidate> = Vec::new();
    for arr in obj.values() {
        let Some(list) = arr.as_array() else {
            continue;
        };
        for s in list {
            let backups = json_str_vec(s, &["backupUrls", "backup_urls"]);
            let master = {
                let m = normalize_url_protocol(json_str(s, &["masterUrl", "master_url"]));
                if !m.is_empty() {
                    m
                } else {
                    backups.first().cloned().unwrap_or_default()
                }
            };
            if master.is_empty() {
                continue;
            }

            let width = json_u64(s, &["width"]) as u32;
            let height = json_u64(s, &["height"]) as u32;
            let video_bitrate = json_u64(s, &["videoBitrate", "video_bitrate", "avgBitrate", "avg_bitrate"]);
            let audio_bitrate = json_u64(s, &["audioBitrate", "audio_bitrate"]);
            let audio_channels = json_u64(s, &["audioChannels", "audio_channels"]);
            let weight = json_u64(s, &["weight"]);
            let fmt = json_str(s, &["format"]).to_ascii_lowercase();
            let is_dash = (audio_bitrate == 0 && audio_channels == 0)
                && (fmt == "fmp4" || master.contains(".m4s"));

            let (audio_url, audio_backups) = if is_dash {
                let prefer_id = s
                    .get("opaque1")
                    .and_then(|o| o.get("prefer_audio"))
                    .and_then(|v| v.as_str())
                    .and_then(|x| x.parse::<u64>().ok());
                pick_best_audio_stream(media_v2, prefer_id)
            } else {
                (String::new(), Vec::new())
            };

            let has_audio = !is_dash || !audio_url.is_empty();
            let is_watermarked = is_watermarked_stream(s, &master);

            all.push(Candidate {
                url: master,
                backups,
                audio_url,
                audio_backups,
                width,
                height,
                video_bitrate,
                weight,
                is_watermarked,
                has_audio,
                is_dash,
            });
        }
    }

    if all.is_empty() {
        return empty;
    }

    all.sort_by(|a, b| {
        a.is_watermarked
            .cmp(&b.is_watermarked)
            .then_with(|| b.has_audio.cmp(&a.has_audio))
            .then_with(|| {
                let area_a = (a.width as u64) * (a.height as u64);
                let area_b = (b.width as u64) * (b.height as u64);
                area_b.cmp(&area_a)
            })
            .then_with(|| b.video_bitrate.cmp(&a.video_bitrate))
            .then_with(|| a.is_dash.cmp(&b.is_dash))
            .then_with(|| b.weight.cmp(&a.weight))
    });

    let best = all.remove(0);
    StreamPick {
        url: best.url,
        backups: best.backups,
        audio_url: best.audio_url,
        audio_backups: best.audio_backups,
        width: best.width,
        height: best.height,
    }
}

/// 将小红书 SSR 的 JS 字面量（含 `undefined`、`new Map(...)`、`new Set(...)`）安全清洗为标准 JSON
fn sanitize_js_state_to_json(raw: &str) -> String {
    let mut text = raw.to_string();

    // 替换常见的空集合与非标准值
    text = text.replace("new Map([])", "{}");
    text = text.replace("new Map()", "{}");
    text = text.replace("new Set([])", "[]");
    text = text.replace("new Set()", "[]");

    // 替换带内容的 `new Map([...])` / `new Set([...])` 为合法占位 JSON（noteDetailMap 本身是普通对象）
    text = strip_js_constructor(&text, "new Map(", "{}");
    text = strip_js_constructor(&text, "new Set(", "[]");

    let re_colon = Regex::new(r":\s*undefined\b").unwrap();
    let re_comma = Regex::new(r",\s*undefined\b").unwrap();
    let re_arr = Regex::new(r"\[\s*undefined\b").unwrap();
    text = re_colon.replace_all(&text, ":null").into_owned();
    text = re_comma.replace_all(&text, ",null").into_owned();
    text = re_arr.replace_all(&text, "[null").into_owned();
    text
}

fn strip_js_constructor(input: &str, prefix: &str, replacement: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    let mut in_str = false;
    let mut escape = false;

    while i < input.len() {
        let ch = input[i..].chars().next().unwrap();
        if in_str {
            out.push(ch);
            if escape {
                escape = false;
            } else if ch == '\\' {
                escape = true;
            } else if ch == '"' {
                in_str = false;
            }
            i += ch.len_utf8();
            continue;
        }
        if ch == '"' {
            in_str = true;
            out.push(ch);
            i += 1;
            continue;
        }
        if input[i..].starts_with(prefix) {
            let mut j = i + prefix.len();
            let mut depth = 1usize;
            let mut s_in = false;
            let mut s_esc = false;
            while j < input.len() && depth > 0 {
                let c = input[j..].chars().next().unwrap();
                if s_in {
                    if s_esc {
                        s_esc = false;
                    } else if c == '\\' {
                        s_esc = true;
                    } else if c == '"' {
                        s_in = false;
                    }
                } else if c == '"' {
                    s_in = true;
                } else if c == '(' {
                    depth += 1;
                } else if c == ')' {
                    depth -= 1;
                }
                j += c.len_utf8();
            }
            out.push_str(replacement);
            i = j;
            continue;
        }
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

pub fn extract_initial_state_from_html(html: &str) -> Result<Option<Value>, String> {
    let marker = "window.__INITIAL_STATE__=";
    let Some(start_idx) = html.find(marker) else {
        return Ok(None);
    };
    let rest = &html[start_idx + marker.len()..];
    let slice = match rest.find("</script>") {
        Some(end) => &rest[..end],
        None => rest,
    };
    let trimmed = slice.trim().trim_end_matches(';').trim();
    let cleaned = sanitize_js_state_to_json(trimmed);
    let val: Value = serde_json::from_str(&cleaned)
        .map_err(|e| format!("解析页面 __INITIAL_STATE__ 失败: {e}"))?;
    Ok(Some(val))
}

pub fn locate_note_object<'a>(state: &'a Value, hinted_id: &str) -> Option<&'a Value> {
    if let Some(detail_map) = state
        .get("note")
        .and_then(|n| n.get("noteDetailMap"))
        .and_then(|m| m.as_object())
    {
        if !hinted_id.is_empty() {
            if let Some(note) = detail_map.get(hinted_id).and_then(|e| e.get("note")) {
                if note.as_object().map(|o| !o.is_empty()).unwrap_or(false) {
                    return Some(note);
                }
            }
        }
        for entry in detail_map.values() {
            if let Some(note) = entry.get("note") {
                if note.get("noteId").is_some()
                    || note.get("title").is_some()
                    || note.get("imageList").is_some()
                    || note.get("video").is_some()
                {
                    return Some(note);
                }
            }
        }
    }

    if let Some(mobile) = state
        .get("noteData")
        .and_then(|d| d.get("data"))
        .and_then(|d| d.get("noteData"))
    {
        if mobile.as_object().map(|o| !o.is_empty()).unwrap_or(false) {
            return Some(mobile);
        }
    }

    None
}

pub fn normalize_note_data(note: &Value, source_url: &str) -> ParsedNote {
    let note_id = note
        .get("noteId")
        .or_else(|| note.get("id"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let title_raw = note.get("title").and_then(|v| v.as_str()).unwrap_or("").trim();
    let desc = note.get("desc").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let title = if !title_raw.is_empty() {
        title_raw.to_string()
    } else if !desc.is_empty() {
        desc.chars().take(32).collect()
    } else {
        format!("小红书笔记_{note_id}")
    };

    let user = note.get("user").unwrap_or(&Value::Null);
    let author = AuthorInfo {
        nickname: user
            .get("nickname")
            .or_else(|| user.get("nickName"))
            .and_then(|v| v.as_str())
            .unwrap_or("小红书用户")
            .to_string(),
        user_id: user
            .get("userId")
            .or_else(|| user.get("id"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        avatar: normalize_url_protocol(user.get("avatar").and_then(|v| v.as_str()).unwrap_or("")),
    };

    let tags: Vec<String> = note
        .get("tagList")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|t| t.get("name").and_then(|n| n.as_str()))
                .map(|s| s.to_string())
                .collect()
        })
        .unwrap_or_default();

    let is_video_note = note.get("type").and_then(|v| v.as_str()) == Some("video")
        || note
            .get("video")
            .map(|v| v.get("consumer").is_some() || v.get("media").is_some())
            .unwrap_or(false);

    let mut items: Vec<MediaItem> = Vec::new();

    if is_video_note {
        let video = note.get("video").unwrap_or(&Value::Null);
        let origin_key = video
            .get("consumer")
            .and_then(|c| c.get("originVideoKey"))
            .and_then(|k| k.as_str())
            .unwrap_or("");
        let media_v2_val: Option<Value> = video
            .get("mediaV2")
            .and_then(|v| v.as_str())
            .and_then(|s| serde_json::from_str::<Value>(s).ok());
        let stream_pick = pick_best_video_stream(
            video.get("media").and_then(|m| m.get("stream")),
            media_v2_val.as_ref(),
        );
        let origin_url = if !origin_key.is_empty() {
            format!("https://sns-video-bd.xhscdn.com/{origin_key}")
        } else {
            String::new()
        };
        let use_origin = !origin_url.is_empty();
        let primary_url = if use_origin {
            origin_url.clone()
        } else {
            stream_pick.url.clone()
        };
        let (audio_url, audio_backup_urls) = if use_origin {
            (String::new(), Vec::new())
        } else {
            (stream_pick.audio_url.clone(), stream_pick.audio_backups.clone())
        };
        let mut backup_urls = Vec::new();
        if use_origin && !stream_pick.url.is_empty() && stream_pick.url != origin_url {
            backup_urls.push(stream_pick.url.clone());
        }
        for b in stream_pick.backups {
            if b != primary_url && !backup_urls.contains(&b) {
                backup_urls.push(b);
            }
        }
        let cover_img = note
            .get("imageList")
            .and_then(|v| v.as_array())
            .and_then(|a| a.first())
            .map(build_watermark_free_image_url)
            .unwrap_or_default();

        if !primary_url.is_empty() {
            items.push(MediaItem {
                index: 1,
                kind: "video".to_string(),
                label: "无水印视频".to_string(),
                url: primary_url,
                backup_urls,
                audio_url,
                audio_backup_urls,
                cover_url: cover_img.clone(),
                ext: ".mp4".to_string(),
                width: if stream_pick.width > 0 {
                    stream_pick.width
                } else {
                    video.get("capa").and_then(|c| c.get("width")).and_then(|v| v.as_u64()).unwrap_or(0) as u32
                },
                height: if stream_pick.height > 0 {
                    stream_pick.height
                } else {
                    video.get("capa").and_then(|c| c.get("height")).and_then(|v| v.as_u64()).unwrap_or(0) as u32
                },
                duration: video
                    .get("capa")
                    .and_then(|c| c.get("duration"))
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0) as u32,
                is_live_photo: false,
                platform: "xhs".to_string(),
            });
        }
        if !cover_img.is_empty() {
            items.push(MediaItem {
                index: 2,
                kind: "cover".to_string(),
                label: "封面".to_string(),
                url: cover_img.clone(),
                backup_urls: Vec::new(),
                audio_url: String::new(),
                audio_backup_urls: Vec::new(),
                cover_url: cover_img,
                ext: ".jpg".to_string(),
                width: 0,
                height: 0,
                duration: 0,
                is_live_photo: false,
                platform: "xhs".to_string(),
            });
        }
    } else if let Some(img_list) = note.get("imageList").and_then(|v| v.as_array()) {
        for (idx, img) in img_list.iter().enumerate() {
            let img_url = build_watermark_free_image_url(img);
            let is_live = img.get("livePhoto").and_then(|v| v.as_bool()).unwrap_or(false);
            let live_pick = if is_live {
                pick_best_stream_url(img.get("stream"))
            } else {
                StreamPick {
                    url: String::new(),
                    backups: Vec::new(),
                    audio_url: String::new(),
                    audio_backups: Vec::new(),
                    width: 0,
                    height: 0,
                }
            };

            if is_live && !live_pick.url.is_empty() {
                items.push(MediaItem {
                    index: idx + 1,
                    kind: "live_video".to_string(),
                    label: format!("图 {}（Live 实况）", idx + 1),
                    url: live_pick.url,
                    backup_urls: live_pick.backups,
                    audio_url: String::new(),
                    audio_backup_urls: Vec::new(),
                    cover_url: img_url,
                    ext: ".mp4".to_string(),
                    width: if live_pick.width > 0 {
                        live_pick.width
                    } else {
                        img.get("width").and_then(|v| v.as_u64()).unwrap_or(0) as u32
                    },
                    height: if live_pick.height > 0 {
                        live_pick.height
                    } else {
                        img.get("height").and_then(|v| v.as_u64()).unwrap_or(0) as u32
                    },
                    duration: 0,
                    is_live_photo: true,
                    platform: "xhs".to_string(),
                });
            } else if !img_url.is_empty() {
                items.push(MediaItem {
                    index: idx + 1,
                    kind: "image".to_string(),
                    label: format!("图 {}", idx + 1),
                    url: img_url.clone(),
                    backup_urls: Vec::new(),
                    audio_url: String::new(),
                    audio_backup_urls: Vec::new(),
                    cover_url: img_url,
                    ext: ".jpg".to_string(),
                    width: img.get("width").and_then(|v| v.as_u64()).unwrap_or(0) as u32,
                    height: img.get("height").and_then(|v| v.as_u64()).unwrap_or(0) as u32,
                    duration: 0,
                    is_live_photo: false,
                    platform: "xhs".to_string(),
                });
            }
        }
    }

    let live_videos = items.iter().filter(|i| i.kind == "live_video").count();
    let images = items.iter().filter(|i| i.kind == "image").count();
    let videos = items.iter().filter(|i| i.kind == "video").count();
    let note_type = if videos > 0 {
        "video"
    } else if live_videos > 0 {
        "live"
    } else {
        "image"
    };

    ParsedNote {
        platform: "xhs".to_string(),
        note_id,
        title,
        desc,
        author,
        tags,
        note_type: note_type.to_string(),
        source_url: source_url.to_string(),
        counts: MediaCounts {
            total: items.len(),
            images,
            live_videos,
            videos,
        },
        items,
    }
}

fn extract_note_id_from_url(url: &str) -> String {
    let re = Regex::new(r"/(?:explore|discovery/item|user/profile/[^/]+)/([a-fA-F0-9]{24})").unwrap();
    re.captures(url)
        .and_then(|c| c.get(1))
        .map(|m| m.as_str().to_string())
        .unwrap_or_default()
}

pub async fn parse_xhs_url(raw_input: &str, cookie: &str) -> Result<ParsedNote, String> {
    let urls = extract_xhs_urls(raw_input);
    let target = urls
        .first()
        .ok_or_else(|| "未识别到有效的小红书链接".to_string())?;

    let client = reqwest::Client::builder()
        .redirect(Policy::none())
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|e| format!("初始化网络客户端失败: {e}"))?;

    let mut current_url = target.clone();
    let mut html = String::new();

    for _hop in 0..8 {
        let parsed_u = Url::parse(&current_url).map_err(|e| format!("无效链接: {e}"))?;
        let mut headers = HeaderMap::new();
        headers.insert(USER_AGENT, HeaderValue::from_static(DESKTOP_UA));
        headers.insert(
            ACCEPT,
            HeaderValue::from_static("text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"),
        );
        headers.insert(ACCEPT_LANGUAGE, HeaderValue::from_static("zh-CN,zh;q=0.9,en;q=0.8"));
        headers.insert(REFERER, HeaderValue::from_static("https://www.xiaohongshu.com/"));

        if !cookie.trim().is_empty() {
            if let Some(host) = parsed_u.host_str() {
                if host == "xiaohongshu.com" || host.ends_with(".xiaohongshu.com") {
                    if let Ok(hv) = HeaderValue::from_str(cookie.trim()) {
                        headers.insert(COOKIE, hv);
                    }
                }
            }
        }

        let resp = client
            .get(&current_url)
            .headers(headers)
            .send()
            .await
            .map_err(|e| format!("请求小红书失败: {e}"))?;

        if resp.status().is_redirection() {
            if let Some(loc) = resp.headers().get("location").and_then(|v| v.to_str().ok()) {
                let next = parsed_u
                    .join(loc)
                    .map_err(|e| format!("解析跳转地址失败: {e}"))?
                    .to_string();
                current_url = if let Some(rest) = next.strip_prefix("http://www.xiaohongshu.com/") {
                    format!("https://www.xiaohongshu.com/{rest}")
                } else {
                    next
                };
                continue;
            }
        }

        let raw_bytes = resp.bytes().await.map_err(|e| format!("读取页面失败: {e}"))?;
        html = String::from_utf8_lossy(&raw_bytes).into_owned();
        break;
    }

    if current_url.contains("/404") || current_url.contains("error_code=300031") {
        return Err("笔记不可访问或链接已失效".to_string());
    }
    if current_url.contains("captcha") {
        return Err("触发小红书安全验证，请重新扫码登录".to_string());
    }
    if current_url.contains("/login?redirectPath=") {
        return Err("需要登录态，请先点击左侧「扫码登录」".to_string());
    }

    let state = extract_initial_state_from_html(&html)?
        .ok_or_else(|| "页面未包含笔记数据，请确认已扫码登录小红书".to_string())?;
    let hinted_id = extract_note_id_from_url(&current_url);
    let note = locate_note_object(&state, &hinted_id)
        .ok_or_else(|| "未读取到笔记详情，请重新扫码登录或检查链接".to_string())?;

    let parsed = normalize_note_data(note, &current_url);
    if parsed.items.is_empty() {
        return Err("未找到可下载的图片或视频".to_string());
    }
    Ok(parsed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_extract_xhs_urls() {
        let s = "努力4️⃣0️⃣6️⃣ https://xhslink.com/o/5tGRcvpfjqi，还有 https://www.xiaohongshu.com/explore/67a1b2c3d4e5f60718293a4b?xsec_token=abc。";
        let urls = extract_xhs_urls(s);
        assert_eq!(urls.len(), 2);
        assert_eq!(urls[0], "https://xhslink.com/o/5tGRcvpfjqi");
    }

    #[test]
    fn test_parse_map_and_ef4_live_photo() {
        let html = r#"<html><body><script>window.__INITIAL_STATE__={"extra":new Map([]),"note":{"noteDetailMap":{"67a1b2c3d4e5f60718293a4b":{"note":{"noteId":"67a1b2c3d4e5f60718293a4b","type":"normal","title":"实况合集","desc":"测试","foo":undefined,"user":{"nickname":"作者A","userId":"u1"},"imageList":[{"width":1080,"height":1080,"livePhoto":true,"urlDefault":"http://sns-webpic-qc.xhscdn.com/1.jpg","stream":{"EF4":[{"masterUrl":"http://sns-video-qc.xhscdn.com/live1.mp4","weight":62}]}},{"width":1080,"height":1440,"livePhoto":false,"urlDefault":"https://sns-webpic-qc.xhscdn.com/2.jpg"}]}}}}}</script></body></html>"#;
        let state = extract_initial_state_from_html(html).unwrap().unwrap();
        let note = locate_note_object(&state, "67a1b2c3d4e5f60718293a4b").unwrap();
        let norm = normalize_note_data(note, "https://www.xiaohongshu.com/explore/67a1b2c3d4e5f60718293a4b");
        assert_eq!(norm.title, "实况合集");
        assert_eq!(norm.desc, "测试");
        assert_eq!(norm.author.nickname, "作者A");
        assert_eq!(norm.note_type, "live");
        assert_eq!(norm.items.len(), 2);
        assert_eq!(norm.counts.live_videos, 1);
        assert_eq!(norm.counts.images, 1);
        assert_eq!(norm.items[0].url, "https://sns-video-qc.xhscdn.com/live1.mp4");
    }

    #[test]
    fn test_video_prefers_no_watermark_1080p_dash_over_watermarked_259() {
        let media_v2 = serde_json::json!({
            "stream": {
                "EF4": [{
                    "stream_type": 259,
                    "stream_desc": "WEB_259",
                    "format": "mp4",
                    "width": 1280,
                    "height": 720,
                    "video_bitrate": 2364005,
                    "audio_bitrate": 64005,
                    "audio_channels": 2,
                    "master_url": "http://sns-video-v6.xhscdn.com/stream/79/110/259/wm_259.mp4",
                    "backup_urls": []
                }],
                "EF5": [{
                    "stream_type": 3051,
                    "stream_desc": "FMP4_1080P_3051_web",
                    "format": "fmp4",
                    "width": 1920,
                    "height": 1080,
                    "video_bitrate": 1331335,
                    "audio_bitrate": 0,
                    "audio_channels": 0,
                    "master_url": "http://sns-video-v6.xhscdn.com/stream/1/110/3051/clean_3051.m4s",
                    "backup_urls": ["http://sns-bak-v1.xhscdn.com/stream/1/110/3051/clean_3051.m4s"],
                    "opaque1": { "prefer_audio": "103" }
                }]
            },
            "audio_stream": {
                "AAC": [
                    {
                        "stream_type": 101,
                        "audio_bitrate": 98190,
                        "master_url": "http://sns-video-v6.xhscdn.com/stream/79/110/101/a_101.m4a",
                        "backup_urls": []
                    },
                    {
                        "stream_type": 103,
                        "audio_bitrate": 194183,
                        "master_url": "http://sns-video-v6.xhscdn.com/stream/79/110/103/a_103.m4a",
                        "backup_urls": ["http://sns-bak-v1.xhscdn.com/stream/79/110/103/a_103.m4a"]
                    }
                ]
            }
        });
        let note = serde_json::json!({
            "noteId": "6a641c57000000000402a01b",
            "type": "video",
            "title": "08北京奥运会开幕式",
            "desc": "测试视频",
            "user": { "nickname": "测试作者", "userId": "u2" },
            "video": {
                "capa": { "duration": 540 },
                "mediaV2": media_v2.to_string(),
                "media": { "stream": {} }
            }
        });
        let norm = normalize_note_data(&note, "https://www.xiaohongshu.com/discovery/item/6a641c57000000000402a01b");
        assert_eq!(norm.items.len(), 1);
        assert_eq!(norm.items[0].width, 1920);
        assert_eq!(norm.items[0].height, 1080);
        assert!(norm.items[0].url.contains("clean_3051.m4s"));
        assert!(norm.items[0].audio_url.contains("a_103.m4a"));
    }
}
