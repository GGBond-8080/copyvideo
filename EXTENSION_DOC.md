# 下载视频小助手 - 插件文档

> 版本 0.5.0 | 支持平台：抖音、哔哩哔哩 | 基于 Manifest V3

---

## 目录

- [插件概述](#插件概述)
- [运行原理](#运行原理)
  - [整体架构](#整体架构)
  - [视频检测流程](#视频检测流程)
  - [视频下载流程](#视频下载流程)
  - [平台解析策略](#平台解析策略)
- [使用介绍](#使用介绍)
  - [安装方法](#安装方法)
  - [使用步骤](#使用步骤)
  - [设置页面](#设置页面)
- [技术架构](#技术架构)
  - [项目结构](#项目结构)
  - [消息通信机制](#消息通信机制)
  - [权限说明](#权限说明)
- [总结](#总结)

---

## 插件概述

**下载视频小助手** 是一款 Chrome 浏览器扩展，用于从抖音和哔哩哔哩下载无水印视频。插件采用 React + TypeScript + Vite 技术栈开发，基于 Chrome Manifest V3 规范，通过内容脚本检测页面中的视频信息，再由后台服务调用平台 API 获取直链并完成下载。

**核心特点：**

- 自动识别抖音和 B 站视频页面
- 获取无水印/干净的视频源
- 页面内悬浮按钮 + 弹出窗口双入口下载
- 悬浮按钮可拖动，不遮挡页面内容
- 零配置即可使用，支持自定义 API Key 备用方案

---

## 运行原理

### 整体架构

插件由四个核心模块协作完成视频下载：

```
┌─────────────────────────────────────────────────────────┐
│                    用户浏览的视频页面                       │
│              (抖音 / 哔哩哔哩 网页)                        │
└────────────┬──────────────────────────┬─────────────────┘
             │                          │
     ┌───────▼────────┐        ┌───────▼────────┐
     │   Content       │        │  Content-UI     │
     │   Script        │        │  (React 组件)    │
     │                 │        │                  │
     │ - 提取视频 ID    │        │ - 悬浮下载按钮    │
     │ - 提取标题/封面  │        │ - 状态反馈显示    │
     │ - 解析页面数据   │        │ - 可拖拽定位      │
     └───────┬─────────┘        └───────┬──────────┘
             │                          │
             │  chrome.runtime          │  chrome.runtime
             │  .sendMessage()          │  .sendMessage()
             │                          │
     ┌───────▼──────────────────────────▼──────────┐
     │          Background Service Worker            │
     │                                               │
     │  - 存储各标签页的视频信息 (tabVideos Map)       │
     │  - 调用平台 API 解析视频直链                    │
     │  - 抓取视频二进制数据                           │
     │  - 转换为 base64 Data URL                      │
     │  - 调用 chrome.downloads 保存文件              │
     └───────────────────┬─────────────────────────┘
                         │
              ┌──────────▼──────────┐
              │  chrome.downloads   │
              │   .download()       │
              │                     │
              │  弹出"另存为"对话框   │
              │  用户选择保存位置     │
              └─────────────────────┘
```

**模块职责：**

| 模块 | 职责 | 运行环境 |
|------|------|---------|
| Content Script | 检测视频、提取元数据 | 页面隔离沙箱 |
| Content-UI | 渲染悬浮下载按钮 | Shadow DOM |
| Background | 解析直链、下载视频 | Service Worker |
| Popup | 展示视频信息、触发下载 | 扩展弹出窗口 |

### 视频检测流程

当用户打开抖音或 B 站视频页面时，内容脚本自动执行以下检测：

```
页面加载完成 (document_idle)
    │
    ├─── 延时 1.5~2 秒等待 SPA 渲染完成
    │
    ▼
检查当前页面是否为视频页
    │
    ├── 抖音：URL 匹配 /video/{id} 或 modal_id={id}
    │
    ├── B 站：URL 匹配 /video/BV{xxx}
    │
    ▼ (非视频页则跳过)
提取视频元数据
    │
    ├── 视频 ID ← URL 路径解析
    ├── 标题 ← og:title / 页面元素 / document.title
    ├── 封面 ← og:image meta 标签
    └── 视频源 ← RENDER_DATA / __INITIAL_STATE__
    │
    ▼
发送 VIDEO_DETECTED 消息到 Background
    │
    ▼
Background 存入 tabVideos Map
    │
    ▼
扩展图标显示角标 "1"（蓝色）
```

**SPA 导航监听：** 两个平台均为单页应用，内容脚本通过 `MutationObserver` 监听 DOM 变化，检测 URL 变更后重新执行检测流程（带防抖处理）。

**上下文安全机制：** 所有 `chrome.runtime.sendMessage()` 调用均包裹在安全检查中。当扩展更新/重载导致旧上下文失效时，自动断开 MutationObserver 并清理定时器，避免 `Extension context invalidated` 错误。

### 视频下载流程

用户点击下载按钮后的完整流程：

```
用户点击下载
    │
    ▼
发送 DOWNLOAD_VIDEO 消息 → Background
    │
    ▼
Background 查找当前标签页的视频信息
    │
    ├── 未找到 → 返回错误 "未检测到视频信息"
    │
    ▼ (找到视频信息)
解析视频直链（平台特定策略）
    │
    ├── 失败 → 返回错误 "无法获取下载地址"
    │
    ▼ (获得直链)
使用 fetch() 下载视频二进制数据
    │
    ├── 设置 Referer / Origin / User-Agent 头
    ├── 验证响应 Content-Type (排除 HTML/JSON)
    ├── 验证文件大小 (> 1KB)
    │
    ▼
转换为 base64 Data URL
    │
    ├── ArrayBuffer → Uint8Array → base64 字符串
    ├── 格式: data:video/mp4;base64,{data}
    │
    ▼
调用 chrome.downloads.download()
    │
    ├── 文件名：{标题}.mp4 (特殊字符已清理，最长80字)
    ├── saveAs: true → 弹出另存为对话框
    │
    ▼
下载完成，UI 显示成功状态
```

### 平台解析策略

#### 抖音解析

抖音使用 MSE (Media Source Extensions) 播放视频，页面中没有可直接拦截的 `.mp4` 链接。插件的解析分为多个降级层级：

| 优先级 | 方法 | 说明 |
|--------|------|------|
| 1 | 页面 RENDER_DATA | 内容脚本直接从页面 `<script id="RENDER_DATA">` 中提取视频 URL |
| 2 | 后台请求页面 | Background 重新请求视频页面 HTML，解析 RENDER_DATA |
| 3 | 正则匹配 | 在页面数据中搜索 douyinvod.com 域名的 URL |
| 4 | DeepSeek AI | 调用 AI 接口根据视频 ID 推断下载链接 |

**去水印原理：** 抖音的带水印视频 URL 路径包含 `/playwm/`，将其替换为 `/play/` 即可获得无水印版本。

#### B 站解析

B 站提供公开的视频流 API，解析相对简单：

```
1. 从页面 URL 提取 BVID
   └── /video/BV1xx411c7mD → BV1xx411c7mD

2. 获取 CID（视频分 P 标识）
   ├── 优先从页面 __INITIAL_STATE__ 提取
   └── 备选调用 API: /x/web-interface/view?bvid=xxx

3. 请求视频流地址
   └── API: /x/player/playurl?bvid=xxx&cid=xxx&qn=64&fnval=0
       └── fnval=0 返回 durl 格式（音视频合流的单文件）

4. 从响应中取 durl[0].url 作为下载地址
```

**说明：** B 站的原始视频流本身不含水印，插件直接从 API 获取干净的视频源。

---

## 使用介绍

### 安装方法

1. **构建插件**

   ```bash
   # 安装依赖
   pnpm install

   # 构建生产版本
   pnpm build
   ```

   构建完成后，生成的文件位于 `dist/` 目录。

2. **加载到 Chrome**

   - 打开 Chrome，访问 `chrome://extensions`
   - 开启右上角「开发者模式」
   - 点击「加载已解压的扩展程序」
   - 选择项目的 `dist` 文件夹

3. **固定插件**

   - 点击 Chrome 工具栏的拼图图标
   - 找到「下载视频小助手」，点击固定按钮

### 使用步骤

#### 方式一：通过页面悬浮按钮

1. 打开抖音或 B 站的**视频播放页面**
2. 页面右下角会出现一个蓝色圆形下载按钮 (⬇)
3. 点击按钮，等待视频解析
4. 弹出「另存为」对话框，选择保存位置
5. 按钮变绿 (✅) 表示下载已开始

> 悬浮按钮支持拖拽，可移动到不挡视线的位置。

#### 方式二：通过扩展弹出窗口

1. 打开抖音或 B 站的**视频播放页面**
2. 点击 Chrome 工具栏中的插件图标（图标上会显示蓝色角标 "1"）
3. 弹出窗口中显示视频封面和标题
4. 点击「⬇ 下载无水印视频」按钮
5. 弹出「另存为」对话框，选择保存位置

#### 下载状态说明

| 状态 | 图标 | 颜色 | 含义 |
|------|------|------|------|
| 就绪 | ⬇ | 蓝色 | 可以点击下载 |
| 下载中 | ⏳ | 橙色 | 正在获取视频 |
| 完成 | ✅ | 绿色 | 下载已开始 |
| 失败 | ❌ | 红色 | 下载出错，查看提示信息 |

### 设置页面

点击弹出窗口底部的「⚙ 设置」进入设置页面：

- **DeepSeek API Key**：自定义 AI 解析备用方案的 API 密钥。插件内置了默认 Key，一般情况下无需修改。仅当默认 Key 失效或有自己的 Key 时才需设置。

---

## 技术架构

### 项目结构

```
chrome-extension-boilerplate-react-vite/
├── chrome-extension/           # 扩展核心
│   ├── manifest.ts             # Manifest V3 配置
│   └── src/background/
│       └── index.ts            # Service Worker (下载逻辑)
├── pages/
│   ├── content/                # 内容脚本 (视频检测)
│   │   └── src/matches/
│   │       ├── douyin/index.ts
│   │       └── bilibili/index.ts
│   ├── content-ui/             # 页内 UI (悬浮按钮)
│   │   └── src/matches/
│   │       ├── douyin/
│   │       │   ├── index.tsx   # 懒加载初始化
│   │       │   └── App.tsx     # 下载按钮组件
│   │       └── bilibili/
│   │           ├── index.tsx
│   │           └── App.tsx
│   ├── popup/                  # 弹出窗口
│   │   └── src/Popup.tsx
│   └── options/                # 设置页面
│       └── src/Options.tsx
├── packages/
│   └── shared/                 # 共享工具
│       └── lib/utils/
│           └── init-app-with-shadow.ts  # Shadow DOM 初始化
└── dist/                       # 构建输出 (加载此目录到 Chrome)
```

### 消息通信机制

插件各模块通过 `chrome.runtime.sendMessage` 进行通信：

| 消息类型 | 发送方 | 接收方 | 用途 |
|---------|--------|--------|------|
| `VIDEO_DETECTED` | Content Script | Background | 报告检测到的视频信息 |
| `GET_VIDEO_INFO` | Popup | Background | 获取当前标签页的视频信息 |
| `DOWNLOAD_VIDEO` | Popup / Content-UI | Background | 触发视频下载 |
| `GET_TAB_ID` | Content Script | Background | 获取当前标签页 ID |

### 权限说明

| 权限 | 用途 |
|------|------|
| `storage` | 存储用户的 API Key 设置 |
| `tabs` | 获取当前标签页信息，设置角标 |
| `downloads` | 调用浏览器下载接口保存视频文件 |
| `host_permissions: <all_urls>` | 允许 Background 跨域请求视频源服务器 |

---

## 总结

### 设计优势

1. **架构清晰**：采用 Content Script（检测）→ Background（解析+下载）→ UI（展示+交互）的分层架构，各模块职责明确、解耦良好。

2. **双入口设计**：同时提供页面悬浮按钮和扩展弹出窗口两种下载方式，兼顾便捷性和功能完整性。

3. **多层降级策略**：视频 URL 解析采用 JSON 解析 → 正则匹配 → 页面抓取 → AI 推断的四级降级方案，最大程度保证可用性。

4. **安全防护**：上下文失效检测、MutationObserver 自动清理、Shadow DOM 隔离等机制保证插件不会干扰目标网站的正常运行。

5. **低侵入性**：内容脚本仅在视频页面注入 UI，使用 closed Shadow DOM 避免被网站的反篡改检测发现，权限精简到最少必要集合。

### 技术亮点

- **Manifest V3 兼容**：使用 Service Worker 替代 Background Page，符合 Chrome 最新的扩展规范。
- **base64 Data URL 下载**：绕过了 Service Worker 中 blob URL 不可用的限制，通过 base64 编码实现视频二进制数据的传递。
- **SPA 适配**：通过 MutationObserver 监听 DOM 变化检测路由切换，完美适配抖音和 B 站的单页应用架构。
- **懒加载 UI**：下载按钮只在实际视频页面才注入 DOM，避免在搜索页、首页等非视频页面产生不必要的 DOM 变更。

### 当前局限

1. **大视频文件**：base64 编码会使数据膨胀约 33%，对于超大视频文件可能导致内存占用过高。
2. **B 站画质**：未登录状态下 B 站 API 仅返回较低画质（480P/720P）的视频流。
3. **平台变更**：抖音和 B 站可能随时调整页面结构或 API 接口，需要持续维护适配。
4. **抖音限制**：抖音的反爬机制较强，RENDER_DATA 中不一定总包含视频直链，此时依赖 DeepSeek AI 备用方案。

### 未来方向

- 支持更多视频平台（如小红书、微博等）
- B 站登录态下载高画质视频
- 批量下载支持
- 下载进度显示
- 视频格式/画质选择
