use crate::models::{
    DownloadNoteResponse, MediaItem, ParsedNote, SavedFileInfo, SingleConvertResponse,
};
use crate::parser_douyin::MOBILE_UA;
use crate::parser_xhs::DESKTOP_UA;
use regex::Regex;
use reqwest::header::{HeaderMap, HeaderValue, REFERER, USER_AGENT};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::process::Command;

static TEMP_SEQ: AtomicU64 = AtomicU64::new(1);

pub fn sanitize_filename(name: &str, max_chars: usize) -> String {
    let mut cleaned = String::with_capacity(name.len());
    for ch in name.chars() {
        if ch.is_control() || matches!(ch, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
            cleaned.push('_');
        } else {
            cleaned.push(ch);
        }
    }
    let trimmed = cleaned.trim().trim_matches('.');
    let truncated: String = trimmed.chars().take(max_chars).collect();
    let final_s = truncated.trim().trim_matches('.');
    if final_s.is_empty() {
        "unnamed".to_string()
    } else {
        final_s.to_string()
    }
}

pub fn detect_ext_from_magic(buf: &[u8], fallback: &str) -> String {
    if buf.len() >= 3 && buf[0] == 0xFF && buf[1] == 0xD8 && buf[2] == 0xFF {
        return ".jpg".to_string();
    }
    if buf.len() >= 4 && buf[0] == 0x89 && buf[1] == 0x50 && buf[2] == 0x4E && buf[3] == 0x47 {
        return ".png".to_string();
    }
    if buf.len() >= 4 && &buf[0..4] == b"GIF8" {
        return ".gif".to_string();
    }
    if buf.len() >= 12 && &buf[0..4] == b"RIFF" && &buf[8..12] == b"WEBP" {
        return ".webp".to_string();
    }
    if buf.len() >= 12 && &buf[4..8] == b"ftyp" {
        let brand = &buf[8..12];
        if matches!(brand, b"heic" | b"heix" | b"mif1" | b"msf1") {
            return ".heic".to_string();
        }
        if matches!(brand, b"avif" | b"avis") {
            return ".avif".to_string();
        }
        return ".mp4".to_string();
    }
    if fallback.starts_with('.') {
        fallback.to_string()
    } else if fallback.is_empty() {
        ".bin".to_string()
    } else {
        format!(".{fallback}")
    }
}

pub fn resolve_ffmpeg_path(resource_dir: Option<&Path>) -> PathBuf {
    if let Ok(env_path) = std::env::var("FFMPEG_PATH") {
        let p = PathBuf::from(env_path.trim());
        if p.exists() {
            return p;
        }
    }

    let bin_name = if cfg!(windows) { "ffmpeg.exe" } else { "ffmpeg" };

    if let Some(res_dir) = resource_dir {
        let candidates = [res_dir.join("bin").join(bin_name), res_dir.join(bin_name)];
        for c in candidates {
            if c.exists() {
                return c;
            }
        }
    }

    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            let candidates = [
                exe_dir.join("bin").join(bin_name),
                exe_dir.join(bin_name),
                exe_dir
                    .join("..")
                    .join("Resources")
                    .join("bin")
                    .join(bin_name),
            ];
            for c in candidates {
                if c.exists() {
                    return c;
                }
            }
        }
    }

    PathBuf::from(bin_name)
}

pub async fn run_ffmpeg(ffmpeg_bin: &Path, args: &[String]) -> Result<String, String> {
    let mut cmd = Command::new(ffmpeg_bin);
    cmd.args(args);
    #[cfg(windows)]
    {
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }

    let output = cmd
        .output()
        .await
        .map_err(|e| format!("启动 FFmpeg 失败 ({}): {e}", ffmpeg_bin.display()))?;
    let stderr = String::from_utf8_lossy(&output.stderr).to_string();
    if output.status.success() {
        Ok(stderr)
    } else {
        let tail: Vec<&str> = stderr
            .lines()
            .rev()
            .filter(|l| !l.trim().is_empty())
            .take(4)
            .collect();
        let msg = tail.into_iter().rev().collect::<Vec<_>>().join(" | ");
        Err(if msg.is_empty() {
            "FFmpeg 转码失败".to_string()
        } else {
            format!("FFmpeg 转码失败: {msg}")
        })
    }
}

