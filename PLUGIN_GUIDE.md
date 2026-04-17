# 下载视频小助手 - 插件技术文档

> 版本 0.5.0 | Chrome Manifest V3 | React 19 + TypeScript + Vite

---

## 一、项目概述

**下载视频小助手** 是一款 Chrome 浏览器扩展，支持从**抖音**和**哔哩哔哩**下载无水印视频。基于 Manifest V3 规范开发，采用 Turbo monorepo + pnpm 管理多包项目。

### 核心能力

| 功能 | 说明 |
|------|------|
| 自动识别 | 打开抖音/B站视频页面后自动检测视频信息 |
| 一键下载 | 通过弹窗面板或页面悬浮按钮触发下载 |
| 分享链接下载 | 粘贴抖音/B站分享文本，自动提取链接并下载 |
| 去水印 | 抖音视频自动获取无水印源地址 |
| H.264 优先 | 优先下载 H.264 编码视频，兼容 Windows 自带播放器 |

---

## 二、项目目录结构

```
chrome-extension-boilerplate-react-vite/
├── chrome-extension/                  # 扩展核心
│   ├── manifest.ts                    # 清单文件（构建时生成 manifest.json）
│   ├── src/background/index.ts        # Service Worker（核心逻辑，~1200行）
│   └── public/                        # 静态资源（图标、CSS）
│
├── pages/                             # 各页面模块
│   ├── popup/src/Popup.tsx            # 弹窗面板 UI
│   ├── options/src/Options.tsx        # 设置页面
│   ├── content/src/matches/           # 内容脚本（视频检测）
│   │   ├── douyin/index.ts            #   抖音 - 隔离世界脚本
│   │   ├── douyin_main/index.ts       #   抖音 - 主世界拦截器
│   │   └── bilibili/index.ts          #   B站 - 视频检测
│   └── content-ui/src/matches/        # 页面内悬浮按钮（React + Shadow DOM）
│       ├── douyin/App.tsx             #   抖音悬浮下载按钮
│       └── bilibili/App.tsx           #   B站悬浮下载按钮
│
├── packages/                          # 共享包
│   ├── shared/                        # 通用类型、组件、工具
│   ├── storage/                       # Chrome 存储 API 封装
│   ├── ui/                            # UI 组件库
│   ├── env/                           # 环境变量管理
│   ├── hmr/                           # 热更新插件
│   ├── i18n/                          # 国际化
│   ├── vite-config/                   # 共享 Vite 配置
│   ├── tailwind-config/               # 共享 Tailwind 配置
│   └── zipper/                        # 打包发布工具
│
├── dist/                              # 构建产物（加载到 Chrome 的目录）
├── turbo.json                         # Turbo 构建配置
├── pnpm-workspace.yaml                # pnpm 工作区配置
└── package.json                       # 根 package.json
```

---

## 三、技术架构

### 3.1 整体架构图

