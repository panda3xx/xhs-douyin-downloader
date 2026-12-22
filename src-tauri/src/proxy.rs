use crate::parser_douyin::MOBILE_UA;
use crate::parser_xhs::DESKTOP_UA;
use axum::body::Body;
use axum::extract::Query;
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::Response;
use axum::routing::get;
use axum::Router;
use serde::Deserialize;
use std::time::Duration;
use url::Url;

const ALLOWED_SUFFIXES: &[&str] = &[
    "xhscdn.com",
    "xiaohongshu.com",
    "douyinpic.com",
    "douyinvod.com",
    "douyincdn.com",
    "douyin.com",
    "iesdouyin.com",
    "snssdk.com",
    "byteimg.com",
    "bytedtos.com",
    "zjcdn.com",
    "toutiaovod.com",
    "amemv.com",
];

pub fn is_allowed_media_host(raw_url: &str) -> bool {
    let Ok(u) = Url::parse(raw_url) else {
        return false;
    };
    if !matches!(u.scheme(), "http" | "https") {
        return false;
    }
    let Some(host) = u.host_str() else {
        return false;
    };
    let lower = host.to_ascii_lowercase();
    ALLOWED_SUFFIXES
        .iter()
        .any(|sfx| lower == *sfx || lower.ends_with(&format!(".{sfx}")))
}

#[derive(Deserialize)]
struct ProxyQuery {
    url: String,
}

/// 将浏览器发出的开放式 `Range: bytes=N-` 限流为 2MB 分片，避免预览百兆视频时在代理层整包缓冲超时
fn clamp_range_header(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix("bytes=") {
        if let Some(start_str) = rest.strip_suffix('-') {
            if let Ok(start) = start_str.parse::<u64>() {
                let end = start.saturating_add(2 * 1024 * 1024 - 1);
                return format!("bytes={start}-{end}");
            }
        }
    }
    trimmed.to_string()
}

async fn proxy_handler(Query(q): Query<ProxyQuery>, req_headers: HeaderMap) -> Response {
    if !is_allowed_media_host(&q.url) {
        return Response::builder()
            .status(StatusCode::FORBIDDEN)
            .header("Access-Control-Allow-Origin", "*")
            .body(Body::from("Host not allowed"))
            .unwrap();
    }

    let is_douyin = q.url.contains("douyin")
        || q.url.contains("snssdk")
        || q.url.contains("byteimg")
        || q.url.contains("bytedtos")
        || q.url.contains("zjcdn")
        || q.url.contains("toutiaovod")
        || q.url.contains("amemv");

    let Ok(client) = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
    else {
        return Response::builder()
            .status(StatusCode::INTERNAL_SERVER_ERROR)
            .header("Access-Control-Allow-Origin", "*")
            .body(Body::from("Client init failed"))
            .unwrap();
    };

    let mut req = client
        .get(&q.url)
        .header(
            reqwest::header::USER_AGENT,
            if is_douyin { MOBILE_UA } else { DESKTOP_UA },
        )
        .header(
            reqwest::header::REFERER,
            if is_douyin {
                "https://www.douyin.com/"
            } else {
                "https://www.xiaohongshu.com/"
            },
        );

    if let Some(range) = req_headers.get("range").and_then(|v| v.to_str().ok()) {
        let clamped = clamp_range_header(range);
        req = req.header(reqwest::header::RANGE, clamped);
    }

    let resp = match req.send().await {
        Ok(r) => r,
        Err(e) => {
            return Response::builder()
                .status(StatusCode::BAD_GATEWAY)
                .header("Access-Control-Allow-Origin", "*")
                .body(Body::from(format!("Upstream error: {e}")))
                .unwrap();
        }
    };

    let status = StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::OK);
    let mut builder = Response::builder()
        .status(status)
        .header("Access-Control-Allow-Origin", "*")
        .header("Cache-Control", "public, max-age=1800");

    for name in [
        "content-type",
        "content-length",
        "content-range",
        "accept-ranges",
    ] {
        if let Some(val) = resp.headers().get(name).and_then(|v| v.to_str().ok()) {
            if let Ok(hv) = HeaderValue::from_str(val) {
                builder = builder.header(name, hv);
            }
        }
    }

    match resp.bytes().await {
        Ok(bytes) => builder.body(Body::from(bytes)).unwrap(),
        Err(e) => Response::builder()
            .status(StatusCode::BAD_GATEWAY)
            .header("Access-Control-Allow-Origin", "*")
            .body(Body::from(format!("Read error: {e}")))
            .unwrap(),
    }
}

pub async fn start_proxy_server() -> Result<u16, String> {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| format!("绑定本地媒体代理端口失败: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("读取代理端口失败: {e}"))?
        .port();

    let app = Router::new().route("/proxy", get(proxy_handler));
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    Ok(port)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_allowed_media_host() {
        assert!(is_allowed_media_host("https://sns-webpic-qc.xhscdn.com/abc.jpg"));
        assert!(is_allowed_media_host("https://v26-web.douyinvod.com/video.mp4"));
        assert!(!is_allowed_media_host("https://example.com/evil.jpg"));
        assert!(!is_allowed_media_host("file:///etc/passwd"));
    }

    #[test]
    fn test_clamp_range_header() {
        assert_eq!(clamp_range_header("bytes=0-"), "bytes=0-2097151");
        assert_eq!(clamp_range_header("bytes=100-"), "bytes=100-2097251");
        assert_eq!(clamp_range_header("bytes=0-1023"), "bytes=0-1023");
    }
}