pub async fn probe_duration_via_ffmpeg(ffmpeg_bin: &Path, input_path: &Path) -> f64 {
    let mut cmd = Command::new(ffmpeg_bin);
    cmd.args(["-hide_banner", "-i"]);
    cmd.arg(input_path);
    #[cfg(windows)]
    {
        cmd.creation_flags(0x08000000);
    }

    let Ok(output) = cmd.output().await else {
        return 0.0;
    };
    let stderr = String::from_utf8_lossy(&output.stderr);
    let re = Regex::new(r"Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)").unwrap();
    if let Some(caps) = re.captures(&stderr) {
        let h: f64 = caps[1].parse().unwrap_or(0.0);
        let m: f64 = caps[2].parse().unwrap_or(0.0);
        let s: f64 = caps[3].parse().unwrap_or(0.0);
        return h * 3600.0 + m * 60.0 + s;
    }
    0.0
}

pub async fn fetch_media_buffer(
    url: &str,
    backup_urls: &[String],
    platform: &str,
) -> Result<Vec<u8>, String> {
    let mut candidates = Vec::with_capacity(1 + backup_urls.len());
    if !url.trim().is_empty() {
        candidates.push(url.trim().to_string());
    }
    for b in backup_urls {
        let t = b.trim();
        if !t.is_empty() && !candidates.iter().any(|x| x == t) {
            candidates.push(t.to_string());
        }
    }
    if candidates.is_empty() {
        return Err("媒体链接为空".to_string());
    }

    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(20))
        .timeout(Duration::from_secs(300))
        .build()
        .map_err(|e| format!("初始化下载客户端失败: {e}"))?;

    let is_douyin = platform == "douyin"
        || url.contains("douyin")
        || url.contains("snssdk")
        || url.contains("byteimg")
        || url.contains("zjcdn");

    let mut headers = HeaderMap::new();
    headers.insert(
        USER_AGENT,
        HeaderValue::from_static(if is_douyin { MOBILE_UA } else { DESKTOP_UA }),
    );
    headers.insert(
        REFERER,
        HeaderValue::from_static(if is_douyin {
            "https://www.douyin.com/"
        } else {
            "https://www.xiaohongshu.com/"
        }),
    );

    let mut last_err = "下载失败".to_string();
    for u in candidates {
        match client.get(&u).headers(headers.clone()).send().await {
            Ok(resp) => {
                if !resp.status().is_success() {
                    last_err = format!("HTTP {}", resp.status().as_u16());
                    continue;
                }
                match resp.bytes().await {
                    Ok(bytes) if !bytes.is_empty() => return Ok(bytes.to_vec()),
                    Ok(_) => last_err = "返回内容为空".to_string(),
                    Err(e) => last_err = format!("读取响应失败: {e}"),
                }
            }
            Err(e) => last_err = format!("请求失败: {e}"),
        }
    }
    Err(format!("媒体下载失败: {last_err}"))
}

fn unique_file_path(dir: &Path, stem: &str, ext: &str) -> PathBuf {
    let clean_stem = sanitize_filename(stem, 64);
    let clean_ext = if ext.starts_with('.') {
        ext.to_string()
    } else {
        format!(".{ext}")
    };
    let mut candidate = dir.join(format!("{clean_stem}{clean_ext}"));
    let mut n = 2usize;
    while candidate.exists() {
        candidate = dir.join(format!("{clean_stem}_{n}{clean_ext}"));
        n += 1;
    }
    candidate
}

fn make_temp_path(prefix: &str, ext: &str) -> PathBuf {
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let clean_ext = if ext.starts_with('.') {
        ext.to_string()
    } else {
        format!(".{ext}")
    };
    std::env::temp_dir().join(format!("xhs_dy_{prefix}_{ts}_{seq}{clean_ext}"))
}