```
┌─────────────────────────────────────────────────────────┐
│                    Chrome 浏览器                         │
│                                                         │
│  ┌──────────┐  ┌──────────┐  ┌───────────────────────┐ │
│  │ 弹窗面板  │  │ 设置页面  │  │   Service Worker      │ │
│  │ (Popup)  │  │(Options) │  │   (Background)        │ │
│  │ React UI │  │ React UI │  │                       │ │
│  └────┬─────┘  └──────────┘  │  · 下载调度            │ │
│       │                      │  · 网络请求监听         │ │
│       │  chrome.runtime      │  · Referer 头注入      │ │
│       │  .sendMessage()      │  · B站 API 调用        │ │
│       ├─────────────────────>│  · 视频URL解析         │ │
│       │                      └───────────┬───────────┘ │
│       │                                  │              │
│  ┌────┴──────────────────────────────────┴───────────┐ │
│  │              视频网站页面（抖音/B站）                │ │
│  │                                                    │ │
│  │  ┌─────────────────┐  ┌──────────────────────┐    │ │
│  │  │ 主世界脚本       │  │ 隔离世界脚本          │    │ │
│  │  │ (MAIN world)    │  │ (Isolated world)     │    │ │
│  │  │                 │  │                      │    │ │
│  │  │ · 拦截 fetch    │  │ · 提取视频ID         │    │ │
│  │  │ · 拦截 XHR      │──│ · 提取标题/封面       │    │ │
│  │  │ · 读取页面数据   │  │ · 发送检测消息        │    │ │
│  │  │ · 调用抖音API   │  │ · 响应URL查询        │    │ │
│  │  └─────────────────┘  └──────────────────────┘    │ │
│  │                                                    │ │
│  │  ┌──────────────────────────────────────────┐     │ │
│  │  │ 悬浮下载按钮 (Content-UI, Shadow DOM)     │     │ │
│  │  │ React 组件，可拖拽，状态反馈               │     │ │
│  │  └──────────────────────────────────────────┘     │ │
│  └────────────────────────────────────────────────────┘ │
└─────────────────────────────────────────────────────────┘
```

### 3.2 五类脚本的职责

| 脚本 | 运行环境 | 注入时机 | 核心职责 |
|------|---------|---------|---------|
| **Background (Service Worker)** | 扩展后台 | 扩展启动时 | 下载调度、网络监听、API 调用、Referer 注入 |
| **Douyin MAIN-world** | 页面主世界 | `document_start` | 拦截 fetch/XHR、读取 `_ROUTER_DATA`、调用抖音 API |
| **Douyin Isolated-world** | 隔离世界 | `document_idle` | 提取视频 ID/标题/封面、发送 `VIDEO_DETECTED` 消息 |
| **Content-UI** | Shadow DOM | 页面加载后 | 渲染悬浮下载按钮、展示下载状态 |
| **Popup** | 扩展弹窗 | 用户点击图标 | 展示视频信息、触发下载、分享链接输入 |

### 3.3 为什么需要两个内容脚本？

Chrome 扩展的内容脚本默认运行在**隔离世界 (Isolated World)**，无法访问页面 JS 变量（如 `window._ROUTER_DATA`）。而抖音的视频数据就存储在这些变量中。

因此我们需要：
- **MAIN-world 脚本**：在 `document_start` 注入，能拦截 `fetch`/`XHR` 并读取页面全局变量
- **Isolated-world 脚本**：拥有 `chrome.runtime` API 权限，负责与 Background 通信

两者通过 `window.postMessage` + DOM 属性 (`dataset.__dyhCaptured`) 桥接数据。

---

## 四、核心下载流程

### 4.1 自动检测 + 下载流程

```
用户打开抖音视频页面
        │
        ▼
[MAIN-world 脚本] ─── 在页面JS加载前拦截 fetch/XHR
        │                   │
        │              拦截到 API 响应（含 play_addr_h264）
        │                   │
        │              通过 postMessage + DOM 属性传递给隔离世界
        │
        ▼
[Isolated-world 脚本]
        │
        ├── 从 URL 提取视频 ID
        ├── 从 DOM 提取标题、封面
        ├── 从 MAIN-world 桥接获取视频 URL
        │
        └── 发送 VIDEO_DETECTED 消息 ──→ [Background]
                                              │
                                         存储视频信息
                                         设置角标 "1"
                                              │
用户点击弹窗/悬浮按钮 ──→ 发送 DOWNLOAD_VIDEO ──→ │
                                              │
                                              ▼
                                    resolveDouyinUrl()
                                    （4级优先级链）
                                              │
                                              ▼
                                    downloadViaBase64()
                                    （抖音：fetch+base64）
                                              │
                                              ▼
                                    chrome.downloads.download()
                                    （弹出另存为对话框）
```

### 4.2 抖音视频 URL 解析优先级

由于抖音频繁更换页面结构和 API，插件采用**4级降级策略**获取视频下载地址：

