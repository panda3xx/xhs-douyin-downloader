# 小红书 & 抖音无水印解析下载（v2.0 · Rust + Tauri 2）

跨平台桌面客户端（Windows / macOS），基于 **Rust + Tauri 2** 原生重写，支持无水印解析下载小红书与抖音作品，并内置 FFmpeg 一键转为微信 GIF 与 Telegram 贴纸格式。

## 功能

- **小红书解析**：无水印原图（自动转 JPG/PNG 或保留原格式）、Live Photo 实况视频、无水印视频；内置官方登录窗口扫码获取本机 Cookie，仅存本地，不上传。
- **抖音解析**：免 Cookie 解析无水印视频、图文图集与 Live 实况。
- **微信 GIF 批量导出**：自适应压缩至长边 `≤ 300px`、体积严格 `≤ 980 KB`（满足微信 `< 1 MB` 自动播放要求）。
- **Telegram 贴纸批量导出**：视频/实况转 `512px`、`≤ 3s`、`≤ 256 KB` VP9 `.webm`；静态图转 `512px`、`≤ 512 KB` `.webp`。
- **界面**：浅色 / 深色双主题切换，本地历史记录回溯。

## 安装包下载

前往 [Releases](https://github.com/panda3xx/xhs-douyin-downloader/releases) 下载：

- **Windows (x64)**：NSIS 安装包（`.exe`）或绿色便携包（`.zip`）
- **macOS**：Apple Silicon (`arm64`) / Intel (`x64`) `.dmg`

> macOS 首次打开若提示无法验证开发者，在终端执行一次：
> ```bash
> xattr -dr com.apple.quarantine "/Applications/XhsDouyinDownloader.app"
> ```

## 本地构建

依赖：Rust stable、`cargo-tauri` v2、FFmpeg（放入 `src-tauri/bin/`）。

```bash
cd src-tauri
cargo tauri icon ../build/icon.png
cargo test
cargo tauri build
```

## 开源协议与致谢

- 主程序采用 [GPL-3.0](LICENSE) 协议开源。
- 第三方组件（FFmpeg 等）声明见 [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt)。
- 本项目仅供个人学习与资料整理，请遵守目标平台用户协议与版权规范。