pub async fn download_item_to_dir(
    item: &MediaItem,
    stem: &str,
    target_dir: &Path,
    image_format: &str,
    ffmpeg_bin: &Path,
) -> Result<SavedFileInfo, String> {
    fs::create_dir_all(target_dir).map_err(|e| format!("创建目录失败: {e}"))?;

    // DASH 音视频分离流（例如小红书无水印 1080P EF5 + AAC 音轨）：下载双轨并无损合流为标准 MP4
    if !item.audio_url.trim().is_empty() {
        let video_buf = fetch_media_buffer(&item.url, &item.backup_urls, &item.platform).await?;
        let audio_buf =
            fetch_media_buffer(&item.audio_url, &item.audio_backup_urls, &item.platform).await?;
        let tmp_v = make_temp_path("dash_v", ".m4s");
        let tmp_a = make_temp_path("dash_a", ".m4a");
        fs::write(&tmp_v, &video_buf).map_err(|e| format!("写入临时视频轨失败: {e}"))?;
        fs::write(&tmp_a, &audio_buf).map_err(|e| format!("写入临时音频轨失败: {e}"))?;

        let out_path = unique_file_path(target_dir, stem, ".mp4");
        let args = vec![
            "-y".to_string(),
            "-i".to_string(),
            tmp_v.to_string_lossy().to_string(),
            "-i".to_string(),
            tmp_a.to_string_lossy().to_string(),
            "-map".to_string(),
            "0:v:0".to_string(),
            "-map".to_string(),
            "1:a:0".to_string(),
            "-c".to_string(),
            "copy".to_string(),
            "-movflags".to_string(),
            "+faststart".to_string(),
            out_path.to_string_lossy().to_string(),
        ];
        let mux_res = run_ffmpeg(ffmpeg_bin, &args).await;
        let _ = fs::remove_file(&tmp_v);
        let _ = fs::remove_file(&tmp_a);
        mux_res?;

        let size = fs::metadata(&out_path).map(|m| m.len()).unwrap_or(0);
        return Ok(SavedFileInfo {
            label: item.label.clone(),
            kind: item.kind.clone(),
            path: out_path.to_string_lossy().to_string(),
            size,
            ext: ".mp4".to_string(),
        });
    }

    let buf = fetch_media_buffer(&item.url, &item.backup_urls, &item.platform).await?;
    let detected_ext = detect_ext_from_magic(&buf, &item.ext);
    let is_image = item.kind == "image" || item.kind == "cover";

    if is_image && matches!(image_format, "jpg" | "png") {
        let want_ext = format!(".{image_format}");
        if detected_ext != want_ext {
            let tmp_in = make_temp_path("img", &detected_ext);
            let out_path = unique_file_path(target_dir, stem, &want_ext);
            if fs::write(&tmp_in, &buf).is_ok() {
                let mut args = vec![
                    "-y".to_string(),
                    "-i".to_string(),
                    tmp_in.to_string_lossy().to_string(),
                ];
                if image_format == "jpg" {
                    args.extend(["-q:v".to_string(), "2".to_string()]);
                }
                args.push(out_path.to_string_lossy().to_string());
                let res = run_ffmpeg(ffmpeg_bin, &args).await;
                let _ = fs::remove_file(&tmp_in);
                if res.is_ok() && out_path.exists() {
                    let size = fs::metadata(&out_path).map(|m| m.len()).unwrap_or(0);
                    return Ok(SavedFileInfo {
                        label: item.label.clone(),
                        kind: item.kind.clone(),
                        path: out_path.to_string_lossy().to_string(),
                        size,
                        ext: want_ext,
                    });
                }
            }
        }
    }

    let out_path = unique_file_path(target_dir, stem, &detected_ext);
    fs::write(&out_path, &buf).map_err(|e| format!("保存文件失败: {e}"))?;
    Ok(SavedFileInfo {
        label: item.label.clone(),
        kind: item.kind.clone(),
        path: out_path.to_string_lossy().to_string(),
        size: buf.len() as u64,
        ext: detected_ext,
    })
}