| 优先级 | 来源 | 编码 | 说明 |
|--------|------|------|------|
| 1 | 内容脚本 URL | H.264 | 从 MAIN-world 拦截的 API 响应中提取 `play_addr_h264` |
| 2 | chrome.scripting 注入 | H.264 | 直接读取页面全局变量 `_ROUTER_DATA`、`__pace_f` 等 |
| 3 | 主动 API 请求 | H.264 | 注入脚本调用 `/aweme/v1/web/aweme/detail/` API |
| 4 | webRequest 捕获 | 可能是 HEVC | 从网络层捕获浏览器实际加载的 CDN URL（最后手段） |

### 4.3 H.264 优先策略

抖音默认播放 HEVC (H.265) 编码视频，Windows 自带播放器无法播放（需付费安装编解码器）。插件在所有环节强制优先 H.264：

```typescript
// 搜索优先级（所有 findPlayUrl / findVideoUrl 函数统一）
const 搜索顺序 = [
  'play_addr_h264',   // 1. 明确 H.264
  'h264_play_addr',   // 2. 备用命名
  'download_addr',    // 3. 下载地址（通常 H.264）
  'play_addr_lowbr',  // 4. 低码率 H.264
  'play_addr',        // 5. 默认（可能是 HEVC，最后才用）
];
```

### 4.4 B站下载流程

B站流程相对简单，直接调用公开 API：

```
提取 BVID ──→ 获取 CID ──→ 获取播放地址 ──→ 直接下载
    │              │              │
    │    /x/web-interface/view    │
    │    ?bvid=BVxxxxxx     /x/player/playurl
    │                       ?bvid=&cid=&qn=64
    │                       &fnval=0&platform=html5
    │
    └─ 从 URL 路径 /video/BVxxxxxx 中正则提取
```

> 注意：未登录状态最高画质为 720P，登录后可获取更高画质。

---

## 五、关键技术细节

### 5.1 Referer 头注入

CDN 服务器会验证 Referer 头，直接下载会被 403 拒绝。插件通过 `declarativeNetRequest` 规则注入 Referer：

```typescript
// 仅对扩展自身发起的请求注入（tabIds: [-1]）
// 不影响页面正常请求
规则1: douyinvod.com → Referer: https://www.douyin.com/
规则2: bytecdntp.com → Referer: https://www.douyin.com/
规则3: bilivideo.com → Referer: https://www.bilibili.com/
规则4: bilivideo.cn  → Referer: https://www.bilibili.com/
```

### 5.2 webRequest 网络监听

监听抖音 CDN 域名的所有请求，捕获视频 URL：

```
监听域名: *.douyinvod.com, *.bytecdntp.com
请求类型: media（<video>直接加载）、xmlhttprequest（MSE分片）、other

过滤规则:
  ✗ 跳过 MSE 分片: /media-video/, /media-audio/, /media-init/
  ✗ 跳过字幕: /subtitle/, .vtt, .srt
  ✗ 跳过图片: .png, .jpg, .gif, .webp
  ✗ 跳过清单: .m3u8
  ✓ 放行视频路径: /video/tos/（抖音新版CDN路径）
```

URL 评分系统用于在多个候选 URL 中选择最佳：

| 信号 | 分数 | 说明 |
|------|------|------|
| `type=media` | +50 | `<video>` 元素直接加载，通常是完整文件 |
| `/play/` 路径 | +10 | 无水印播放地址 |
| `/video/tos/` 路径 | +8 | 抖音新版 CDN 视频路径 |
| `.mp4` 扩展名 | +5 | 明确的 MP4 文件 |
| H.264 (avc1) | +3 | 兼容性好 |
| HEVC (hvc1) | -5 | Windows 不兼容 |
| `/media-video/` | -15 | MSE 视频分片（无音频） |
| `/playwm/` | -20 | 有水印版本 |

