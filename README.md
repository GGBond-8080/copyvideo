# 下载视频小助手（copyvideo）

一个从 **哔哩哔哩** 和 **抖音** 下载**无水印**视频的 Chrome 扩展（Manifest V3）。

![Platform: Chrome MV3](https://img.shields.io/badge/Chrome-MV3-4285F4?style=flat-square&logo=googlechrome&logoColor=white)
![React](https://img.shields.io/badge/React-19-61DAFB?style=flat-square&logo=react&logoColor=black)
![TypeScript](https://img.shields.io/badge/TypeScript-5-3178C6?style=flat-square&logo=typescript&logoColor=white)
![Vite](https://img.shields.io/badge/Vite-6-646CFF?style=flat-square&logo=vite&logoColor=white)

---

## 功能

- **哔哩哔哩**：读取 `bvid` + `cid`，调 B 站 `playurl` API 拉取 **DASH 无水印流**，本地 remux 成 fMP4 → 单文件 `.mp4`，Windows 原生可播。
- **抖音**：MAIN-world hook `fetch` / `XMLHttpRequest` 拦截 `aweme/detail` 响应，优先取 `play_addr_h264` / `download_addr` 的 **H.264 无水印**地址；兜底从 `window._ROUTER_DATA` 读取。
- **悬浮窗**：右下角常驻小面板，自动识别当前页视频，一键下载；支持粘贴分享链接下载。
- **正确的 Referer**：CDN 强校验 Referer，扩展通过 `declarativeNetRequest` session 规则仅对自己发起的请求注入，完全不影响页面本身。

## 安装

### 方式 1：CRX 签名包（推荐）

1. 下载最新 [Release](../../releases) 里的 `.crx` 文件
2. 打开 `chrome://extensions/`
3. 右上角开启「**开发者模式**」
4. 把 `.crx` 文件**拖入**页面 → 确认安装

### 方式 2：ZIP 解压加载

1. 下载 Release 里的 `.zip`，解压到一个文件夹
2. `chrome://extensions/` → 开启「开发者模式」
3. 点「**加载已解压的扩展程序**」→ 选那个解压出来的文件夹

### 方式 3：从源码构建

```bash
git clone https://github.com/GGBond-8080/copyvideo.git
cd copyvideo
pnpm install
pnpm build            # 产物在 dist/
# 然后走方式 2 加载 dist/ 目录
```

## 用法

打开 B 站视频页 (`bilibili.com/video/BV...`) 或抖音 (`douyin.com`)，右下角会出现悬浮菜单：

| 按钮 | 作用 |
|---|---|
| 下载 | 下载当前识别到的视频（绿点=已识别） |
| 链接 | 打开输入框，粘贴分享链接下载 |
| 拖柄 | 长按拖动悬浮窗位置 |

## 目录结构

```
chrome-extension/                MV3 清单 + Service Worker + offscreen
  src/background/                下载管线、playurl 解析、fMP4 remux
pages/
  content/src/matches/           内容脚本（每个站点一个入口）
    bilibili/                    B 站：提取 bvid/cid
    douyin/                      抖音：DOM 检测 + 消息桥
    douyin_main/                 MAIN world 的 fetch/XHR hook
  content-ui/src/                悬浮窗 UI（Shadow DOM + React）
    SideMenu.tsx                 三按钮悬浮菜单 + 粘贴面板
  popup/ options/                扩展弹窗 / 选项页
packages/
  storage/lib/impl/video-storage.ts    识别到的视频状态
bash-scripts/
  pack-crx.mjs                   CRX v3 打包（用 Chrome 的 --pack-extension）
  render-icon.mjs                SVG → PNG 图标生成
```

## 技术要点

所有设计决策详见 [`EXTENSION_DOC.md`](./EXTENSION_DOC.md) 和 [`PLUGIN_GUIDE.md`](./PLUGIN_GUIDE.md)。几个关键：

- **MV3 Service Worker 下载大文件**：无 `URL.createObjectURL`，改用 offscreen document 生成 blob URL。
- **B 站 DASH remux**：fMP4 `[ftyp][moov][sidx][moof+mdat]...` → 合并视频 moov + 音频 trak，修正 track_id / mvex，跳过 sidx。
- **抖音 MAIN world 桥接**：用 DOM `dataset` 属性桥接，消除 `postMessage` 时序竞争。
- **Referer 注入**：`declarativeNetRequest` session 规则 + `tabIds:[-1]`，确保只影响扩展自身 fetch，不碰页面。

## 从源码打包 CRX

```bash
pnpm pack:crx        # 构建 + 用 .keys/extension.pem 签名
```

首次运行会自动生成私钥到 `.keys/extension.pem`（已 gitignore）。**务必备份**这个文件，后续版本升级必须用同一把 key 签名，否则 Chrome 会当作不同扩展。

## 鸣谢

模板基于 [@Jonghakseo/chrome-extension-boilerplate-react-vite](https://github.com/Jonghakseo/chrome-extension-boilerplate-react-vite)。

## License

MIT — see [LICENSE](./LICENSE).