pub async fn download_note_items(
    note: &ParsedNote,
    indices: Option<Vec<usize>>,
    base_dir: &Path,
    image_format: &str,
    ffmpeg_bin: &Path,
) -> Result<DownloadNoteResponse, String> {
    let suffix: String = note
        .note_id
        .chars()
        .rev()
        .take(6)
        .collect::<String>()
        .chars()
        .rev()
        .collect();
    let folder_name = if suffix.is_empty() {
        sanitize_filename(&note.title, 48)
    } else {
        format!("{}_{}", sanitize_filename(&note.title, 42), suffix)
    };
    let note_dir = base_dir.join(folder_name);
    fs::create_dir_all(&note_dir).map_err(|e| format!("创建作品目录失败: {e}"))?;

    let info_txt = format!(
        "标题：{}\n作者：{}\n平台：{}\n链接：{}\n标签：{}\n\n正文：\n{}\n",
        note.title,
        note.author.nickname,
        note.platform,
        note.source_url,
        note.tags.join(" "),
        note.desc
    );
    let _ = fs::write(note_dir.join("笔记信息.txt"), info_txt);

    let targets: Vec<(usize, &MediaItem)> = match indices {
        Some(ref idxs) if !idxs.is_empty() => idxs
            .iter()
            .filter_map(|&i| note.items.get(i).map(|it| (i, it)))
            .collect(),
        _ => note.items.iter().enumerate().collect(),
    };

    let mut saved = Vec::new();
    let mut errors = Vec::new();
    for (seq, (_, item)) in targets.iter().enumerate() {
        let stem = format!("{:02}_{}", seq + 1, sanitize_filename(&item.label, 36));
        match download_item_to_dir(item, &stem, &note_dir, image_format, ffmpeg_bin).await {
            Ok(info) => saved.push(info),
            Err(e) => errors.push(format!("{}: {e}", item.label)),
        }
    }

    if saved.is_empty() && !errors.is_empty() {
        return Err(errors.join("；"));
    }

    Ok(DownloadNoteResponse {
        ok: true,
        note_dir: note_dir.to_string_lossy().to_string(),
        saved,
        errors,
    })
}

pub async fn convert_item_to_wechat_gif(
    item: &MediaItem,
    title: &str,
    base_dir: &Path,
    sub_dir: Option<&str>,
    file_stem: Option<&str>,
    ffmpeg_bin: &Path,
) -> Result<SingleConvertResponse, String> {
    const MAX_BYTES: u64 = 980 * 1024;

    let out_dir = match sub_dir.map(str::trim).filter(|s| !s.is_empty()) {
        Some(sd) => base_dir.join(sanitize_filename(sd, 60)),
        None => base_dir.join("WeChat_GIFs"),
    };
    fs::create_dir_all(&out_dir).map_err(|e| format!("创建目录失败: {e}"))?;

    let buf = fetch_media_buffer(&item.url, &item.backup_urls, &item.platform).await?;
    let in_ext = detect_ext_from_magic(&buf, &item.ext);
    let tmp_in = make_temp_path("wxgif_in", &in_ext);
    fs::write(&tmp_in, &buf).map_err(|e| format!("写入临时文件失败: {e}"))?;

    let stem = file_stem
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| sanitize_filename(s, 56))
        .unwrap_or_else(|| sanitize_filename(&format!("{title}_{}", item.label), 56));
    let out_path = unique_file_path(&out_dir, &stem, ".gif");
    let is_static = item.kind == "image" || item.kind == "cover";

    let mut best_size = u64::MAX;
    let mut last_err = String::new();

    if is_static {
        for size in [300u32, 260, 220, 180] {
            let vf = format!(
                "scale='min({size},iw)':'min({size},ih)':force_original_aspect_ratio=decrease:flags=lanczos,split[s0][s1];[s0]palettegen=max_colors=256:stats_mode=single[p];[s1][p]paletteuse=dither=floyd_steinberg"
            );
            let args = vec![
                "-y".to_string(),
                "-i".to_string(),
                tmp_in.to_string_lossy().to_string(),
                "-vf".to_string(),
                vf,
                "-loop".to_string(),
                "0".to_string(),
                out_path.to_string_lossy().to_string(),
            ];
            match run_ffmpeg(ffmpeg_bin, &args).await {
                Ok(_) => {
                    let sz = fs::metadata(&out_path).map(|m| m.len()).unwrap_or(0);
                    best_size = sz;
                    if sz > 0 && sz <= MAX_BYTES {
                        break;
                    }
                }
                Err(e) => last_err = e,
            }
        }
    } else {
        let tiers: &[(u32, u32, u32, &str, &str)] = &[
            (300, 15, 192, "bayer:bayer_scale=3", "10"),
            (280, 12, 160, "bayer:bayer_scale=3", "10"),
            (260, 12, 128, "bayer:bayer_scale=2", "10"),
            (240, 10, 96, "bayer:bayer_scale=2", "8"),
            (220, 9, 80, "none", "8"),
            (200, 8, 64, "none", "6"),
            (180, 7, 48, "none", "6"),
            (160, 6, 32, "none", "5"),
        ];
        for &(size, fps, colors, dither, max_t) in tiers {
            let vf = format!(
                "atadenoise,fps={fps},scale='min({size},iw)':'min({size},ih)':force_original_aspect_ratio=decrease:flags=lanczos,split[s0][s1];[s0]palettegen=max_colors={colors}:stats_mode=diff[p];[s1][p]paletteuse=dither={dither}:diff_mode=rectangle"
            );
            let args = vec![
                "-y".to_string(),
                "-i".to_string(),
                tmp_in.to_string_lossy().to_string(),
                "-t".to_string(),
                max_t.to_string(),
                "-vf".to_string(),
                vf,
                "-loop".to_string(),
                "0".to_string(),
                out_path.to_string_lossy().to_string(),
            ];
            match run_ffmpeg(ffmpeg_bin, &args).await {
                Ok(_) => {
                    let sz = fs::metadata(&out_path).map(|m| m.len()).unwrap_or(0);
                    best_size = sz;
                    if sz > 0 && sz <= MAX_BYTES {
                        break;
                    }
                }
                Err(e) => last_err = e,
            }
        }
    }

    let _ = fs::remove_file(&tmp_in);

    if !out_path.exists() || best_size == u64::MAX {
        return Err(if last_err.is_empty() {
            "微信 GIF 转换失败".to_string()
        } else {
            last_err
        });
    }

    Ok(SingleConvertResponse {
        ok: true,
        path: out_path.to_string_lossy().to_string(),
        size: best_size,
        ext: ".gif".to_string(),
        dir: out_dir.to_string_lossy().to_string(),
    })
}