### 5.3 MSE 分片识别

抖音使用 MSE (Media Source Extensions) 播放视频，将音视频分成独立分片传输。下载单个分片会导致：
- 视频分片 → 有画面无声音
- 音频分片 → 有声音无画面

插件在**所有环节**拒绝 MSE 分片 URL，包括：
- `isObviouslyNotVideo()` 过滤
- `isMseSegment()` 检查
- webRequest 捕获、轮询循环、等待函数

识别模式：路径中包含 `/media-video`、`/media-audio`、`/media-init`

### 5.4 下载方式

| 方式 | 适用场景 | 原理 |
|------|---------|------|
| **downloadViaBase64** | 抖音（主要） | `fetch()` 全量下载 → 验证 → 转 base64 Data URL → `chrome.downloads` |
| **downloadDirect** | B站（主要） | 直接传 CDN URL 给 `chrome.downloads`（浏览器自身网络栈下载） |

抖音使用 base64 方式的原因：
- CDN Token 过期极快，直接下载可能中途失效
- Service Worker 中 `fetch()` 可以自定义 Referer（通过 declarativeNetRequest）
- 可以在下载前验证内容（Content-Type、文件大小、MP4 魔数）

下载验证清单：
- [x] HTTP 状态码 200/206
- [x] Content-Type 为 video/* 或 application/octet-stream
- [x] 文件大小 > 1MB（抖音）/ > 5KB（通用）
- [x] MP4 ftyp 魔数检查（字节 4-7 为 `0x66 0x74 0x79 0x70`）

### 5.5 Shadow DOM 悬浮按钮

页面内的悬浮下载按钮使用 Shadow DOM 隔离：

```
优势:
├── CSS 不会与页面样式冲突
├── 页面 JS 无法检测或移除按钮
├── 不触发抖音/B站的反篡改检测
└── React 组件完整运行在 Shadow DOM 内

特性:
├── 可拖拽（记录拖拽状态，防止误点击）
├── 状态图标：⬇ 就绪 | ⏳ 下载中 | ✅ 完成 | ❌ 失败
└── 自动贴边（始终在视口范围内）
```

---

## 六、消息通信协议

### 6.1 消息类型一览

| 消息类型 | 发送方 | 接收方 | 用途 |
|---------|--------|--------|------|
| `VIDEO_DETECTED` | 内容脚本 | Background | 通知检测到视频，附带元数据 |
| `GET_VIDEO_INFO` | Popup | Background | 查询当前标签页的视频信息 |
| `DOWNLOAD_VIDEO` | Popup / Content-UI | Background | 触发下载 |
| `DOWNLOAD_FROM_URL` | Popup | Background | 从分享链接下载 |
| `GET_FRESH_URL` | Background | 内容脚本 | 请求最新的视频 URL |
| `GET_TAB_ID` | Popup | Background | 获取当前标签页 ID |
| `DOWNLOAD_COMPLETE` | Background | Content-UI | 通知下载完成 |

### 6.2 MAIN-world ↔ Isolated-world 桥接

```
MAIN-world                          Isolated-world
    │                                     │
    │  window.postMessage()               │
    ├────────────────────────────────────>│
    │  { __dyh: true,                     │  监听 'message' 事件
    │    kind: 'aweme_detail',            │  过滤 __dyh 标记
    │    videoId, url, title }            │
    │                                     │
    │  document.documentElement           │
    │  .dataset.__dyhCaptured = JSON      │  readDomCaptures()
    ├────────────────────────────────────>│  读取 DOM 属性
    │  (解决时序问题：MAIN 在                │  （document_idle 时
    │   document_start 捕获数据，           │   MAIN 已执行完毕）
    │   Isolated 在 document_idle 读取)    │
    │                                     │
    │  kind: 'router_data_request'        │
    │<────────────────────────────────────┤  请求 _ROUTER_DATA
    │                                     │
    │  kind: 'router_data_response'       │
    ├────────────────────────────────────>│
    │                                     │
    │  kind: 'fetch_aweme_detail'         │
    │<────────────────────────────────────┤  请求主动调用 API
```

---

## 七、开发指南

### 7.1 环境准备

```bash
# 要求
Node.js >= 22.15.1
pnpm 10.x

# 安装依赖
pnpm install

# 开发模式（热更新）
pnpm dev

# 生产构建
pnpm build

# 打包 zip
pnpm zip
```

### 7.2 加载扩展到 Chrome

1. 打开 `chrome://extensions/`
2. 开启右上角「开发者模式」
3. 点击「加载已解压的扩展程序」
4. 选择项目根目录下的 `dist/` 文件夹
5. 修改代码后，点击扩展卡片上的刷新图标重新加载

### 7.3 构建产物

```
dist/
├── manifest.json                    # 清单文件
├── background.js                    # Service Worker
├── popup/index.html + assets/       # 弹窗面板
├── options/index.html + assets/     # 设置页面
├── content/
│   ├── douyin.iife.js               # 抖音隔离世界脚本
│   ├── douyin_main.iife.js          # 抖音主世界拦截器
│   └── bilibili.iife.js             # B站内容脚本
├── content-ui/
│   ├── douyin.iife.js               # 抖音悬浮按钮
│   └── bilibili.iife.js             # B站悬浮按钮
└── icon-34.png / icon-128.png       # 扩展图标
```

### 7.4 调试技巧

| 调试目标 | 方法 |
|---------|------|
| Background (Service Worker) | `chrome://extensions/` → 点击 "Service Worker" 链接打开 DevTools |
| 内容脚本 | 在视频页面 F12 → Console，过滤 `[下载助手]` |
| Popup | 右键扩展图标 → 审查弹出内容 |
| 网络请求 | Background DevTools → Network 标签 |
| 消息通信 | Background DevTools → Console，观察 `[下载助手]` 日志 |

所有日志均带 `[下载助手]` 前缀，可在控制台快速过滤。

### 7.5 常见日志含义

```
webRequest CAPTURE tab=xxx score=8 url=...
  → 成功捕获了一个视频 CDN URL，分数越高越可能是完整视频

webRequest SKIP (non-video path): ...
  → URL 被识别为非视频资源（字幕、MSE分片等），已跳过

poll iter=N: content-script response: url=(none)
  → 第 N 次轮询内容脚本，尚未获取到视频 URL

resolveDouyinUrl → using URL from proactive API fetch: ...
  → 通过主动调用抖音 API 获取到了视频地址（H.264）

resolveDouyinUrl → using webRequest URL (may be HEVC): ...
  → 所有优先方法失败，使用网络层捕获的 URL（可能是 HEVC 编码）

handleDownload FAIL: no URL
  → 所有方法均未能获取可用的视频下载地址
```

---

## 八、已知限制

| 限制 | 说明 |
|------|------|
| 大文件内存占用 | base64 编码导致约 33% 额外内存开销 |
| B站画质限制 | 未登录状态最高 720P |
| 平台变动 | 抖音/B站可能随时更改页面结构或 API，需要持续维护 |
| HEVC 降级 | 当所有 H.264 源不可用时，会降级到 HEVC（Windows 需额外安装编解码器） |
| SPA 导航 | 抖音为单页应用，视频切换时依赖 history API 钩子检测 |

---

## 九、扩展权限说明

| 权限 | 用途 |
|------|------|
| `storage` | 保存用户设置 |
| `tabs` | 获取标签页信息、设置角标 |
| `downloads` | 触发浏览器下载 |
| `declarativeNetRequest` | 为 CDN 请求注入 Referer 头 |
| `webRequest` | 监听网络请求，捕获视频 CDN URL |
| `scripting` | 向页面注入脚本（读取页面数据、调用 API） |
| `<all_urls>` | 跨域视频下载所需 |
