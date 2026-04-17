/* eslint-disable func-style -- helpers reference each other; keep hoisting */
/**
 * Douyin MAIN-world interceptor
 *
 * Content scripts declared with `world: "MAIN"` execute in the page's own
 * JS realm, so we can:
 *   1. Hook `window.fetch` and `XMLHttpRequest.open` to capture the
 *      `/aweme/v1/web/aweme/detail/` response, which carries the real
 *      `play_addr.url_list` we need.
 *   2. Observe direct `*.douyinvod.com/*.mp4` media requests as they go out.
 *   3. Read `window._ROUTER_DATA` — Douyin's current SPA router snapshot,
 *      which also contains `aweme_detail.video.play_addr`.
 *
 * Results are relayed to the isolated-world content script via
 * `window.postMessage`, because Chrome's `world: MAIN` scripts cannot
 * speak `chrome.runtime.sendMessage` themselves.
 *
 * IMPORTANT: this must run at `document_start`, BEFORE Douyin's bundle
 * calls `fetch` / creates XHRs, or the hook is installed too late.
 */

type Msg =
  | { __dyh: true; kind: 'video_url'; url: string; videoId?: string }
  | { __dyh: true; kind: 'aweme_detail'; videoId: string; url: string; title?: string; thumbnail?: string }
  | { __dyh: true; kind: 'router_data_response'; requestId: number; payload: RouterPayload | null };

type RouterPayload = { videoId: string; url: string; title?: string; thumbnail?: string };

type MaybeObj = Record<string, unknown> | undefined | null;

function post(msg: Msg) {
  try {
    window.postMessage(msg, '*');
  } catch {
    /* noop */
  }
}

/**
 * Persist captured data in the DOM so the isolated-world content script can
 * read it when it loads (at `document_idle`, much later than `document_start`).
 * Both worlds share the same DOM — this eliminates the postMessage race
 * condition where early messages were lost before the listener was installed.
 */
function saveToDom(entry: { kind: string; videoId?: string; url: string; title?: string; thumbnail?: string }) {
  try {
    const el = document.documentElement;
    const existing = JSON.parse(el.dataset.__dyhCaptured || '[]') as unknown[];
    // Deduplicate by videoId — keep latest
    const filtered = existing.filter(
      (e: unknown) =>
        !(e && typeof e === 'object' && 'videoId' in e && (e as { videoId: string }).videoId === entry.videoId),
    );
    filtered.push(entry);
    // Keep at most 20 entries to avoid bloating the attribute
    if (filtered.length > 20) filtered.splice(0, filtered.length - 20);
    el.dataset.__dyhCaptured = JSON.stringify(filtered);
  } catch {
    /* ignore */
  }
}

/**
 * Deep search for a play URL in an aweme detail object.
 *
 * Priority order (H.264 first for compatibility):
 *   1. play_addr_h264 — H.264 (AVC), works on all devices/players
 *   2. download_addr  — usually H.264 full file with audio
 *   3. play_addr_lowbr — low bitrate H.264 (fallback)
 *   4. play_addr      — default (often HEVC, which needs decoder on Windows)
 *
 * The H.264 version is compatible with every player on every platform.
 * The default play_addr is often HEVC/H.265 which Windows Media Player
 * can't play without a paid codec extension (¥7).
 */
function findPlayUrl(obj: unknown, depth = 0): string | undefined {
  if (depth > 12 || !obj || typeof obj !== 'object') return undefined;
  const rec = obj as Record<string, unknown>;

  // First pass: try to find H.264-compatible URLs at this level
  for (const key of ['play_addr_h264', 'h264_play_addr', 'download_addr', 'play_addr_lowbr']) {
    const addr = rec[key];
    if (addr && typeof addr === 'object') {
      const list = (addr as Record<string, unknown>).url_list;
      if (Array.isArray(list) && typeof list[0] === 'string' && list[0].startsWith('http')) {
        return list[0] as string;
      }
    }
  }
  // Second pass: fall back to play_addr (may be HEVC)
  if (rec.play_addr && typeof rec.play_addr === 'object') {
    const list = (rec.play_addr as Record<string, unknown>).url_list;
    if (Array.isArray(list) && typeof list[0] === 'string' && list[0].startsWith('http')) {
      return list[0] as string;
    }
  }
  // Third pass: any field with "_addr" suffix that has url_list (new field names)
  for (const [key, val] of Object.entries(rec)) {
    if (/_addr/i.test(key) && val && typeof val === 'object' && !/audio/i.test(key)) {
      const list = (val as Record<string, unknown>).url_list;
      if (Array.isArray(list) && typeof list[0] === 'string' && (list[0] as string).startsWith('http')) {
        return list[0] as string;
      }
    }
  }
  // Fourth pass: any url_list containing CDN video URLs
  if (rec.url_list && Array.isArray(rec.url_list)) {
    for (const u of rec.url_list) {
      if (typeof u === 'string' && /douyinvod\.com|bytecdntp\.com/i.test(u) && u.startsWith('http')) {
        return u;
      }
    }
  }
  // Recurse into children
  for (const v of Object.values(rec)) {
    if (v && typeof v === 'object') {
      const f = findPlayUrl(v, depth + 1);
      if (f) return f;
    }
  }
  return undefined;
}

