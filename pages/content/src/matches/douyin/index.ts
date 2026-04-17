/* eslint-disable func-style -- helpers reference each other; keep hoisting */
/**
 * Douyin content script
 *
 * Strategy: Extract the video ID from the page, send it to background.
 * Background will call Douyin's share API (mobile user-agent) to get a
 * direct .mp4 download URL — this is the ONLY reliable approach since
 * Douyin uses MSE/MediaSource for playback (no single .mp4 to intercept).
 */

interface VideoInfo {
  platform: 'douyin';
  videoId: string;
  title: string;
  thumbnail: string;
  videoUrl?: string;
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

let detectTimer: ReturnType<typeof setTimeout> | null = null;
let navTimer: ReturnType<typeof setTimeout> | null = null;
let navCleanup: (() => void) | null = null;

function cleanup() {
  if (detectTimer) {
    clearTimeout(detectTimer);
    detectTimer = null;
  }
  if (navTimer) {
    clearTimeout(navTimer);
    navTimer = null;
  }
  if (navCleanup) {
    navCleanup();
    navCleanup = null;
  }
  // stopFeedPoll is defined later but called here via the closure
  try {
    stopFeedPoll();
  } catch {
    /* not yet defined on early cleanup */
  }
}

// ==================== Extract video ID ====================

function extractVideoId(): string | null {
  // /video/{id} page
  const m1 = location.pathname.match(/\/video\/(\d+)/);
  if (m1) return m1[1];

  // modal_id in query string (feed page with video modal)
  const m2 = location.href.match(/modal_id=(\d+)/);
  if (m2) return m2[1];

  // Recommendation feed page: find the currently playing video in DOM.
  // On Douyin web, one video plays at a time in full-screen scroll mode.
  // Each video card contains a link to /video/{id}.
  return extractVideoIdFromDom();
}

/**
 * On the recommendation feed page, the URL has no video identifier.
 * We find the currently active/playing video by inspecting the DOM:
 *   1. Find the playing <video> element (not paused)
 *   2. Walk up the DOM to find a link containing /video/{id}
 *   3. Or look for data attributes with aweme_id
 */
function extractVideoIdFromDom(): string | null {
  try {
    // Strategy 1: Find playing <video> and look for /video/{id} link nearby
    const videos = document.querySelectorAll('video');
    for (const video of videos) {
      // Skip paused/invisible videos
      if (video.paused || video.readyState < 2) continue;
      // Check visibility — the playing video should be in viewport
      const rect = video.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      if (rect.bottom < 0 || rect.top > window.innerHeight) continue;

      // Walk up the DOM tree to find the video card container
      let el: HTMLElement | null = video;
      for (let i = 0; i < 20 && el; i++) {
        // Look for links containing /video/{id}
        const links = el.querySelectorAll('a[href*="/video/"]');
        for (const link of links) {
          const href = (link as HTMLAnchorElement).href || link.getAttribute('href') || '';
          const m = href.match(/\/video\/(\d+)/);
          if (m) return m[1];
        }
        // Look for data-e2e or other data attributes that might hold the video ID
        const xgId = el.getAttribute('data-e2e-vid');
        if (xgId && /^\d{6,}$/.test(xgId)) return xgId;
        el = el.parentElement;
      }
    }

    // Strategy 2: Look for the active slide/item with a video link
    // Douyin often marks the current item with a specific class or attribute
    const activeItems = document.querySelectorAll(
      '[data-e2e="feed-active-video"], .swiper-slide-active, [class*="active"]',
    );
    for (const item of activeItems) {
      const link = item.querySelector('a[href*="/video/"]') as HTMLAnchorElement | null;
      if (link) {
        const m = (link.href || '').match(/\/video\/(\d+)/);
        if (m) return m[1];
      }
    }

    // Strategy 3: Use the most recently captured video from the MAIN-world bridge
    // Pick the latest entry from the captured data
    readDomCaptures();
    if (capturedUrls.size > 0) {
      // Return the most recently added videoId
      let lastId: string | null = null;
      for (const id of capturedUrls.keys()) {
        lastId = id;
      }
      return lastId;
    }
  } catch {
    /* ignore */
  }
  return null;
}

// ==================== Extract metadata from DOM ====================

function extractTitle(): string {
  const og = document.querySelector('meta[property="og:title"]') as HTMLMetaElement | null;
  if (og?.content) return og.content;
  const desc = document.querySelector('[data-e2e="video-desc"] span span span');
  if (desc?.textContent?.trim()) return desc.textContent.trim().substring(0, 100);
  const t = document.title.replace(/\s*[-_|]?\s*抖音.*$/, '').trim();
  return t || '抖音视频';
}

function extractThumbnail(): string {
  return (document.querySelector('meta[property="og:image"]') as HTMLMetaElement | null)?.content || '';
}

// ==================== Try to get video URL from RENDER_DATA ====================

function findVideoUrl(obj: unknown, depth = 0): string | undefined {
  if (depth > 12 || !obj || typeof obj !== 'object') return undefined;

  const record = obj as Record<string, unknown>;

  // Priority: H.264 first for compatibility (avoids HEVC codec issue on Windows)
  // 1. play_addr_h264 — explicitly H.264
  // 2. h264_play_addr — alternate naming
  // 3. download_addr  — usually H.264 full file with audio
  // 4. play_addr_lowbr — low bitrate H.264 (fallback)
  for (const key of ['play_addr_h264', 'h264_play_addr', 'download_addr', 'play_addr_lowbr']) {
    const addr = record[key];
    if (addr && typeof addr === 'object') {
      const urlList = (addr as Record<string, unknown>).url_list;
      if (Array.isArray(urlList) && typeof urlList[0] === 'string' && urlList[0].startsWith('http')) {
        return urlList[0];
      }
    }
  }

  // 5. play_addr — default (often HEVC, needs paid codec on Windows)
  if (record.play_addr && typeof record.play_addr === 'object') {
    const urlList = (record.play_addr as Record<string, unknown>).url_list;
    if (Array.isArray(urlList) && typeof urlList[0] === 'string' && urlList[0].startsWith('http')) {
      return urlList[0];
    }
  }

  // 6. Any field with "_addr" suffix that has url_list (catch new field names)
  for (const [key, val] of Object.entries(record)) {
    if (/_addr/i.test(key) && val && typeof val === 'object' && !/audio/i.test(key)) {
      const urlList = (val as Record<string, unknown>).url_list;
      if (Array.isArray(urlList) && typeof urlList[0] === 'string' && (urlList[0] as string).startsWith('http')) {
        return urlList[0];
      }
    }
  }

  // 7. Any url_list containing CDN video URLs
  if (record.url_list && Array.isArray(record.url_list)) {
    for (const u of record.url_list) {
      if (typeof u === 'string' && /douyinvod\.com|bytecdntp\.com/i.test(u) && u.startsWith('http')) {
        return u;
      }
    }
  }

  // Recurse into child objects
  for (const key of Object.keys(record)) {
    const val = record[key];
    if (val && typeof val === 'object') {
      const result = findVideoUrl(val, depth + 1);
      if (result) return result;
    }
  }

  return undefined;
}

function extractVideoUrlFromRenderData(): string | undefined {
  try {
    const el = document.getElementById('RENDER_DATA');
    if (!el?.textContent) return undefined;
    const decoded = decodeURIComponent(el.textContent);

    // Try JSON.parse first for reliable extraction
    try {
      const data = JSON.parse(decoded);
      const url = findVideoUrl(data);
      if (url) {
        return url.replace(/\\u002F/g, '/').replace(/\/playwm\//g, '/play/');
      }
    } catch {
      // JSON parse failed, fall back to regex
    }

    // Regex fallback: search for play_addr url_list (lenient match)
    const m = decoded.match(/"play_addr"\s*:\s*\{[\s\S]*?"url_list"\s*:\s*\[\s*"([^"]+)"/);
    if (m?.[1]) {
      return m[1].replace(/\\u002F/g, '/').replace(/\/playwm\//g, '/play/');
    }

    // Try download_addr
    const m2 = decoded.match(/"download_addr"\s*:\s*\{[\s\S]*?"url_list"\s*:\s*\[\s*"([^"]+)"/);
    if (m2?.[1]) {
      return m2[1].replace(/\\u002F/g, '/');
    }
  } catch {
    /* ignore */
  }
  return undefined;
}

// ==================== MAIN-world bridge ====================
//
// A companion script runs in world: "MAIN" and captures play_addr URLs from
// Douyin's own fetch/XHR traffic and from window._ROUTER_DATA. It posts
// them here via window.postMessage. We keep the most recent URL PER
// videoId so SPA navigation between videos picks the right one.

const capturedUrls = new Map<string, string>(); // videoId -> play_addr URL
const capturedMeta = new Map<string, { title?: string; thumbnail?: string }>();
let lastGenericVideoUrl: string | undefined; // videoId unknown, use for current page as fallback
const pendingRouterReqs = new Map<number, (p: RouterPayload | null) => void>();
let routerReqId = 0;

interface RouterPayload {
  videoId: string;
  url: string;
  title?: string;
  thumbnail?: string;
}

/**
 * Read data that the MAIN-world script persisted in the DOM.
 * This bridges the race condition: MAIN world runs at document_start
 * and captures early API traffic, but we (isolated world) don't start
 * until document_idle. The DOM attribute survives the gap.
 */
function readDomCaptures() {
  try {
    const raw = document.documentElement.dataset.__dyhCaptured;
    if (!raw) return;
    const entries = JSON.parse(raw) as Array<{
      kind?: string;
      videoId?: string;
      url?: string;
      title?: string;
      thumbnail?: string;
    }>;
    for (const e of entries) {
      if (!e || typeof e !== 'object') continue;
      if (e.kind === 'aweme_detail' && e.videoId && e.url) {
        capturedUrls.set(e.videoId, e.url);
        if (e.title || e.thumbnail) capturedMeta.set(e.videoId, { title: e.title, thumbnail: e.thumbnail });
      } else if (e.kind === 'video_url' && e.url) {
        lastGenericVideoUrl = e.url;
      }
    }
    if (capturedUrls.size > 0) {
      console.log('[下载助手] Loaded', capturedUrls.size, 'captured URLs from DOM bridge');
    }
  } catch {
    /* ignore */
  }
}

// Immediately read any data the MAIN-world script has already captured.
readDomCaptures();

window.addEventListener('message', (e: MessageEvent) => {
  const d = e.data as {
    __dyh?: true;
    kind?: string;
    url?: string;
    videoId?: string;
    title?: string;
    thumbnail?: string;
    requestId?: number;
    payload?: RouterPayload | null;
  };
  if (e.source !== window || !d || d.__dyh !== true) return;

  if (d.kind === 'aweme_detail' && d.videoId && d.url) {
    capturedUrls.set(d.videoId, d.url);
    if (d.title || d.thumbnail) capturedMeta.set(d.videoId, { title: d.title, thumbnail: d.thumbnail });
    console.log('[下载助手] Captured play_addr for', d.videoId);
    // If this is the video we're currently viewing, push a fresh VIDEO_DETECTED
    if (extractVideoId() === d.videoId) detectAndSend();
  } else if (d.kind === 'video_url' && d.url) {
    lastGenericVideoUrl = d.url;
  } else if (d.kind === 'router_data_response' && typeof d.requestId === 'number') {
    const cb = pendingRouterReqs.get(d.requestId);
    if (cb) {
      pendingRouterReqs.delete(d.requestId);
      cb(d.payload ?? null);
    }
  }
});

function requestRouterData(videoId?: string, timeoutMs = 2000): Promise<RouterPayload | null> {
  return new Promise(resolve => {
    const id = ++routerReqId;
    const timer = setTimeout(() => {
      if (pendingRouterReqs.has(id)) {
        pendingRouterReqs.delete(id);
        resolve(null);
      }
    }, timeoutMs);
    pendingRouterReqs.set(id, p => {
      clearTimeout(timer);
      resolve(p);
    });
    window.postMessage({ __dyh: true, kind: 'router_data_request', requestId: id, videoId }, '*');
  });
}

/**
 * Ask the MAIN-world script to proactively fetch the Douyin API for
 * this video's details (H.264 URL), then wait for the result to appear
 * in capturedUrls via the DOM bridge.
 */
async function requestApiFetch(videoId: string, timeoutMs = 5000): Promise<string | undefined> {
  // Trigger the MAIN-world proactive fetch
  window.postMessage({ __dyh: true, kind: 'fetch_aweme_detail', videoId }, '*');

  // Poll for result
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    readDomCaptures();
    const url = capturedUrls.get(videoId);
    if (url) return url;
    await new Promise(r => setTimeout(r, 500));
  }
  return undefined;
}

// ==================== Send detection ====================

/**
 * Try to extract a video URL from the <video> element on the page.
 * This catches cases where the video is loaded directly via src attribute
 * or via MSE but the currentSrc points to a CDN URL.
 */
function extractVideoUrlFromVideoElement(): string | undefined {
  try {
    const videos = document.querySelectorAll('video');
    for (const video of videos) {
      // Check currentSrc first (set by MSE or direct load)
      const src = video.currentSrc || video.src || video.getAttribute('src') || '';
      if (src && src.startsWith('http') && !src.startsWith('blob:')) {
        if (/douyinvod\.com|bytecdntp\.com/i.test(src)) {
          return src;
        }
      }
      // Check <source> children
      const sources = video.querySelectorAll('source');
      for (const source of sources) {
        const s = source.src || source.getAttribute('src') || '';
        if (s && s.startsWith('http') && /douyinvod\.com|bytecdntp\.com/i.test(s)) {
          return s;
        }
      }
    }
  } catch {
    /* ignore */
  }
  return undefined;
}

async function resolveBestUrl(videoId: string): Promise<string | undefined> {
  // 0. Re-read DOM in case MAIN-world captured more data since we last checked
  readDomCaptures();

  // 1. URL captured from a real aweme detail API response for THIS id — best source
  const cap = capturedUrls.get(videoId);
  if (cap) return cap;

  // 2. Fallback: read window._ROUTER_DATA via the MAIN-world bridge
  const rd = await requestRouterData(videoId);
  if (rd?.videoId === videoId && rd.url) {
    capturedUrls.set(videoId, rd.url);
    if (rd.title || rd.thumbnail) capturedMeta.set(videoId, { title: rd.title, thumbnail: rd.thumbnail });
    return rd.url;
  }

  // 3. Re-read DOM again after the router data round-trip (MAIN world may
  //    have captured the URL from _ROUTER_DATA and stored it in the DOM)
  readDomCaptures();
  const cap2 = capturedUrls.get(videoId);
  if (cap2) return cap2;

  // 4. Legacy fallback: RENDER_DATA script (older Douyin pages)
  const rendered = extractVideoUrlFromRenderData();
  if (rendered) return rendered;

  // 5. Proactive API fetch — ask MAIN-world to call Douyin's aweme detail API
  // directly. This is the most reliable source for H.264 URLs and works even
  // when Douyin doesn't make its own API call (e.g. data embedded in JS bundle).
  const apiUrl = await requestApiFetch(videoId);
  if (apiUrl) return apiUrl;

  // 6. Try to get URL from <video> element
  const videoElUrl = extractVideoUrlFromVideoElement();
  if (videoElUrl) return videoElUrl;

  // 7. Last resort: whatever video URL we saw pass by for this page
  return lastGenericVideoUrl;
}

async function detectAndSend() {
  if (!isContextValid()) {
    cleanup();
    return;
  }

  const videoId = extractVideoId();
  // Only report when we have a real video ID — skip search/home pages
  if (!videoId) return;

  // Track for feed poll dedup (variable defined in Init section, safe via TDZ-free access)
  try {
    lastDetectedVideoId = videoId;
  } catch {
    /* ignore if not yet defined */
  }

  const videoUrl = await resolveBestUrl(videoId);
  const metaFromCapture = capturedMeta.get(videoId);

  const info: VideoInfo = {
    platform: 'douyin',
    videoId,
    title: metaFromCapture?.title || extractTitle(),
    thumbnail: metaFromCapture?.thumbnail || extractThumbnail(),
    videoUrl,
    pageUrl: location.href,
  };

  console.log(
    '[下载助手] Douyin video detected:',
    info.title,
    'id:',
    info.videoId,
    videoUrl ? '(URL ready)' : '(waiting for capture)',
  );
  safeSendMessage({ type: 'VIDEO_DETECTED', data: info });
}

// ==================== Message listener for background requests ====================

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.type === 'GET_FRESH_URL') {
    if (!isContextValid()) {
      sendResponse({ url: null, videoId: null });
      return true;
    }
    const videoId = extractVideoId();
    (async () => {
      const url = videoId ? await resolveBestUrl(videoId) : undefined;
      sendResponse({ url, videoId });
    })();
    return true; // keep message channel open for async sendResponse
  }
  return false;
});

// ==================== Init ====================

// Initial detection after page loads
detectTimer = setTimeout(detectAndSend, 2000);

// Feed page periodic detection: on recommendation pages the URL never
// changes when scrolling between videos. We periodically check if the
// currently-playing video changed and re-detect.
let lastDetectedVideoId: string | null = null;
let feedPollTimer: ReturnType<typeof setInterval> | null = null;

function isFeedPage(): boolean {
  const p = location.pathname;
  return p === '/' || p === '/recommend' || p === '/jingxuan' || p === '/hot' || p === '/explore';
}

function startFeedPoll() {
  if (feedPollTimer) return;
  feedPollTimer = setInterval(() => {
    if (!isContextValid()) {
      stopFeedPoll();
      return;
    }
    const currentId = extractVideoId();
    if (currentId && currentId !== lastDetectedVideoId) {
      lastDetectedVideoId = currentId;
      detectAndSend();
    }
  }, 2000);
}

function stopFeedPoll() {
  if (feedPollTimer) {
    clearInterval(feedPollTimer);
    feedPollTimer = null;
  }
}

if (isFeedPage()) startFeedPoll();

// SPA navigation — hook history API + popstate instead of a body-wide
// MutationObserver. A subtree observer on Douyin fires on every DOM
// change (hundreds/sec) and measurably slows the page; the history hook
// fires only on real route changes.
let lastUrl = location.href;
const scheduleDetect = () => {
  if (location.href === lastUrl) return;
  lastUrl = location.href;
  if (navTimer) clearTimeout(navTimer);
  navTimer = setTimeout(() => {
    detectAndSend();
    // Start or stop feed polling based on page type
    if (isFeedPage()) startFeedPoll();
    else stopFeedPoll();
  }, 2000);
};

const origPush = history.pushState;
const origReplace = history.replaceState;
history.pushState = function (...args) {
  const r = origPush.apply(this, args as Parameters<typeof origPush>);
  queueMicrotask(scheduleDetect);
  return r;
};
history.replaceState = function (...args) {
  const r = origReplace.apply(this, args as Parameters<typeof origReplace>);
  queueMicrotask(scheduleDetect);
  return r;
};
window.addEventListener('popstate', scheduleDetect);
window.addEventListener('hashchange', scheduleDetect);

navCleanup = () => {
  history.pushState = origPush;
  history.replaceState = origReplace;
  window.removeEventListener('popstate', scheduleDetect);
  window.removeEventListener('hashchange', scheduleDetect);
};

console.log('[下载助手] Douyin content script loaded');
