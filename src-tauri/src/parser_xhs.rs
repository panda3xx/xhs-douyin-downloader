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
    width: u32,
    height: u32,
}

fn pick_best_stream_url(stream: Option<&Value>) -> StreamPick {
    let empty = StreamPick {
        url: String::new(),
        backups: Vec::new(),
        width: 0,
        height: 0,
    };
    let Some(obj) = stream.and_then(|v| v.as_object()) else {
        return empty;
    };

    let preferred = ["h264", "EF4", "h265", "EF5", "av1", "EF6", "EF7"];
    let mut keys: Vec<&str> = preferred.to_vec();
    for k in obj.keys() {
        if !preferred.contains(&k.as_str()) {
            keys.push(k.as_str());
        }
    }

    for codec in keys {
        let Some(arr) = obj.get(codec).and_then(|v| v.as_array()) else {
            continue;
        };
        let mut candidates: Vec<&Value> = arr
            .iter()
            .filter(|s| {
                s.get("masterUrl").and_then(|u| u.as_str()).map(|x| !x.is_empty()).unwrap_or(false)
                    || s.get("backupUrls")
                        .and_then(|b| b.as_array())
                        .map(|a| !a.is_empty())
                        .unwrap_or(false)
            })
            .collect();
        if candidates.is_empty() {
            continue;
        }

        candidates.sort_by(|a, b| {
            let area_a = a.get("width").and_then(|v| v.as_u64()).unwrap_or(0)
                * a.get("height").and_then(|v| v.as_u64()).unwrap_or(0);
            let area_b = b.get("width").and_then(|v| v.as_u64()).unwrap_or(0)
                * b.get("height").and_then(|v| v.as_u64()).unwrap_or(0);
            area_b
                .cmp(&area_a)
                .then_with(|| {
                    b.get("videoBitrate")
                        .and_then(|v| v.as_u64())
                        .unwrap_or(0)
                        .cmp(&a.get("videoBitrate").and_then(|v| v.as_u64()).unwrap_or(0))
                })
                .then_with(|| {
                    b.get("weight")
                        .and_then(|v| v.as_u64())
                        .unwrap_or(0)
                        .cmp(&a.get("weight").and_then(|v| v.as_u64()).unwrap_or(0))
                })
        });

        let best = candidates[0];
        let backups: Vec<String> = best
            .get("backupUrls")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|u| u.as_str())
                    .map(normalize_url_protocol)
                    .filter(|s| !s.is_empty())
                    .collect()
            })
            .unwrap_or_default();
        let master = best
            .get("masterUrl")
            .and_then(|u| u.as_str())
            .map(normalize_url_protocol)
            .filter(|s| !s.is_empty())
            .or_else(|| backups.first().cloned())
            .unwrap_or_default();
        if !master.is_empty() {
            return StreamPick {
                url: master,
                backups,
                width: best.get("width").and_then(|v| v.as_u64()).unwrap_or(0) as u32,
                height: best.get("height").and_then(|v| v.as_u64()).unwrap_or(0) as u32,
            };
        }
    }
    empty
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
        let stream_pick = pick_best_stream_url(video.get("media").and_then(|m| m.get("stream")));
        let origin_url = if !origin_key.is_empty() {
            format!("https://sns-video-bd.xhscdn.com/{origin_key}")
        } else {
            String::new()
        };
        let primary_url = if !origin_url.is_empty() {
            origin_url.clone()
        } else {
            stream_pick.url.clone()
        };
        let mut backup_urls = Vec::new();
        if !origin_url.is_empty() && !stream_pick.url.is_empty() && stream_pick.url != origin_url {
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
}