function findAwemeId(obj: unknown, depth = 0): string | undefined {
  if (depth > 10 || !obj || typeof obj !== 'object') return undefined;
  const rec = obj as Record<string, unknown>;
  const id = rec.aweme_id ?? rec.awemeId ?? rec.item_id ?? rec.itemId;
  if (typeof id === 'string' && /^\d{6,}$/.test(id)) return id;
  if (typeof id === 'number') return String(id);
  for (const v of Object.values(rec)) {
    if (v && typeof v === 'object') {
      const f = findAwemeId(v, depth + 1);
      if (f) return f;
    }
  }
  return undefined;
}

function findTitle(obj: unknown, depth = 0): string | undefined {
  if (depth > 10 || !obj || typeof obj !== 'object') return undefined;
  const rec = obj as Record<string, unknown>;
  for (const key of ['desc', 'title']) {
    const v = rec[key];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  for (const v of Object.values(rec)) {
    if (v && typeof v === 'object') {
      const f = findTitle(v, depth + 1);
      if (f) return f;
    }
  }
  return undefined;
}

function findThumbnail(obj: unknown, depth = 0): string | undefined {
  if (depth > 10 || !obj || typeof obj !== 'object') return undefined;
  const rec = obj as Record<string, unknown>;
  const cover = rec.cover as MaybeObj;
  if (cover && typeof cover === 'object') {
    const list = (cover as Record<string, unknown>).url_list;
    if (Array.isArray(list) && typeof list[0] === 'string') return list[0] as string;
  }
  for (const v of Object.values(rec)) {
    if (v && typeof v === 'object') {
      const f = findThumbnail(v, depth + 1);
      if (f) return f;
    }
  }
  return undefined;
}

function cleanUrl(u: string): string {
  return u
    .replace(/\\u002F/g, '/')
    .replace(/\\\//g, '/')
    .replace(/\/playwm\//g, '/play/');
}

function emitFromAwemeDetail(data: unknown) {
  try {
    const url = findPlayUrl(data);
    const videoId = findAwemeId(data);
    if (!url || !videoId) return;
    const cleaned = cleanUrl(url);
    const title = findTitle(data);
    const thumbnail = findThumbnail(data);
    post({ __dyh: true, kind: 'aweme_detail', videoId, url: cleaned, title, thumbnail });
    saveToDom({ kind: 'aweme_detail', videoId, url: cleaned, title, thumbnail });
  } catch {
    /* ignore */
  }
}

// ==================== fetch hook ====================
//
// CRITICAL: the wrapper MUST be a perfect passthrough, or Chrome's
// stack-trace attribution will blame us for every failing request the
// page issues (e.g. Douyin's imapi/get_conversation_list which has
// always failed CORS for unauthenticated visitors).
//
// Contract:
//   - Do not add / drop / reorder arguments.
//   - Invoke the original with `this === window` (some callers invoke
//     `fetch()` in strict mode with `this === undefined`, which would
//     throw "Illegal invocation" on a naive `.call(this, ...)`).
//   - Observer code must never throw into the caller.

const origFetch = window.fetch;
if (typeof origFetch === 'function') {
  const patched = function (this: unknown, ...args: Parameters<typeof fetch>) {
    // 1. Make the real call FIRST, unchanged.
    const p = Reflect.apply(origFetch, window, args) as Promise<Response>;
    // 2. Observe — wrapped so observer bugs never leak to the caller.
    try {
      const input = args[0];
      let reqUrl = '';
      if (typeof input === 'string') reqUrl = input;
      else if (input instanceof URL) reqUrl = input.href;
      else if (input && typeof (input as Request).url === 'string') reqUrl = (input as Request).url;

      if (reqUrl) {
        // Capture CDN video URLs directly (non-MSE only).
        // NOTE: Douyin's new CDN URLs may not contain ".mp4" — accept any
        // douyinvod/bytecdntp URL that isn't an MSE segment or subtitle.
        if (
          /\bdouyinvod\.com\b|\bbytecdntp\.com\b/.test(reqUrl) &&
          !/\/media-/i.test(reqUrl) &&
          !/\.(?:vtt|srt|m3u8|json|html?)(?:\?|$)/i.test(reqUrl)
        ) {
          post({ __dyh: true, kind: 'video_url', url: reqUrl });
          saveToDom({ kind: 'video_url', url: reqUrl });
        }
        // Intercept ANY JSON response from douyin.com that might contain
        // play_addr / play_addr_h264. Previously we only matched a few
        // fixed endpoint patterns, but Douyin rotates API paths. Catching
        // all JSON is safer — emitFromAwemeDetail validates the data shape
        // before posting, so false positives are harmless.
        if (/\bdouyin\.com\b/i.test(reqUrl) && !/\.(css|js|png|jpe?g|svg|woff|ico)(\?|$)/i.test(reqUrl)) {
          p.then(
            resp => {
              const ct = (resp.headers.get('content-type') || '').toLowerCase();
              if (!ct.includes('json')) return; // skip non-JSON
              try {
                resp
                  .clone()
                  .json()
                  .then(emitFromAwemeDetail, () => {});
              } catch {
                /* ignore */
              }
            },
            () => {
              /* network error — ignore */
            },
          );
        }
      }
    } catch {
      /* observer must never throw */
    }
    return p;
  };
  try {
    Object.defineProperty(patched, 'name', { value: 'fetch' });
  } catch {
    /* ignore */
  }
  window.fetch = patched as typeof fetch;
}

// ==================== XHR hook ====================
//
// Same contract as the fetch wrapper. In particular, we must NOT
// synthesize explicit `undefined` for async/user/password when the
// caller omitted them — that can alter credentialed-request semantics
// and change CORS preflight behavior. Pass the original arguments
// object through verbatim via Reflect.apply.

const OrigOpen = XMLHttpRequest.prototype.open;
const OrigSend = XMLHttpRequest.prototype.send;
const xhrUrl = new WeakMap<XMLHttpRequest, string>();

XMLHttpRequest.prototype.open = function patchedOpen(this: XMLHttpRequest, ...args: unknown[]) {
  try {
    const url = args[1];
    const u = typeof url === 'string' ? url : url instanceof URL ? url.href : undefined;
    if (u) {
      xhrUrl.set(this, u);
      if (
        /\bdouyinvod\.com\b|\bbytecdntp\.com\b/.test(u) &&
        !/\/media-/i.test(u) &&
        !/\.(?:vtt|srt|m3u8|json|html?)(?:\?|$)/i.test(u)
      ) {
        post({ __dyh: true, kind: 'video_url', url: u });
        saveToDom({ kind: 'video_url', url: u });
      }
    }
  } catch {
    /* observer must never throw */
  }
  return Reflect.apply(OrigOpen, this, args) as void;
} as typeof XMLHttpRequest.prototype.open;

XMLHttpRequest.prototype.send = function patchedSend(this: XMLHttpRequest, ...args: unknown[]) {
  try {
    const u = xhrUrl.get(this);
    // Intercept ANY XHR to douyin.com that returns JSON — same rationale as
    // the fetch hook: Douyin rotates API paths, so we scan all JSON responses.
    if (u && /\bdouyin\.com\b/i.test(u)) {
      this.addEventListener('load', () => {
        try {
          const rt = this.responseType;
          if (rt === '' || rt === 'text') {
            const text = this.responseText;
            if (text && text[0] === '{') emitFromAwemeDetail(JSON.parse(text));
          } else if (rt === 'json') {
            emitFromAwemeDetail(this.response);
          }
        } catch {
          /* ignore parse errors */
        }
      });
    }
  } catch {
    /* observer must never throw */
  }
  return Reflect.apply(OrigSend, this, args) as void;
} as typeof XMLHttpRequest.prototype.send;

// ==================== Proactive API fetch ====================
//
// Douyin's modern SPA sometimes bundles video data in encrypted/compiled
// JS bundles that our passive intercept can't catch. As a fallback, we
// proactively call their web API to get the video details, specifically
// targeting the H.264 URL. This runs in MAIN world so it uses the page's
// cookies and session — no CORS issues.

const fetchedVideoIds = new Set<string>();

async function proactiveFetchAwemeDetail(videoId: string) {
  if (!videoId || fetchedVideoIds.has(videoId)) return;
  fetchedVideoIds.add(videoId);

  try {
    // Use the original fetch to avoid our own hook re-intercepting
    const fetchFn = origFetch || window.fetch;
    const apiUrl = `https://www.douyin.com/aweme/v1/web/aweme/detail/?device_platform=webapp&aid=6383&channel=channel_pc_web&aweme_id=${videoId}&pc_client_type=1&version_code=190500&version_name=19.5.0&cookie_enabled=true&browser_language=zh-CN&browser_platform=Win32&browser_name=Chrome&browser_online=true&engine_name=Blink&os_name=Windows&os_version=10&platform=PC&downlink=10&effective_type=4g`;

    const resp = (await Reflect.apply(fetchFn, window, [
      apiUrl,
      {
        method: 'GET',
        credentials: 'include' as RequestCredentials,
        headers: { Accept: 'application/json' },
      },
    ])) as Response;

    if (!resp.ok) return;

    const ct = (resp.headers.get('content-type') || '').toLowerCase();
    if (!ct.includes('json')) return;

    const data = await resp.json();
    if (data) {
      emitFromAwemeDetail(data);
    }
  } catch {
    /* ignore — API call is best-effort */
  }
}

// Watch for URL changes to detect video IDs and proactively fetch
function extractVideoIdFromUrl(): string | null {
  const m1 = location.pathname.match(/\/video\/(\d+)/);
  if (m1) return m1[1];
  const m2 = location.href.match(/modal_id=(\d+)/);
  if (m2) return m2[1];
  return null;
}

// Try to fetch on initial load (deferred to not block page)
setTimeout(() => {
  const vid = extractVideoIdFromUrl();
  if (vid) proactiveFetchAwemeDetail(vid);
}, 1500);

// Also try on SPA navigation
let lastCheckedUrl = '';
const checkAndFetch = () => {
  if (location.href === lastCheckedUrl) return;
  lastCheckedUrl = location.href;
  const vid = extractVideoIdFromUrl();
  if (vid) proactiveFetchAwemeDetail(vid);
};

// Hook pushState/replaceState for SPA navigation detection
const origPush2 = history.pushState;
const origReplace2 = history.replaceState;
history.pushState = function (...args) {
  const r = origPush2.apply(this, args as Parameters<typeof origPush2>);
  setTimeout(checkAndFetch, 500);
  return r;
};
history.replaceState = function (...args) {
  const r = origReplace2.apply(this, args as Parameters<typeof origReplace2>);
  setTimeout(checkAndFetch, 500);
  return r;
};
window.addEventListener('popstate', () => setTimeout(checkAndFetch, 500));

// ==================== Router data responder ====================

window.addEventListener('message', (e: MessageEvent) => {
  const d = e.data as { __dyh?: true; kind?: string; requestId?: number; videoId?: string };
  if (e.source !== window || !d || d.__dyh !== true) return;
  if (d.kind === 'router_data_request' && typeof d.requestId === 'number') {
    let payload: RouterPayload | null = null;
    try {
      const rd = (window as unknown as { _ROUTER_DATA?: unknown })._ROUTER_DATA;
      if (rd) {
        const url = findPlayUrl(rd);
        const videoId = findAwemeId(rd);
        if (url && videoId) {
          const cleaned = cleanUrl(url);
          const title = findTitle(rd);
          const thumbnail = findThumbnail(rd);
          payload = { videoId, url: cleaned, title, thumbnail };
          saveToDom({ kind: 'aweme_detail', videoId, url: cleaned, title, thumbnail });
        }
      }
    } catch {
      /* ignore */
    }
    post({ __dyh: true, kind: 'router_data_response', requestId: d.requestId, payload });

    // If router data had no URL, try proactive API fetch
    if (!payload && d.videoId) {
      proactiveFetchAwemeDetail(d.videoId);
    }
  }
  // Direct request to fetch API for a specific video ID
  if (d.kind === 'fetch_aweme_detail' && d.videoId) {
    proactiveFetchAwemeDetail(d.videoId);
  }
});
