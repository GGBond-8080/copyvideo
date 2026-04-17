<div align="center">

<img src="chrome-extension/public/icon.svg" width="128" alt="下载视频小助手 logo">

# 下载视频小助手

**一键下载哔哩哔哩 / 抖音视频，无水印、零配置、开源免费**

[![Chrome MV3](https://img.shields.io/badge/Chrome-MV3-4285F4?logo=googlechrome&logoColor=white)](https://developer.chrome.com/docs/extensions/)
[![React 19](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)](https://react.dev)
[![TypeScript 5](https://img.shields.io/badge/TypeScript-5-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![Vite 6](https://img.shields.io/badge/Vite-6-646CFF?logo=vite&logoColor=white)](https://vitejs.dev)
[![License MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
[![Release](https://img.shields.io/github/v/release/GGBond-8080/copyvideo?logo=github&color=brightgreen)](../../releases/latest)

**[📥 立即下载](../../releases/latest) · [📖 使用教程](./PLUGIN_GUIDE.md) · [🐛 反馈问题](../../issues)**

</div>

---

## ✨ 核心特性

| | |
|---|---|
| 🎬 **两大平台全覆盖** | 哔哩哔哩 / 抖音视频一键下载，输出单文件 MP4 |
| 💧 **真正无水印** | 哔哩哔哩直取 DASH 无水印流；抖音优先 H.264（避开 Windows 无法解码的 HEVC） |
| 🔍 **自动识别** | 打开视频页，悬浮菜单自动出现，**绿点** = 已识别 |
| 🔗 **分享链接直解** | B 站短链（b23.tv）、抖音 v.douyin.com，粘贴即下 |
| 🔒 **本地处理** | 视频合成/重封装全在你浏览器完成，**不走第三方服务器** |
| 💯 **完全开源** | 源码、签名脚本、构建流程全部公开，MIT 协议 |

---

## 📸 截图

### 哔哩哔哩视频页，右下角悬浮菜单自动出现

<p align="center">
  <img src="docs/screenshots/01-bilibili-overview.png" width="820" alt="在哔哩哔哩视频页自动识别">
</p>

### 悬浮菜单特写：拖拽手柄 · 粘贴链接 · 下载（绿点 = 已识别到视频）

<p align="center">
  <img src="docs/screenshots/02-sidebar-menu.png" width="280" alt="悬浮菜单特写">
</p>

### 工具栏弹窗：也能直接粘贴链接下载

<p align="center">
  <img src="docs/screenshots/03-popup.png" width="360" alt="工具栏弹窗">
</p>

### 选项页

<p align="center">
  <img src="docs/screenshots/04-options.png" width="680" alt="选项页">
</p>

---

## 🚀 快速安装

### 方式 1：CRX 拖入（推荐，30 秒）

1. 到 [Releases 页面](../../releases/latest) 下载 `copyvideo-v*.crx`
2. Chrome 地址栏输入 `chrome://extensions/`
3. 右上角开启 **开发者模式**
4. 把下载的 `.crx` **拖到页面上** → 确认安装 ✅

<details>
<summary><b>方式 2：ZIP 解压加载</b></summary>

1. Release 页下载 `copyvideo-v*.zip`，解压到任意文件夹
2. `chrome://extensions/` → 开启「开发者模式」
3. 点「**加载已解压的扩展程序**」→ 选解压出来的文件夹

</details>

<details>
<summary><b>方式 3：从源码构建</b></summary>

```bash
git clone https://github.com/GGBond-8080/copyvideo.git
cd copyvideo
pnpm install        # 需要 pnpm 10+ / Node 22+
pnpm build          # 产物在 dist/
# 然后按方式 2 加载 dist/ 目录
```

</details>

---

## 💡 使用方法

1. 打开哔哩哔哩（`bilibili.com/video/*`）或抖音（`douyin.com`）的视频页
2. **右下角**会出现悬浮菜单，自动识别当前视频
3. 点击 **⬇️ 下载按钮** → 选保存位置 → 完成

也可以：点菜单中间的 **🔗 链接按钮**，粘贴 B 站 / 抖音分享链接直接下载。

---

## 🧱 架构概览

```
chrome-extension/                 Service Worker + Offscreen Document
├─ src/background/
│  ├─ index.ts                    下载管线 + playurl 解析 + Referer 注入
│  └─ mp4-remux.ts                DASH fMP4 → 单文件 MP4 合成器
└─ public/offscreen.html          为 SW 生成 blob: URL（SW 没 createObjectURL）

pages/
├─ content/src/matches/           各站点 content-script 入口
│  ├─ bilibili/                   提取 bvid/cid → 发给 background
│  ├─ douyin/                     DOM 检测 + MAIN-world 桥接
│  └─ douyin_main/                MAIN world hook fetch/XHR（document_start）
├─ content-ui/src/                Shadow DOM 悬浮菜单（React）
│  └─ SideMenu.tsx                拖拽 / 粘贴 / 下载 三按钮面板
├─ popup/                         工具栏弹窗
└─ options/                       选项页

bash-scripts/
├─ pack-crx.mjs                   Chrome --pack-extension 签名打包
├─ render-icon.mjs                SVG → PNG 图标生成
└─ capture-screenshots.mjs        自动截图（Puppeteer + Chrome for Testing）
```

详见 [`EXTENSION_DOC.md`](./EXTENSION_DOC.md) 和 [`PLUGIN_GUIDE.md`](./PLUGIN_GUIDE.md)。

---

## 🔧 开发

```bash
pnpm install
pnpm dev              # 带热更新，dist/ 实时刷新
pnpm build            # 生产构建
pnpm zip              # 打 ZIP 包
pnpm pack:crx         # 打 CRX 签名包（首次生成私钥到 .keys/）
```

---

## ❓ FAQ

<details>
<summary><b>为什么是无水印？</b></summary>

哔哩哔哩的 `playurl` API 在 `fnval=16` 参数下返回 DASH 流（视频/音频分轨），这个流本身就不包含 "用户名 bilibili" 那种 durl 格式的水印。插件本地做 fMP4 remux 合并成单文件 MP4，产物干净。

抖音走 `aweme/detail` API 拿 `play_addr_h264` 或 `download_addr`，这两个优先级高于默认的 `play_addr`（后者常是 HEVC/H.265，Windows 需要付费解码器）。
</details>

<details>
<summary><b>播放器上的水印为什么没去掉？</b></summary>

你在 B 站网页上看到的"用户名 bilibili"角标是服务端烘焙进 1080P 变体流里的，不是 DOM overlay。本插件关注的是**下载文件无水印**，不处理页面端显示。
</details>

<details>
<summary><b>会不会偷我信息？</b></summary>

扩展只请求必要权限（`storage` / `downloads` / `declarativeNetRequest` / `webRequest` / `scripting` / `offscreen`），全部下载逻辑在本地完成，不会把你的视频/Cookie/账号信息发给任何第三方服务器。源码完全开源，欢迎审计。
</details>

<details>
<summary><b>会支持 YouTube / Twitter / X 吗？</b></summary>

不会。这些平台已经有很多成熟方案（yt-dlp 等），本插件专注国内两大平台的**无水印**场景。
</details>

---

## 🤝 鸣谢

工程脚手架基于 [@Jonghakseo/chrome-extension-boilerplate-react-vite](https://github.com/Jonghakseo/chrome-extension-boilerplate-react-vite)，感谢开源工作。

---

## 📄 License

[MIT](./LICENSE) — 个人学习研究用，下载的视频请遵守平台协议和原作者版权。
