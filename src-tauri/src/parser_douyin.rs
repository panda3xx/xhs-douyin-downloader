use crate::models::{AuthorInfo, MediaCounts, MediaItem, ParsedNote};
use regex::Regex;
use reqwest::header::{HeaderMap, HeaderValue, ACCEPT, ACCEPT_LANGUAGE, REFERER, USER_AGENT};
use reqwest::redirect::Policy;
use serde_json::Value;
use std::collections::HashSet;
use std::time::Duration;

pub const MOBILE_UA: &str = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";

pub fn extract_douyin_urls(text: &str) -> Vec<String> {
    let re = Regex::new(
        r#"https?://(?:[a-zA-Z0-9-]+\.)?(?:douyin\.com|iesdouyin\.com)/[^\s"'<>，。！？、；：（）【】《》]+"#,
    )
    .expect("valid douyin regex");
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

fn normalize_url(url: &str) -> String {
    let s = url.trim();
    if let Some(rest) = s.strip_prefix("//") {
        format!("https://{rest}")
    } else if let Some(rest) = s.strip_prefix("http://") {
        format!("https://{rest}")
    } else {
        s.to_string()
    }
}

pub fn to_no_watermark_play_url(url: &str) -> String {
    let clean = normalize_url(url);
    if clean.is_empty() {
        return clean;
    }
    clean.replace("/playwm/", "/play/").replace("playwm", "play")
}

pub fn extract_aweme_id(url: &str) -> String {
    let patterns = [
        r"/(?:video|note|slides|share/video|share/note|share/slides)/(\d{15,22})",
        r"[?&]modal_id=(\d{15,22})",
        r"/(\d{18,22})(?:[/?#]|$)",
    ];
    for p in patterns {
        let re = Regex::new(p).unwrap();
        if let Some(caps) = re.captures(url) {
            if let Some(m) = caps.get(1) {
                return m.as_str().to_string();
            }
        }
    }
    String::new()
}

pub fn extract_router_data_from_html(html: &str) -> Result<Option<Value>, String> {
    let marker = "window._ROUTER_DATA";
    let Some(pos) = html.find(marker) else {
        return Ok(None);
    };
    let rest = &html[pos + marker.len()..];
    let Some(eq_pos) = rest.find('=') else {
        return Ok(None);
    };
    let after_eq = &rest[eq_pos + 1..];
    let slice = match after_eq.find("</script>") {
        Some(end) => &after_eq[..end],
        None => after_eq,
    };
    let trimmed = slice.trim().trim_end_matches(';').trim();
    let re_colon = Regex::new(r":\s*undefined\b").unwrap();
    let re_comma = Regex::new(r",\s*undefined\b").unwrap();
    let re_arr = Regex::new(r"\[\s*undefined\b").unwrap();
    let s1 = re_colon.replace_all(trimmed, ":null");
    let s2 = re_comma.replace_all(&s1, ",null");
    let cleaned = re_arr.replace_all(&s2, "[null");
    let val: Value =
        serde_json::from_str(&cleaned).map_err(|e| format!("解析抖音数据失败: {e}"))?;
    Ok(Some(val))
}

pub fn locate_douyin_item(router_data: &Value) -> Option<&Value> {
    let loader = router_data.get("loaderData")?.as_object()?;
    for page in loader.values() {
        let list = page
            .get("videoInfoRes")
            .and_then(|v| v.get("item_list"))
            .or_else(|| page.get("noteInfoRes").and_then(|v| v.get("item_list")))
            .or_else(|| page.get("item_list"));
        if let Some(arr) = list.and_then(|l| l.as_array()) {
            if let Some(first) = arr.first() {
                if !first.is_null() {
                    return Some(first);
                }
            }
        }
    }
    None
}

pub fn normalize_douyin_item(raw: &Value, source_url: &str) -> ParsedNote {
    let aweme_id = raw
        .get("aweme_id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let desc = raw
        .get("desc")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let first_line = desc.lines().next().unwrap_or("").trim();
    let title = if !first_line.is_empty() {
        first_line.chars().take(48).collect()
    } else {
        format!("抖音作品_{aweme_id}")
    };

    let author_obj = raw.get("author").unwrap_or(&Value::Null);
    let author = AuthorInfo {
        nickname: author_obj
            .get("nickname")
            .and_then(|v| v.as_str())
            .unwrap_or("抖音用户")
            .to_string(),
        user_id: author_obj
            .get("uid")
            .or_else(|| author_obj.get("sec_uid"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        avatar: normalize_url(
            author_obj
                .get("avatar_thumb")
                .and_then(|a| a.get("url_list"))
                .and_then(|l| l.as_array())
                .and_then(|a| a.first())
                .and_then(|u| u.as_str())
                .unwrap_or(""),
        ),
    };

    let tags: Vec<String> = raw
        .get("text_extra")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|t| t.get("hashtag_name").and_then(|n| n.as_str()))
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string())
                .collect()
        })
        .unwrap_or_default();

    let mut items: Vec<MediaItem> = Vec::new();

    if let Some(images) = raw.get("images").and_then(|v| v.as_array()).filter(|a| !a.is_empty()) {
        for (idx, img) in images.iter().enumerate() {
            let urls: Vec<String> = img
                .get("url_list")
                .and_then(|v| v.as_array())
                .map(|a| {
                    a.iter()
                        .filter_map(|u| u.as_str())
                        .map(normalize_url)
                        .filter(|s| !s.is_empty())
                        .collect()
                })
                .unwrap_or_default();
            let best_img = urls
                .iter()
                .find(|u| !u.contains(".heic"))
                .or_else(|| urls.first())
                .cloned()
                .unwrap_or_default();

            let live_urls: Vec<String> = img
                .get("video")
                .and_then(|v| v.get("play_addr"))
                .and_then(|p| p.get("url_list"))
                .and_then(|l| l.as_array())
                .map(|a| {
                    a.iter()
                        .filter_map(|u| u.as_str())
                        .map(to_no_watermark_play_url)
                        .filter(|s| !s.is_empty())
                        .collect()
                })
                .unwrap_or_default();

            if !live_urls.is_empty() {
                items.push(MediaItem {
                    index: idx + 1,
                    kind: "live_video".to_string(),
                    label: format!("图 {}（Live 实况）", idx + 1),
                    url: live_urls[0].clone(),
                    backup_urls: live_urls[1..].to_vec(),
                    audio_url: String::new(),
                    audio_backup_urls: Vec::new(),
                    cover_url: best_img,
                    ext: ".mp4".to_string(),
                    width: img
                        .get("video")
                        .and_then(|v| v.get("width"))
                        .or_else(|| img.get("width"))
                        .and_then(|v| v.as_u64())
                        .unwrap_or(0) as u32,
                    height: img
                        .get("video")
                        .and_then(|v| v.get("height"))
                        .or_else(|| img.get("height"))
                        .and_then(|v| v.as_u64())
                        .unwrap_or(0) as u32,
                    duration: 0,
                    is_live_photo: true,
                    platform: "douyin".to_string(),
                });
            } else if !best_img.is_empty() {
                items.push(MediaItem {
                    index: idx + 1,
                    kind: "image".to_string(),
                    label: format!("图 {}", idx + 1),
                    url: best_img.clone(),
                    backup_urls: urls.into_iter().filter(|u| u != &best_img).collect(),
                    audio_url: String::new(),
                    audio_backup_urls: Vec::new(),
                    cover_url: best_img,
                    ext: ".jpg".to_string(),
                    width: img.get("width").and_then(|v| v.as_u64()).unwrap_or(0) as u32,
                    height: img.get("height").and_then(|v| v.as_u64()).unwrap_or(0) as u32,
                    duration: 0,
                    is_live_photo: false,
                    platform: "douyin".to_string(),
                });
            }
        }
    } else if let Some(video) = raw.get("video") {
        let play_urls: Vec<String> = video
            .get("play_addr")
            .and_then(|p| p.get("url_list"))
            .and_then(|l| l.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|u| u.as_str())
                    .map(to_no_watermark_play_url)
                    .filter(|s| !s.is_empty())
                    .collect()
            })
            .unwrap_or_default();
        let cover_url = normalize_url(
            video
                .get("origin_cover")
                .or_else(|| video.get("cover"))
                .and_then(|c| c.get("url_list"))
                .and_then(|l| l.as_array())
                .and_then(|a| a.first())
                .and_then(|u| u.as_str())
                .unwrap_or(""),
        );

        if !play_urls.is_empty() {
            items.push(MediaItem {
                index: 1,
                kind: "video".to_string(),
                label: "无水印视频".to_string(),
                url: play_urls[0].clone(),
                backup_urls: play_urls[1..].to_vec(),
                audio_url: String::new(),
                audio_backup_urls: Vec::new(),
                cover_url: cover_url.clone(),
                ext: ".mp4".to_string(),
                width: video.get("width").and_then(|v| v.as_u64()).unwrap_or(0) as u32,
                height: video.get("height").and_then(|v| v.as_u64()).unwrap_or(0) as u32,
                duration: (video.get("duration").and_then(|v| v.as_u64()).unwrap_or(0) / 1000) as u32,
                is_live_photo: false,
                platform: "douyin".to_string(),
            });
        }
        if !cover_url.is_empty() {
            items.push(MediaItem {
                index: 2,
                kind: "cover".to_string(),
                label: "封面".to_string(),
                url: cover_url.clone(),
                backup_urls: Vec::new(),
                audio_url: String::new(),
                audio_backup_urls: Vec::new(),
                cover_url,
                ext: ".jpg".to_string(),
                width: 0,
                height: 0,
                duration: 0,
                is_live_photo: false,
                platform: "douyin".to_string(),
            });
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
        platform: "douyin".to_string(),
        note_id: aweme_id,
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

async fn resolve_play_redirect(url: &str) -> String {
    if !url.contains("aweme.snssdk.com") && !url.contains("iesdouyin.com/aweme/v1/play") {
        return url.to_string();
    }
    let Ok(client) = reqwest::Client::builder()
        .redirect(Policy::none())
        .timeout(Duration::from_secs(12))
        .build()
    else {
        return url.to_string();
    };
    let mut headers = HeaderMap::new();
    headers.insert(USER_AGENT, HeaderValue::from_static(MOBILE_UA));
    headers.insert(REFERER, HeaderValue::from_static("https://www.douyin.com/"));
    if let Ok(resp) = client.get(url).headers(headers).send().await {
        if let Some(loc) = resp.headers().get("location").and_then(|v| v.to_str().ok()) {
            return normalize_url(loc);
        }
    }
    url.to_string()
}

pub async fn parse_douyin_url(raw_input: &str) -> Result<ParsedNote, String> {
    let urls = extract_douyin_urls(raw_input);
    let input_url = urls
        .first()
        .ok_or_else(|| "未识别到有效的抖音链接".to_string())?;

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|e| format!("初始化网络客户端失败: {e}"))?;

    let mut headers = HeaderMap::new();
    headers.insert(USER_AGENT, HeaderValue::from_static(MOBILE_UA));
    headers.insert(
        ACCEPT,
        HeaderValue::from_static("text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"),
    );
    headers.insert(ACCEPT_LANGUAGE, HeaderValue::from_static("zh-CN,zh;q=0.9"));

    let resp = client
        .get(input_url)
        .headers(headers.clone())
        .send()
        .await
        .map_err(|e| format!("请求抖音失败: {e}"))?;
    let mut final_url = resp.url().to_string();
    let raw_bytes = resp.bytes().await.map_err(|e| format!("读取页面失败: {e}"))?;
    let html = String::from_utf8_lossy(&raw_bytes).into_owned();

    let mut parsed_note: Option<ParsedNote> = None;
    if let Ok(Some(rd)) = extract_router_data_from_html(&html) {
        if let Some(raw) = locate_douyin_item(&rd) {
            parsed_note = Some(normalize_douyin_item(raw, &final_url));
        }
    }

    if parsed_note.is_none() {
        let mut aweme_id = extract_aweme_id(&final_url);
        if aweme_id.is_empty() {
            aweme_id = extract_aweme_id(input_url);
        }
        if aweme_id.is_empty() {
            return Err("未能从抖音链接提取作品 ID".to_string());
        }
        let is_slides = final_url.contains("/note/") || final_url.contains("/slides/");
        let share_urls = if is_slides {
            [
                format!("https://www.iesdouyin.com/share/slides/{aweme_id}/"),
                format!("https://www.iesdouyin.com/share/video/{aweme_id}/"),
            ]
        } else {
            [
                format!("https://www.iesdouyin.com/share/video/{aweme_id}/"),
                format!("https://www.iesdouyin.com/share/slides/{aweme_id}/"),
            ]
        };

        for share_url in share_urls {
            if let Ok(r) = client.get(&share_url).headers(headers.clone()).send().await {
                let u = r.url().to_string();
                if let Ok(raw_b) = r.bytes().await {
                    let text = String::from_utf8_lossy(&raw_b);
                    if let Ok(Some(rd)) = extract_router_data_from_html(&text) {
                        if let Some(raw) = locate_douyin_item(&rd) {
                            final_url = u;
                            parsed_note = Some(normalize_douyin_item(raw, &final_url));
                            break;
                        }
                    }
                }
            }
        }
    }

    let mut note = parsed_note.ok_or_else(|| "未读取到抖音作品数据，可能已删除或为私密作品".to_string())?;
    if note.items.is_empty() {
        return Err("未找到可下载的视频或图片".to_string());
    }

    for item in &mut note.items {
        if item.kind == "video" || item.kind == "live_video" {
            item.url = resolve_play_redirect(&item.url).await;
        }
    }

    Ok(note)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_douyin_video_and_slides() {
        let urls = extract_douyin_urls("复制打开抖音 https://v.douyin.com/iRNBxyz/ 05/12");
        assert_eq!(urls, vec!["https://v.douyin.com/iRNBxyz/"]);
        assert_eq!(
            extract_aweme_id("https://www.douyin.com/video/7412345678901234567"),
            "7412345678901234567"
        );
        assert_eq!(
            to_no_watermark_play_url("http://aweme.snssdk.com/aweme/v1/playwm/?video_id=1"),
            "https://aweme.snssdk.com/aweme/v1/play/?video_id=1"
        );

        let html = r#"<html><script>window._ROUTER_DATA = {"loaderData":{"slides_(id)/page":{"videoInfoRes":{"item_list":[{"aweme_id":"7412345678901234568","desc":"抖音实况","author":{"nickname":"作者B"},"images":[{"width":1080,"height":1080,"url_list":["https://p3-sign.douyinpic.com/1.jpeg"],"video":{"play_addr":{"url_list":["https://aweme.snssdk.com/aweme/v1/playwm/?video_id=v1"]}}}]}]}}}}</script></html>"#;
        let rd = extract_router_data_from_html(html).unwrap().unwrap();
        let raw = locate_douyin_item(&rd).unwrap();
        let note = normalize_douyin_item(raw, "https://www.iesdouyin.com/share/slides/7412345678901234568/");
        assert_eq!(note.title, "抖音实况");
        assert_eq!(note.author.nickname, "作者B");
        assert_eq!(note.platform, "douyin");
        assert_eq!(note.items.len(), 1);
        assert_eq!(note.counts.live_videos, 1);
        assert!(note.items[0].url.contains("/play/"));
    }
}
