/* eslint-disable func-style -- helpers reference each other; keep hoisting */
/**
 * Bilibili content script
 *
 * Extract bvid + cid from page. Background uses Bilibili's playurl API
 * to get a direct video download URL.
 */

interface VideoInfo {
  platform: 'bilibili';
  videoId: string;
  title: string;
  thumbnail: string;
  bvid?: string;
  cid?: number;
  pageUrl: string;
}

// ==================== Extension context guard ====================

function isContextValid(): boolean {
  try {
    return !!chrome.runtime?.id;
  } catch {
    return false;
  }
}

function safeSendMessage(msg: unknown): void {
  if (!isContextValid()) {
    cleanup();
    return;
  }
  try {
    chrome.runtime.sendMessage(msg).catch(() => cleanup());
  } catch {
    cleanup();
  }
}

let observer: MutationObserver | null = null;

function cleanup() {
  if (observer) {
    observer.disconnect();
    observer = null;
  }
}

// ==================== Extraction ====================

function extractBvid(): string | null {
  const m = location.pathname.match(/\/video\/(BV[\w]+)/i);
  return m ? m[1] : null;
}

function extractTitle(): string {
  const og = document.querySelector('meta[property="og:title"]') as HTMLMetaElement | null;
  if (og?.content) return og.content;
  return document.title.replace(/_哔哩哔哩.*$/, '').replace(/_bilibili.*$/i, '') || 'Bilibili视频';
}

function extractThumbnail(): string {
  let t = (document.querySelector('meta[property="og:image"]') as HTMLMetaElement | null)?.content || '';
  if (t.startsWith('//')) t = 'https:' + t;
  return t;
}

function extractFromInitialState(): { bvid?: string; cid?: number; title?: string; pic?: string } {
  try {
    const scripts = document.querySelectorAll('script:not([src])');
    for (const s of scripts) {
      const t = s.textContent || '';
      if (!t.includes('__INITIAL_STATE__')) continue;
      const m = t.match(/window\.__INITIAL_STATE__\s*=\s*(\{[\s\S]*?\});\s*(?:\(function|\s*$|window\.)/);
      if (!m) continue;
      const data = JSON.parse(m[1]);
      const vd = data.videoData || data.videoInfo;
      if (vd) {
        return {
          bvid: vd.bvid,
          cid: vd.cid || vd.pages?.[0]?.cid,
          title: vd.title,
          pic: vd.pic,
        };
      }
    }
  } catch {
    /* ignore */
  }
  return {};
}

// ==================== Detection ====================

function detectAndSend() {
  if (!isContextValid()) {
    cleanup();
    return;
  }

  if (!location.pathname.startsWith('/video/')) return;

  const bvid = extractBvid();
  if (!bvid) return;

  const state = extractFromInitialState();

  let thumbnail = state.pic || extractThumbnail();
  if (thumbnail.startsWith('//')) thumbnail = 'https:' + thumbnail;

  const info: VideoInfo = {
    platform: 'bilibili',
    videoId: state.bvid || bvid,
    title: state.title || extractTitle(),
    thumbnail,
    bvid: state.bvid || bvid,
    cid: state.cid,
    pageUrl: location.href,
  };

  console.log('[下载助手] Bilibili video detected:', info.title, 'bvid:', info.bvid, 'cid:', info.cid);
  safeSendMessage({ type: 'VIDEO_DETECTED', data: info });
}

// ==================== Init ====================

setTimeout(detectAndSend, 1500);

let lastUrl = location.href;
let navTimer: ReturnType<typeof setTimeout> | null = null;

observer = new MutationObserver(() => {
  if (location.href !== lastUrl) {
    lastUrl = location.href;
    if (navTimer) clearTimeout(navTimer);
    navTimer = setTimeout(detectAndSend, 1500);
  }
});
observer.observe(document.body, { childList: true, subtree: true });

console.log('[下载助手] Bilibili content script loaded');