pub async fn convert_item_to_telegram_sticker(
    item: &MediaItem,
    title: &str,
    base_dir: &Path,
    sub_dir: Option<&str>,
    file_stem: Option<&str>,
    ffmpeg_bin: &Path,
) -> Result<SingleConvertResponse, String> {
    let out_dir = match sub_dir.map(str::trim).filter(|s| !s.is_empty()) {
        Some(sd) => base_dir.join(sanitize_filename(sd, 60)),
        None => base_dir.join("TG_Stickers"),
    };
    fs::create_dir_all(&out_dir).map_err(|e| format!("创建目录失败: {e}"))?;

    let buf = fetch_media_buffer(&item.url, &item.backup_urls, &item.platform).await?;
    let in_ext = detect_ext_from_magic(&buf, &item.ext);
    let tmp_in = make_temp_path("tg_in", &in_ext);
    fs::write(&tmp_in, &buf).map_err(|e| format!("写入临时文件失败: {e}"))?;

    let stem = file_stem
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| sanitize_filename(s, 56))
        .unwrap_or_else(|| sanitize_filename(&format!("{title}_{}", item.label), 56));
    let is_static = item.kind == "image" || item.kind == "cover";

    if is_static {
        const MAX_WEBP: u64 = 512 * 1024;
        let out_path = unique_file_path(&out_dir, &stem, ".webp");
        let vf = "scale='if(gte(iw,ih),512,-2)':'if(gte(iw,ih),-2,512)':flags=lanczos".to_string();
        let mut best_size = u64::MAX;
        let mut last_err = String::new();

        for q in [90u32, 80, 70, 58, 45] {
            let args = vec![
                "-y".to_string(),
                "-i".to_string(),
                tmp_in.to_string_lossy().to_string(),
                "-vf".to_string(),
                vf.clone(),
                "-c:v".to_string(),
                "libwebp".to_string(),
                "-quality".to_string(),
                q.to_string(),
                "-compression_level".to_string(),
                "6".to_string(),
                out_path.to_string_lossy().to_string(),
            ];
            match run_ffmpeg(ffmpeg_bin, &args).await {
                Ok(_) => {
                    let sz = fs::metadata(&out_path).map(|m| m.len()).unwrap_or(0);
                    best_size = sz;
                    if sz > 0 && sz <= MAX_WEBP {
                        break;
                    }
                }
                Err(e) => last_err = e,
            }
        }
        let _ = fs::remove_file(&tmp_in);
        if !out_path.exists() || best_size == u64::MAX {
            return Err(if last_err.is_empty() {
                "TG 静态贴纸转换失败".to_string()
            } else {
                last_err
            });
        }
        return Ok(SingleConvertResponse {
            ok: true,
            path: out_path.to_string_lossy().to_string(),
            size: best_size,
            ext: ".webp".to_string(),
            dir: out_dir.to_string_lossy().to_string(),
        });
    }

    const MAX_WEBM: u64 = 256 * 1024;
    let out_path = unique_file_path(&out_dir, &stem, ".webm");
    let dur = probe_duration_via_ffmpeg(ffmpeg_bin, &tmp_in).await;
    let speed_filter = if dur > 2.98 {
        let factor = 2.94 / dur;
        format!("setpts={factor:.6}*PTS,")
    } else {
        String::new()
    };

    let tiers: &[(u32, u32, u32)] = &[
        (30, 520, 32),
        (24, 380, 36),
        (20, 280, 40),
        (18, 200, 44),
        (15, 140, 48),
        (12, 95, 52),
    ];

    let mut best_size = u64::MAX;
    let mut last_err = String::new();

    for &(fps, kbps, crf) in tiers {
        let vf = format!(
            "{speed_filter}fps={fps},scale='if(gte(iw,ih),512,-2)':'if(gte(iw,ih),-2,512)':flags=lanczos"
        );
        let args = vec![
            "-y".to_string(),
            "-i".to_string(),
            tmp_in.to_string_lossy().to_string(),
            "-an".to_string(),
            "-t".to_string(),
            "2.98".to_string(),
            "-vf".to_string(),
            vf,
            "-c:v".to_string(),
            "libvpx-vp9".to_string(),
            "-b:v".to_string(),
            format!("{kbps}k"),
            "-crf".to_string(),
            crf.to_string(),
            "-deadline".to_string(),
            "good".to_string(),
            "-cpu-used".to_string(),
            "4".to_string(),
            "-pix_fmt".to_string(),
            "yuv420p".to_string(),
            out_path.to_string_lossy().to_string(),
        ];
        match run_ffmpeg(ffmpeg_bin, &args).await {
            Ok(_) => {
                let sz = fs::metadata(&out_path).map(|m| m.len()).unwrap_or(0);
                best_size = sz;
                if sz > 0 && sz <= MAX_WEBM {
                    break;
                }
            }
            Err(e) => last_err = e,
        }
    }

    let _ = fs::remove_file(&tmp_in);

    if !out_path.exists() || best_size == u64::MAX {
        return Err(if last_err.is_empty() {
            "TG 动态贴纸转换失败".to_string()
        } else {
            last_err
        });
    }

    Ok(SingleConvertResponse {
        ok: true,
        path: out_path.to_string_lossy().to_string(),
        size: best_size,
        ext: ".webm".to_string(),
        dir: out_dir.to_string_lossy().to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_sanitize_filename() {
        assert_eq!(sanitize_filename("a/b:c*d?\"e<f>g|h", 32), "a_b_c_d__e_f_g_h");
        assert_eq!(sanitize_filename("...", 16), "unnamed");
        assert_eq!(sanitize_filename("小红书实况动图测试标题", 5), "小红书实况");
    }

    #[test]
    fn test_detect_ext_from_magic() {
        assert_eq!(detect_ext_from_magic(&[0xFF, 0xD8, 0xFF, 0xE0], ".bin"), ".jpg");
        assert_eq!(detect_ext_from_magic(&[0x89, 0x50, 0x4E, 0x47, 0x0D], ".bin"), ".png");
        assert_eq!(detect_ext_from_magic(b"RIFF1234WEBP", ".jpg"), ".webp");
        assert_eq!(detect_ext_from_magic(b"\x00\x00\x00\x18ftypmp42", ".bin"), ".mp4");
        assert_eq!(detect_ext_from_magic(b"\x00\x00\x00\x18ftypheic", ".jpg"), ".heic");
    }
}
