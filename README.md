# XhsDouyinDownloader · 小红书 & 抖音无水印解析下载桌面客户端

支持 **Windows / macOS** 的本地无水印媒体解析与表情包转换桌面工具（内置 FFmpeg，开箱即用，无广告、所有 Cookie 仅保存在使用者本机）。

![License: GPL-3.0](https://img.shields.io/badge/License-GPL--3.0-blue)
![Windows 10 / 11](https://img.shields.io/badge/Windows-10%20%2F%2011%20x64-0078d4)
![macOS](https://img.shields.io/badge/macOS-Apple%20Silicon%20%7C%20Intel-000000)
[![Built with Antigravity](https://img.shields.io/badge/Built%20with-Google%20Antigravity-4285F4)](https://github.com/google-antigravity)

## ✨ 核心特性

- **📕 小红书解析**：支持粘贴整段分享口令或网页链接，自动提取无水印原图（自动转 JPG/PNG）、Live Photo 实况动图 MP4、无水印视频；内置 **📱 扫码登录小红书** 官方弹窗一键获取个人登录态 Cookie
- **🎵 抖音解析**：免 Cookie 支持 `v.douyin.com` / `douyin.com` 分享口令，自动提取无水印短视频、图文合集与实况动图
- **💬 一键全部保存微信 GIF**：将整篇笔记所有实况动图/视频/图片批量转为适配微信规格的 GIF（长边 ≤ 300px，严格 `< 980KB` 自动播放红线，无限循环）
- **✈️ 一键全部保存 Telegram 贴纸**：实况/视频自动转为符合 Telegram 官方规格的 `512px · ≤ 3s · ≤ 256KB` VP9 `.webm`，静态图转为 `512px · ≤ 512KB` `.webp`
- **原生桌面体验**：独立窗口运行、一键读取剪贴板粘贴解析、自定义保存目录、历史解析记录

## 📦 下载安装

前往 **Releases** 页面下载（已内置 FFmpeg，无需额外安装任何运行环境）：

| 文件 | 适用平台与说明 |
|---|---|
| `XhsDouyinDownloader-x.y.z-win64-setup.exe` | Windows 安装程序，默认安装到当前用户，无需管理员权限 |
| `XhsDouyinDownloader-x.y.z-win64-portable.zip` | Windows 绿色便携版，解压双击 `XhsDouyinDownloader.exe` 即可运行 |
| `XhsDouyinDownloader-x.y.z-macos-arm64.dmg` | macOS Apple Silicon（M1/M2/M3/M4 芯片），打开后拖入「应用程序」 |
| `XhsDouyinDownloader-x.y.z-macos-x64.dmg` | macOS Intel 芯片，打开后拖入「应用程序」 |

> **macOS 首次打开提示**：由于开源版未做 Apple 开发者公证，首次打开若提示无法验证开发者或已损坏，请在「系统设置 → 隐私与安全性」点「仍要打开」，或在终端运行一次：
> ```bash
> xattr -dr com.apple.quarantine "/Applications/XhsDouyinDownloader.app"
> ```

## 🛠️ 开发与构建

```bash
npm install
npm start          # 启动桌面窗口
npm test           # 运行单元测试
npm run dist:win   # 构建 Windows 安装包与便携版
```

## ⚠️ 免责声明与许可证

- 本项目仅限个人学习、技术研究与个人合法素材备份使用，请尊重内容原作者版权，严禁用于商业搬运、批量采集或任何违反平台服务条款的行为。
- 扫码登录功能仅在本地打开小红书官方页面由用户自主登录，获取的会话 Cookie 仅保存在使用者本机 `data/store.json`，绝不会上传至任何第三方服务器。
- 本项目使用 [Google Antigravity](https://github.com/google-antigravity) 协作开发，底层依赖 Electron、Node.js 与 FFmpeg（详见 [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt)），以 **[GPL-3.0](LICENSE)** 许可证发布。
