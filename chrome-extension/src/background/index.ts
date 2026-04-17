/* eslint-disable func-style -- many hoisted helpers cross-reference each other */
import 'webextension-polyfill';
import { remuxMp4 } from './mp4-remux';

/**
 * 下载视频小助手 - Background Service Worker
 *
 * Download approach (revised):
 * 1. Content script sends video ID / metadata
 * 2. Background resolves a direct .mp4 URL via platform API
 * 3. declarativeNetRequest rules inject Referer at the network level
 *    (Referer/Origin are FORBIDDEN headers in fetch() — they are silently dropped)
 * 4. chrome.downloads.download() uses the browser's own network stack
 *    (includes page cookies, gets our Referer rules applied)
 * 5. Falls back to fetch+base64 only when direct download fails
 */

interface DetectedVideo {
  platform: 'douyin' | 'bilibili';
  videoId: string;
  title: string;
  thumbnail: string;
  videoUrl?: string;
  bvid?: string;
  cid?: number;
  pageUrl: string;
}

const tabVideos = new Map<number, DetectedVideo>();

// ==================== Referer Header Rules ====================

/**
 * Set up declarativeNetRequest rules to inject Referer headers for CDN domains.
 *
 * CRITICAL: scope rules with `tabIds: [-1]` so they fire ONLY on requests
 * that don't originate from a tab (i.e. the extension service-worker's own
 * fetches and chrome.downloads). Page-initiated requests from Douyin /
 * Bilibili video pages are left 100% untouched — the browser already sends
 * the correct full-page-URL Referer. Rewriting it to just the origin
 * breaks their CDN auth and causes "服务异常".
 *
 * `tabIds` is only honored on session-scoped rules, so we use
 * updateSessionRules() and re-install on every service-worker startup.
 */
async function setupHeaderRules() {
  const makeRule = (id: number, urlFilter: string, refererHost: string): chrome.declarativeNetRequest.Rule => ({
    id,
    priority: 1,
    action: {
      type: chrome.declarativeNetRequest.RuleActionType.MODIFY_HEADERS,
      requestHeaders: [
        { header: 'Referer', operation: chrome.declarativeNetRequest.HeaderOperation.SET, value: refererHost },
      ],
    },
    condition: {
      urlFilter,
      // -1 = tabs.TAB_ID_NONE: only service-worker-initiated requests.
      // This GUARANTEES we never touch anything the Douyin/Bilibili page itself issues.
      tabIds: [-1],
      resourceTypes: [
        chrome.declarativeNetRequest.ResourceType.XMLHTTPREQUEST,
        chrome.declarativeNetRequest.ResourceType.MEDIA,
        chrome.declarativeNetRequest.ResourceType.OTHER,
        chrome.declarativeNetRequest.ResourceType.SUB_FRAME,
      ],
    },
  });

  const rules: chrome.declarativeNetRequest.Rule[] = [
    makeRule(1, '||douyinvod.com', 'https://www.douyin.com/'),
    makeRule(2, '||bytecdntp.com', 'https://www.douyin.com/'),
    makeRule(3, '||bilivideo.com', 'https://www.bilibili.com/'),
    makeRule(4, '||bilivideo.cn', 'https://www.bilibili.com/'),
  ];

  // Dynamic rules for chrome.downloads.download() — these persist across
  // sessions and cover the download manager's requests (resource type OTHER).
  // Page-initiated requests use MEDIA/XMLHTTPREQUEST, so they're NOT affected.
  // This is safe because Douyin/Bilibili pages never issue OTHER-type requests
  // to their own CDN domains.
  const downloadRules: chrome.declarativeNetRequest.Rule[] = [
    {
      id: 101,
      priority: 1,
      action: rules[0].action,
      condition: { urlFilter: '||douyinvod.com', resourceTypes: [chrome.declarativeNetRequest.ResourceType.OTHER] },
    },
    {
      id: 102,
      priority: 1,
      action: rules[1].action,
      condition: { urlFilter: '||bytecdntp.com', resourceTypes: [chrome.declarativeNetRequest.ResourceType.OTHER] },
    },
    {
      id: 103,
      priority: 1,
      action: rules[2].action,
      condition: { urlFilter: '||bilivideo.com', resourceTypes: [chrome.declarativeNetRequest.ResourceType.OTHER] },
    },
    {
      id: 104,
      priority: 1,
      action: rules[3].action,
      condition: { urlFilter: '||bilivideo.cn', resourceTypes: [chrome.declarativeNetRequest.ResourceType.OTHER] },
    },
  ];

  try {
    await chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: [101, 102, 103, 104],
      addRules: downloadRules,
    });
    console.log('[下载助手] Dynamic download rules installed (type=OTHER, for chrome.downloads)');
  } catch (e) {
    console.warn('[下载助手] Failed to install dynamic download rules:', e);
  }

  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: rules.map(r => r.id),
      addRules: rules,
    });
    console.log('[下载助手] Session header rules installed (tabIds=[-1])');
  } catch (e) {
    console.error('[下载助手] Failed to install session header rules:', e);
  }
}

// Session rules reset when the browser restarts — install on both install AND startup,
// and also on service-worker wake so the rules are always in place before any download.
chrome.runtime.onInstalled.addListener(setupHeaderRules);
chrome.runtime.onStartup.addListener(setupHeaderRules);
setupHeaderRules();

// ==================== Network-layer video URL observer ====================
//
// The MAIN-world fetch/XHR hook only sees requests the page's JS makes via
// fetch/XMLHttpRequest. It does NOT see:
//   - <video src="..."> loads
//   - MSE / HLS / DASH media segment fetches
//   - Resource loads from chrome's own network stack
//
// Douyin plays video via MSE in many cases, so the actual play_addr CDN URL
// never passes through fetch/XHR and our hook misses it. chrome.webRequest
// observes at the network layer — it sees EVERY request regardless of how
// the page issued it — so it's the reliable source of truth.
//
// We store the latest CDN URL seen per tab. When the popup/button asks to
// download and the content script has no URL, this is our fallback.

// tabId -> latest observed video CDN URL
const tabLatestVideoUrl = new Map<number, string>();

// Verbose logger — every log line is tagged so you can filter the console
// by `下载助手` and see exactly where a download failed.
function log(...args: unknown[]) {
  console.log('[下载助手]', ...args);
}
function warn(...args: unknown[]) {
  console.warn('[下载助手]', ...args);
}
function err(...args: unknown[]) {
  console.error('[下载助手]', ...args);
}

// Reject URLs whose path clearly indicates non-video content (subtitles,
// manifests, metadata, images). These slip in over the same CDN hosts as
// the actual video and would otherwise be downloaded as ".mp4" with
// HTML/JSON/image content, producing a broken .htm-like file.
//
// IMPORTANT: only inspect the pathname, NOT the query string. Douyin CDN
// URLs carry arbitrary tracking parameters that may contain tokens like
// "m4a", "json", etc. Testing the full URL causes false positives and
// rejects perfectly valid video URLs.
function isObviouslyNotVideo(url: string): boolean {
  // Extract just the pathname — query params on Douyin CDN carry tracking
  // tokens that trigger false positives (e.g. "m4a", "json" in param values).
  let pathname: string;
  try {
    pathname = new URL(url).pathname;
  } catch {
    pathname = url;
  }

  // MSE segments — always reject, even if on a known CDN video path.
  // Must be checked BEFORE the /video/tos/ bypass below, because MSE
  // audio/video segments live under /video/tos/.../media-audio-xxx/ paths.
  if (/\/media-(?:video|audio|init)/i.test(pathname)) return true;

  // Known Douyin video CDN paths (non-MSE) — NEVER skip these
  if (/\/video\/tos\//i.test(pathname)) return false;

  const r1 = /\.(?:vtt|srt|ass|json|html?|xml|m4a|js|css|png|jpe?g|gif|webp|svg|woff2?|ttf|ico)$/i.test(pathname);
  const r2 = /\/subtitle|\/subtitles|\/caption/i.test(pathname);
  const r3 = /\/music_download|\/audio_download/i.test(pathname);
  const r4 = /\/media-(?:video|audio|init)/i.test(pathname);
  const r5 = /\.m3u8$/i.test(pathname);

  if (r1 || r2 || r3 || r4 || r5) {
    log(
      'isObviouslyNotVideo=true pathname=',
      pathname.substring(0, 100),
      'matches:',
      r1 ? 'ext' : '',
      r2 ? 'sub' : '',
      r3 ? 'music' : '',
      r4 ? 'mse' : '',
      r5 ? 'm3u8' : '',
    );
  }
  return r1 || r2 || r3 || r4 || r5;
}

// Prefer full video files (with audio) over MSE video-only segments.
// A complete video from <video src> or play_addr is always better than
// an MSE /media-video/ segment which is video-only (no audio).
function scoreVideoUrl(url: string, type?: string): number {
  let s = 0;

  // type=media means <video>/<audio> element load — this is typically the
  // COMPLETE file (video + audio). Give it a massive bonus so MSE segments
  // (type=xmlhttprequest) never override it.
  if (type === 'media') s += 50;

  // Path-based signals
  if (/\/play\//i.test(url)) s += 10;
  if (/\/video\/tos\//i.test(url)) s += 8; // Douyin's new CDN video path
  if (/\.mp4(?:\?|$)/i.test(url)) s += 5;
  if (/ratio=\d{3,4}p/i.test(url)) s += 2;

  // MSE segment penalty: /media-video/ is a video-only track (no audio!).
  // User will get a silent file. Strongly deprioritize.
  if (/\/media-video/i.test(url)) s -= 15;

  // HEVC penalty: prefer H.264 (avc1) for compatibility.
  // Most users don't have HEVC decoder and get "需要编解码器" error.
  if (/hvc1|hevc|h265/i.test(url)) s -= 5;
  if (/avc1|h264/i.test(url)) s += 3;

  if (/\/playwm\//i.test(url)) s -= 20; // watermarked
  return s;
}

try {
  chrome.webRequest.onBeforeRequest.addListener(
    details => {
      if (details.tabId < 0) return; // service-worker-initiated, skip

      const url = details.url;
      if (!url) return;

      // CDN host gate
      const onCdn = /\b(?:douyinvod|bytecdntp)\b/i.test(url);
      if (!onCdn) return;

      // Type gate: accept 'media' (direct <video> src) AND 'xmlhttprequest'
      // (MSE SourceBuffer fetches — the MOST common modern playback path).
      // Also accept 'other' as a safety net for unusual loaders.
      const typeOk = details.type === 'media' || details.type === 'xmlhttprequest' || details.type === 'other';
      if (!typeOk) {
        return;
      }

      // Path/ext blacklist
      if (isObviouslyNotVideo(url)) {
        log('webRequest SKIP (non-video path):', details.type, url.substring(0, 120));
        return;
      }

      const prev = tabLatestVideoUrl.get(details.tabId);
      const newScore = scoreVideoUrl(url, details.type);
      const prevScore = prev ? scoreVideoUrl(prev) : -Infinity;

      if (!prev || newScore > prevScore) {
        tabLatestVideoUrl.set(details.tabId, url);
        log(
          `webRequest CAPTURE tab=${details.tabId} type=${details.type} score=${newScore} url=${url.substring(0, 150)}`,
        );
      } else {
        log(
          `webRequest seen (kept existing, score=${prevScore} > ${newScore}) type=${details.type} url=${url.substring(0, 120)}`,
        );
      }
    },
    {
      urls: ['*://*.douyinvod.com/*', '*://*.bytecdntp.com/*'],
      // media:           direct <video>/<audio> src
      // xmlhttprequest:  MSE SourceBuffer fetches (most common!)
      // other:           unclassified (rare but safe)
      types: ['media', 'xmlhttprequest', 'other'] as chrome.webRequest.ResourceType[],
    },
  );
  log('webRequest observer installed on douyinvod.com + bytecdntp.com (types: media/xhr/other)');
} catch (e) {
  warn('Could not install webRequest observer:', e);
}

// Clear captured URL when the tab navigates to a different video
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.url) {
    // URL changed — drop old capture so we don't reuse a stale URL for a new video
    tabLatestVideoUrl.delete(tabId);
  }
});

chrome.tabs.onRemoved.addListener(tabId => tabLatestVideoUrl.delete(tabId));

// ==================== Download completion tracking ====================

// Map downloadId -> tabId so we can notify the correct tab when a download finishes.
const downloadToTab = new Map<number, number>();

chrome.downloads.onChanged.addListener(delta => {
  if (delta.state?.current === 'complete') {
    const tabId = downloadToTab.get(delta.id);
    downloadToTab.delete(delta.id);
    if (tabId != null) {
      chrome.tabs.sendMessage(tabId, { type: 'DOWNLOAD_COMPLETE' }).catch(() => {
        /* tab may be closed */
      });
    }
  } else if (delta.state?.current === 'interrupted') {
    // User cancelled the Save As dialog, or the download was interrupted
    // for some other reason. Tell the UI so it can reset from "working"
    // instead of sitting there until the 60s safety timeout fires.
    const tabId = downloadToTab.get(delta.id);
    downloadToTab.delete(delta.id);
    if (tabId != null) {
      const reason = delta.error?.current || 'USER_CANCELED';
      chrome.tabs.sendMessage(tabId, { type: 'DOWNLOAD_CANCELLED', reason }).catch(() => {
        /* tab may be closed */
      });
    }
  }
});

// ==================== Message Handling ====================

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Messages targeted at the offscreen document — don't handle here.
  // Returning false lets Chrome route it to the offscreen document's listener.
  if (message.target === 'offscreen') return false;

  const handler = async () => {
    try {
      switch (message.type) {
        case 'VIDEO_DETECTED': {
          const tabId = sender.tab?.id;
          if (tabId && message.data) {
            log(
              'VIDEO_DETECTED from tab',
              tabId,
              '| videoId=',
              message.data.videoId,
              '| hasVideoUrl=',
              !!message.data.videoUrl,
              '| title=',
              message.data.title?.substring(0, 60),
            );
            tabVideos.set(tabId, message.data);
            chrome.action.setBadgeText({ text: '1', tabId });
            chrome.action.setBadgeBackgroundColor({ color: '#1890ff', tabId });
          }
          return { success: true };
        }

        case 'GET_VIDEO_INFO': {
          const tabId = message.tabId;
          if (tabId && tabVideos.has(tabId)) return { success: true, data: tabVideos.get(tabId) };
          return { success: false, error: '未检测到视频' };
        }

        case 'DOWNLOAD_VIDEO': {
          const tabId = message.tabId || sender.tab?.id;
          const video = tabId ? tabVideos.get(tabId) : null;
          if (!video) return { success: false, error: '未检测到视频信息，请刷新页面后重试' };

          log(
            'DOWNLOAD_VIDEO received. tabId=',
            tabId,
            'video.videoId=',
            video.videoId,
            'video.title=',
            video.title,
            'initial videoUrl=',
            video.videoUrl,
          );

          // Wait up to ~12s for EITHER the content script OR the
          // chrome.webRequest observer to produce a real video URL.
          // IMPORTANT: prefer the content-script URL (from API intercept,
          // H.264) over webRequest (which often captures the HEVC stream
          // the page plays by default).
          if (video.platform === 'douyin' && tabId) {
            const deadline = Date.now() + 12000;
            let iter = 0;
            while (Date.now() < deadline) {
              iter++;
              // 1) Ask the content script FIRST — it prefers H.264 URLs
              try {
                const fresh = await chrome.tabs.sendMessage(tabId, { type: 'GET_FRESH_URL' });
                log(
                  `poll iter=${iter}: content-script response: url=${fresh?.url ? fresh.url.substring(0, 80) : '(none)'} videoId=${fresh?.videoId || '(none)'}`,
                );
                if (fresh?.url && !isMseSegment(fresh.url)) {
                  video.videoUrl = fresh.url;
                  log(`poll iter=${iter}: got complete URL from content-script`);
                  break;
                }
              } catch (e) {
                log(`poll iter=${iter}: content-script error:`, String(e));
              }
              // 2) Fallback: webRequest observer (may be HEVC, but better than nothing)
              const observed = tabLatestVideoUrl.get(tabId);
              if (observed && !isMseSegment(observed)) {
                video.videoUrl = observed;
                log(`poll iter=${iter}: webRequest has URL → ${observed.substring(0, 120)}`);
                break;
              }
              await new Promise(r => setTimeout(r, 500));
            }
            if (!video.videoUrl) {
              warn(
                `poll exhausted after ~12s. tabLatestVideoUrl for tab=${tabId}:`,
                tabLatestVideoUrl.get(tabId) || '(none)',
              );
            }
          }

          return await handleDownload(video, tabId);
        }

        case 'DOWNLOAD_FROM_URL': {
          // Pass the active tab ID so URL-input can navigate it
          // instead of opening background tabs or making CORS-prone fetches.
          let activeTabId = sender.tab?.id;
          if (!activeTabId) {
            const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
            activeTabId = tab?.id;
          }
          return await handleDownloadFromUrl(message.url, activeTabId);
        }

        case 'GET_TAB_ID':
          return { tabId: sender.tab?.id };

        case 'GET_LINK_STATUS': {
          const tid = message.tabId || sender.tab?.id;
          const st = tid ? tabLinkState.get(tid) : undefined;
          return st || { status: 'idle', message: '' };
        }

        case 'INJECT_INTERCEPTOR':
          return { success: true };

        default:
          return { success: false };
      }
    } catch (error) {
      console.error('[下载助手] Error:', error);
      return { success: false, error: String(error) };
    }
  };
  handler().then(sendResponse);
  return true;
});

chrome.tabs.onRemoved.addListener(tabId => tabVideos.delete(tabId));

// ==================== Link download state (per-tab progress) ====================
//
// When the user pastes a share link, the background navigates the tab —
// which unmounts and remounts the content-UI.  The fresh SideMenu has no
// idea a download is in progress. We track the state here so it can be
// queried by the new SideMenu instance on mount, and we also push live
// updates via chrome.tabs.sendMessage.

const tabLinkState = new Map<number, { status: string; message: string }>();

function setLinkState(tabId: number, status: string, message: string) {
  if (status === 'idle') {
    tabLinkState.delete(tabId);
  } else {
    tabLinkState.set(tabId, { status, message });
  }
  chrome.tabs.sendMessage(tabId, { type: 'LINK_STATUS', status, message }).catch(() => {});
}

// ==================== Download from manual URL ====================

/**
 * Wait for VIDEO_DETECTED with a valid videoUrl on the given tab, or time out.
 */
function waitForVideoOnTab(tabId: number, timeoutMs: number): Promise<DetectedVideo | null> {
  return new Promise(resolve => {
    let best: DetectedVideo | null = tabVideos.get(tabId) ?? null;

    // Seed from webRequest observer if we already have a URL for this tab.
    // Skip MSE segments — they are audio-only or video-only.
    const seeded = tabLatestVideoUrl.get(tabId);
    if (seeded && !isMseSegment(seeded) && best && !best.videoUrl) best.videoUrl = seeded;

    if (best?.videoUrl && !isMseSegment(best.videoUrl)) {
      resolve(best);
      return;
    }

    let done = false;
    let metadataTimer: ReturnType<typeof setTimeout> | null = null;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearInterval(pollTimer);
      if (metadataTimer) clearTimeout(metadataTimer);
      chrome.runtime.onMessage.removeListener(listener);
      resolve(best);
    };

    // Finish as soon as we see a VIDEO_DETECTED with a usable URL.
    // If the content script sends VIDEO_DETECTED *without* a URL, still
    // store the metadata — the caller (handleDownloadFromUrl) now proceeds
    // to handleDownload which has its own multi-fallback URL resolution.
    // We use metadataTimer: once we have metadata, wait up to 6s more
    // for a URL, then resolve with whatever we have.
    const listener = (msg: { type?: string; data?: DetectedVideo }, sender: chrome.runtime.MessageSender) => {
      if (msg?.type !== 'VIDEO_DETECTED' || sender.tab?.id !== tabId || !msg.data) return;
      best = msg.data;
      if (best.videoUrl && !isMseSegment(best.videoUrl)) {
        finish();
      } else if (!metadataTimer) {
        // Got metadata but no URL yet — give 6 more seconds then bail out
        // with what we have so handleDownload's own fallbacks can try.
        metadataTimer = setTimeout(finish, 6000);
      }
    };
    chrome.runtime.onMessage.addListener(listener);

    // Poll webRequest observer every 500ms — it may capture the URL even
    // when the content script never gets one (MSE playback case).
    const pollTimer = setInterval(() => {
      const obs = tabLatestVideoUrl.get(tabId);
      if (!obs || isMseSegment(obs)) return; // Skip MSE segments
      if (!best) {
        best = {
          platform: 'douyin',
          videoId: 'unknown',
          title: '抖音视频',
          thumbnail: '',
          videoUrl: obs,
          pageUrl: '',
        };
      } else if (!best.videoUrl) {
        best.videoUrl = obs;
      }
      finish();
    }, 500);

    const timer = setTimeout(finish, timeoutMs);
  });
}

/**
 * URL-input download flow.
 *
 * IMPORTANT: we NEVER issue any fetch() to Douyin pages from the service
 * worker — that triggers CORS errors and returns bot-wall HTML with no
 * cookies. Instead we navigate the user's CURRENT tab to the video page
 * and let the MAIN-world interceptor + DOM bridge + content script do the
 * extraction using the browser's own cookie jar and session.
 */
/**
 * Extract the first Douyin / Bilibili / CDN video URL from arbitrary pasted
 * text. Douyin's native share text looks like:
 *
 *   "2.33 06/24 MJI:/ K@W.Zm 如何借助 AI ... https://v.douyin.com/lI1VcHV1UCg/ 复制此链接，打开Dou音搜索..."
 *
 * so we scan the input for the first matching URL and use that. If the user
 * pastes a clean URL, the same regex matches it unchanged.
 *
 * The regex tests CDN hosts first so a direct video URL beats a page URL in
 * share text that happens to contain both.
 */
function extractUrl(text: string): string | undefined {
  if (!text) return undefined;

  const patterns: RegExp[] = [
    // Direct CDN video URL — download immediately path.
    /https?:\/\/[^\s<>"']*\.(?:douyinvod|bytecdntp|bilivideo)\.[^\s<>"']+/i,
    // Douyin short link (v.douyin.com/XXXX or a.douyin.com/XXXX)
    /https?:\/\/[av]\.douyin\.com\/[A-Za-z0-9_-]+\/?/i,
    // Douyin iesdouyin share link
    /https?:\/\/(?:www\.)?iesdouyin\.com\/[^\s<>"']+/i,
    // Douyin full video link
    /https?:\/\/(?:www\.)?douyin\.com\/(?:video|note|user|jingxuan|discover|follow|channel)[^\s<>"']*/i,
    // Bilibili video link
    /https?:\/\/(?:www\.)?bilibili\.com\/video\/[^\s<>"']+/i,
    // Bilibili short link
    /https?:\/\/b23\.tv\/[A-Za-z0-9]+/i,
  ];

  for (const re of patterns) {
    const m = text.match(re);
    if (m) return m[0];
  }
  return undefined;
}

async function handleDownloadFromUrl(
  inputUrl: string,
  activeTabId?: number,
): Promise<{ success: boolean; error?: string }> {
  if (!inputUrl?.trim()) return { success: false, error: '请输入视频链接或分享文本' };

  const url = extractUrl(inputUrl);
  if (!url) {
    return { success: false, error: '未能从输入中识别视频链接，请粘贴分享文本或链接' };
  }
  console.log('[下载助手] Extracted URL from input:', url);

  try {
    // Direct CDN URL — download immediately.
    if (/douyinvod\.com|bytecdntp\.com|bilivideo\.(com|cn)/.test(url)) {
      return await downloadDirect(url, '视频.mp4', activeTabId);
    }

    // ===== Douyin link (short or full) =====
    // We NEVER fetch Douyin from the service worker (CORS + no cookies).
    // Instead: open/navigate a real user tab — the browser handles
    // redirects + cookies, the MAIN-world interceptor captures the
    // aweme/detail response, and the content script reports VIDEO_DETECTED.
    if (/douyin\.com|iesdouyin\.com/.test(url)) {
      let targetTabId: number | undefined;

      // If the user's current tab is already on Douyin, reuse it so we
      // don't hijack an unrelated tab. Otherwise, open a new visible tab.
      if (activeTabId != null) {
        try {
          const cur = await chrome.tabs.get(activeTabId);
          if (cur?.url && /^https?:\/\/[^/]*\bdouyin\.com\b/.test(cur.url)) {
            // CRITICAL: clear ALL stale data for this tab BEFORE navigating.
            // Otherwise waitForVideoOnTab returns the PREVIOUS video's data.
            tabVideos.delete(activeTabId);
            tabLatestVideoUrl.delete(activeTabId);
            await chrome.tabs.update(activeTabId, { url });
            targetTabId = activeTabId;
          }
        } catch {
          /* ignored, fall through to new-tab path */
        }
      }

      if (targetTabId == null) {
        console.log('[下载助手] Opening new tab for extraction:', url);
        const tab = await chrome.tabs.create({ url, active: true });
        if (tab.id == null) return { success: false, error: '无法创建标签页' };
        targetTabId = tab.id;
      } else {
        console.log('[下载助手] Reusing active Douyin tab, navigating to:', url);
      }

      // Push progress to the tab's SideMenu so the user knows we're working.
      setLinkState(targetTabId, 'detecting', '正在打开视频页面...');

      const video = await waitForVideoOnTab(targetTabId, 25000);
      if (!video) {
        setLinkState(targetTabId, 'error', '未能检测到视频');
        setTimeout(() => setLinkState(targetTabId!, 'idle', ''), 4000);
        return {
          success: false,
          error: '视频页面已打开但未能检测到视频信息，请手动刷新页面后重试',
        };
      }

      setLinkState(targetTabId, 'downloading', '正在解析并下载...');

      const result = await handleDownload(video, targetTabId);

      if (result.success) {
        setLinkState(targetTabId, 'done', '下载已开始!');
        setTimeout(() => setLinkState(targetTabId!, 'idle', ''), 4000);
      } else {
        setLinkState(targetTabId, 'error', result.error || '下载失败');
        setTimeout(() => setLinkState(targetTabId!, 'idle', ''), 5000);
      }
      return result;
    }

    // ===== Bilibili link =====
    const biliMatch = url.match(/bilibili\.com\/video\/(BV[\w]+)/i);
    if (biliMatch) {
      const video: DetectedVideo = {
        platform: 'bilibili',
        videoId: biliMatch[1],
        title: 'Bilibili视频',
        thumbnail: '',
        bvid: biliMatch[1],
        pageUrl: url,
      };
      return await handleDownload(video, activeTabId);
    }

    return { success: false, error: '不支持的链接格式，请粘贴抖音或B站视频链接' };
  } catch (e) {
    console.error('[下载助手] URL download error:', e);
    return { success: false, error: `解析链接失败: ${e}` };
  }
}

// ==================== Download Logic ====================

function sanitizeFilename(title: string): string {
  return (
    title
      // eslint-disable-next-line no-control-regex -- stripping NUL..US from filenames is the point
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .substring(0, 80) || '视频'
  );
}

/**
 * Cheap URL-shape check: rules OUT obvious non-video URLs without any
 * network round-trip. The real content-type verification happens in
 * verifyIsVideo() below.
 */
function isLikelyVideoUrl(url: string): boolean {
  if (typeof url !== 'string') return false;
  if (!/^https?:\/\//i.test(url)) return false;
  // Reject byteimg.com (image CDN) and anything clearly not video
  if (/\bbyteimg\.com\b|\bdouyinpic\.com\b/i.test(url)) return false;
  if (/\.(?:jpe?g|png|gif|webp|svg|vtt|srt|ass|json|html?|xml|m3u8|js|css)(?:\?|$)/i.test(url)) return false;
  return (
    /\bdouyinvod\.com\b/i.test(url) ||
    /\bbytecdntp\.com\b/i.test(url) ||
    /\bbilivideo\.(com|cn)\b/i.test(url) ||
    /\bixigua\.com\b/i.test(url) ||
    /\.mp4(?:\?|$)/i.test(url)
  );
}

/**
 * Issue a lightweight HEAD/Range request and verify the response's
 * Content-Type is actually a video. This catches the case where a URL
 * LOOKS like a video (right host, .mp4 in path) but the server returns
 * HTML (e.g. an auth wall, "service unavailable" page, or expired token).
 *
 * Some CDNs reject HEAD — we fall back to a ranged GET for the first byte,
 * which still only transfers a handful of bytes and gives us the headers.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- retained as a debugging hook
async function verifyIsVideo(
  url: string,
): Promise<{ ok: boolean; contentType: string; status?: number; reason?: string; method?: string }> {
  const tryRequest = async (init: RequestInit, method: string) => {
    try {
      log(`verifyIsVideo ${method} → ${url.substring(0, 120)}`);
      const resp = await fetch(url, init);
      const ct = (resp.headers.get('Content-Type') || '').toLowerCase();
      const cl = resp.headers.get('Content-Length') || '(none)';
      const cr = resp.headers.get('Content-Range') || '(none)';
      log(
        `verifyIsVideo ${method} ← status=${resp.status} ok=${resp.ok} content-type="${ct}" content-length=${cl} content-range=${cr}`,
      );

      if (!resp.ok && resp.status !== 206) {
        return { ok: false, contentType: ct, status: resp.status, method, reason: `HTTP ${resp.status}` };
      }
      if (ct.startsWith('video/') || ct === 'application/octet-stream' || ct.startsWith('binary/')) {
        return { ok: true, contentType: ct, status: resp.status, method };
      }
      if (ct.startsWith('text/') || ct.startsWith('application/json')) {
        return { ok: false, contentType: ct, status: resp.status, method, reason: `非视频响应 (Content-Type: ${ct})` };
      }
      if (!ct) {
        return { ok: true, contentType: '', status: resp.status, method };
      }
      return { ok: true, contentType: ct, status: resp.status, method };
    } catch (e) {
      log(`verifyIsVideo ${method} threw:`, String(e));
      return { ok: false, contentType: '', method, reason: String(e) };
    }
  };

  // 1. HEAD (cheapest)
  const head = await tryRequest({ method: 'HEAD', redirect: 'follow' }, 'HEAD');
  if (head.ok) return head;
  // If HEAD returned a definitive non-video content-type, trust it
  if (head.contentType && (head.contentType.startsWith('text/') || head.contentType.startsWith('application/json'))) {
    return head;
  }

  // 2. Some CDNs don't support HEAD — ranged GET for 1 byte
  return await tryRequest({ method: 'GET', headers: { Range: 'bytes=0-0' }, redirect: 'follow' }, 'GET[Range]');
}

async function handleDownload(video: DetectedVideo, tabId?: number): Promise<{ success: boolean; error?: string }> {
  try {
    log('handleDownload enter', {
      platform: video.platform,
      videoId: video.videoId,
      title: video.title,
      tabId,
      hasVideoUrl: !!video.videoUrl,
    });

    const filename = `${sanitizeFilename(video.title)}.mp4`;

    // Bilibili: use DASH format (no watermark) with video+audio remuxing
    if (video.platform === 'bilibili') {
      const dash = await resolveBilibiliDash(video);
      if (!dash) {
        return { success: false, error: '无法获取B站视频下载地址，请刷新页面重试。' };
      }
      return await downloadBilibiliDash(dash.videoUrl, dash.audioUrl, filename, tabId);
    }

    // Douyin: resolve single video URL
    const videoUrl: string | undefined = await resolveDouyinUrl(video, tabId);

    log('handleDownload resolved URL:', videoUrl ? videoUrl.substring(0, 150) : '(none)');

    if (!videoUrl) {
      const observed = tabId != null ? tabLatestVideoUrl.get(tabId) : undefined;
      err('handleDownload FAIL: no URL. video.videoUrl=', video.videoUrl, 'webRequest captured=', observed);
      return {
        success: false,
        error: '无法获取视频下载地址。请让视频完整播放 5 秒后再点下载，或刷新页面后重试。',
      };
    }

    if (!isLikelyVideoUrl(videoUrl)) {
      err('handleDownload FAIL: URL failed shape check:', videoUrl);
      return { success: false, error: '未能从页面中提取到有效视频地址，请刷新视频页面后重试。' };
    }

    // Primary: downloadViaOffscreen — uses an offscreen document to fetch the
    // video (gets Referer from declarativeNetRequest session rules) and creates
    // a Blob URL (URL.createObjectURL is available in offscreen DOM context).
    // Works for ANY file size with no base64 conversion or string limits.
    log('handleDownload (douyin) → downloadViaOffscreen (primary path)');
    const r1 = await downloadViaOffscreen(videoUrl, filename, tabId);
    if (r1.success) return r1;

    // Fallback: try a fresh URL
    warn('handleDownload: first attempt failed:', r1.error, '→ trying fresh URL');
    if (tabId != null) {
      tabLatestVideoUrl.delete(tabId);

      let freshUrl: string | undefined;
      const deadline = Date.now() + 6000;
      while (Date.now() < deadline) {
        const obs = tabLatestVideoUrl.get(tabId);
        if (obs && obs !== videoUrl) {
          freshUrl = obs;
          break;
        }
        try {
          const fresh = await chrome.tabs.sendMessage(tabId, { type: 'GET_FRESH_URL' });
          if (fresh?.url && fresh.url !== videoUrl) {
            freshUrl = fresh.url;
            break;
          }
        } catch {
          /* ignore */
        }
        await new Promise(r => setTimeout(r, 500));
      }

      if (freshUrl && isLikelyVideoUrl(freshUrl)) {
        log('handleDownload: retrying with fresh URL →', freshUrl.substring(0, 120));
        const r2 = await downloadViaOffscreen(cleanDouyinUrl(freshUrl), filename, tabId);
        if (r2.success) return r2;
      } else {
        warn('handleDownload: no fresh URL available for retry');
      }
    }

    return {
      success: false,
      error: '视频地址已过期或无法访问。请刷新页面，让视频重新播放后再点下载。',
    };
  } catch (error) {
    err('handleDownload uncaught:', error);
    return { success: false, error: `下载失败: ${error}` };
  }
}

async function downloadDirect(
  videoUrl: string,
  filename: string,
  tabId?: number,
): Promise<{ success: boolean; error?: string }> {
  log('chrome.downloads.download →', { url: videoUrl.substring(0, 150), filename, saveAs: true });
  const downloadId = await chrome.downloads.download({
    url: videoUrl,
    filename: filename,
    saveAs: true,
  });
  log('chrome.downloads.download ← downloadId=', downloadId);

  if (!downloadId) {
    throw new Error('Download failed to start (downloadId undefined)');
  }

  if (tabId != null) downloadToTab.set(downloadId, tabId);

  log('Direct download queued, id:', downloadId, 'filename:', filename);
  return { success: true };
}

/**
 * Download via an offscreen document that has URL.createObjectURL.
 * The offscreen document's fetch() gets Referer injected by declarativeNetRequest
 * session rules (tabIds: -1, since the document is not in any tab).
 * Works for ANY file size — no base64 conversion, no string limits.
 */
async function downloadViaOffscreen(
  videoUrl: string,
  filename: string,
  tabId?: number,
): Promise<{ success: boolean; error?: string }> {
  log('downloadViaOffscreen: ensuring offscreen document exists…');

  // Create offscreen document if it doesn't exist
  try {
    const contexts = await (
      chrome.runtime as unknown as { getContexts(f: { contextTypes: string[] }): Promise<unknown[]> }
    ).getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
    if (!contexts || contexts.length === 0) {
      await chrome.offscreen.createDocument({
        url: 'offscreen.html',
        reasons: [chrome.offscreen.Reason.BLOBS],
        justification: 'Create Blob URL for video download (service workers lack URL.createObjectURL)',
      });
      log('downloadViaOffscreen: offscreen document created');
    }
  } catch {
    // getContexts might not exist in older Chrome — try creating directly
    try {
      await chrome.offscreen.createDocument({
        url: 'offscreen.html',
        reasons: [chrome.offscreen.Reason.BLOBS],
        justification: 'Create Blob URL for video download',
      });
    } catch {
      /* already exists, ignore */
    }
  }

  // Ask offscreen document to fetch the video and create a Blob URL
  log('downloadViaOffscreen: requesting fetch + blob URL…');
  const result = (await chrome.runtime.sendMessage({
    target: 'offscreen',
    action: 'fetch-blob-url',
    url: videoUrl,
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    },
  })) as { blobUrl?: string; error?: string };

  if (result?.error) {
    err('downloadViaOffscreen: offscreen returned error:', result.error);
    return { success: false, error: `下载失败: ${result.error}` };
  }
  if (!result?.blobUrl) {
    err('downloadViaOffscreen: no blob URL returned');
    return { success: false, error: '下载失败: 未能创建下载链接' };
  }

  log('downloadViaOffscreen: blob URL ready, triggering download…');
  const dlId = await chrome.downloads.download({ url: result.blobUrl, filename, saveAs: true });
  log('downloadViaOffscreen: download queued, id=', dlId);
  if (dlId && tabId != null) downloadToTab.set(dlId, tabId);

  // Revoke blob URL after 2 minutes
  setTimeout(async () => {
    try {
      await chrome.runtime.sendMessage({ target: 'offscreen', action: 'revoke-blob-url', url: result.blobUrl });
    } catch {
      /* ignore */
    }
  }, 120_000);

  return { success: true };
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars -- retained as base64 fallback for debugging
async function downloadViaBase64(
  videoUrl: string,
  filename: string,
  platform: 'douyin' | 'bilibili',
  tabId?: number,
): Promise<{ success: boolean; error?: string }> {
  log(`downloadViaBase64 enter platform=${platform} url=${videoUrl.substring(0, 120)}`);

  let resp: Response;
  try {
    resp = await fetch(videoUrl, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      },
    });
  } catch (e) {
    err('downloadViaBase64 fetch threw:', e);
    return { success: false, error: `网络请求失败: ${e}` };
  }

  const ct = (resp.headers.get('Content-Type') || '').toLowerCase();
  const cl = resp.headers.get('Content-Length') || '?';
  log(`downloadViaBase64 response: status=${resp.status} content-type="${ct}" content-length=${cl}`);

  if (resp.status === 403) {
    warn('downloadViaBase64: CDN returned 403 — token expired or Referer rejected');
    return { success: false, error: '视频地址已过期 (403)，正在尝试刷新...' };
  }

  if (!resp.ok) {
    err('downloadViaBase64: HTTP error', resp.status);
    return { success: false, error: `视频下载失败 (HTTP ${resp.status})` };
  }

  if (ct.includes('text/html') || ct.includes('application/json') || ct.includes('text/xml')) {
    warn('downloadViaBase64: server returned non-video content-type:', ct);
    return { success: false, error: `服务器返回了非视频内容 (${ct})` };
  }

  const buffer = await resp.arrayBuffer();
  const bytes = new Uint8Array(buffer);

  if (bytes.length < 5000) {
    warn('downloadViaBase64: response too small:', bytes.length, 'bytes — probably an error page');
    return { success: false, error: `下载的内容太小 (${bytes.length} 字节)，可能是错误页面` };
  }

  // Douyin videos are typically 5-100+ MB. A file under 1 MB is almost
  // certainly an MSE init segment or audio-only chunk, not a complete video.
  if (platform === 'douyin' && bytes.length < 1_000_000) {
    warn(
      `downloadViaBase64: file only ${(bytes.length / 1024).toFixed(0)} KB — too small for a Douyin video (MSE segment?)`,
    );
    return {
      success: false,
      error: `下载的文件只有 ${(bytes.length / 1024).toFixed(0)} KB，不是完整视频（可能是 MSE 分片）`,
    };
  }

  // Quick magic-byte check: MP4 files start with a "ftyp" box.
  // Bytes 4-7 should be "ftyp" (0x66, 0x74, 0x79, 0x70).
  const hasFtyp = bytes.length > 8 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70;
  if (!hasFtyp && ct !== 'application/octet-stream') {
    // Also accept files that start with 0x00 0x00 (some MP4 variants)
    const looksLikeVideo = bytes[0] === 0x00 && bytes[1] === 0x00;
    if (!looksLikeVideo) {
      warn(
        'downloadViaBase64: file does not start with ftyp box, first bytes:',
        Array.from(bytes.slice(0, 16))
          .map(b => b.toString(16).padStart(2, '0'))
          .join(' '),
      );
      return { success: false, error: '下载的文件不像是有效 MP4 视频' };
    }
  }

  const sizeMB = (bytes.length / 1024 / 1024).toFixed(1);

  // Service workers don't have URL.createObjectURL, so we must convert to
  // a base64 data: URL. V8's max string length (~536 M chars) limits this
  // to files under ~400 MB. For larger files the caller should use
  // downloadDirect() instead.
  const MAX_BASE64_BYTES = 350_000_000; // ~350 MB → ~467 MB base64 → safe
  if (bytes.length > MAX_BASE64_BYTES) {
    warn(`downloadViaBase64: file too large for in-memory base64 (${sizeMB} MB), caller should use downloadDirect`);
    return { success: false, error: 'TOO_LARGE' };
  }

  log(`downloadViaBase64: fetched ${sizeMB} MB, ftyp=${hasFtyp}, converting to data URL…`);

  let binary = '';
  const chunkSize = 8192;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode.apply(null, Array.from(chunk));
  }
  const dataUrl = `data:video/mp4;base64,${btoa(binary)}`;

  log(`downloadViaBase64: data URL ready (${(dataUrl.length / 1024 / 1024).toFixed(1)} MB base64), triggering save…`);
  const dlId = await chrome.downloads.download({ url: dataUrl, filename, saveAs: true });
  log('downloadViaBase64: download queued, id=', dlId);
  if (dlId && tabId != null) downloadToTab.set(dlId, tabId);
  return { success: true };
}

// ==================== Direct page-state extraction ====================

/**
 * Last resort: inject code into the page's MAIN world via
 * chrome.scripting.executeScript to read _ROUTER_DATA, __pace_f,
 * and other globals that Douyin stores video metadata in.
 *
 * This bypasses the MAIN-world content script entirely — no fetch/XHR
 * hooks needed, no postMessage, no race condition. It runs synchronously
 * in the page's JS context and returns a clean H.264 video URL if found.
 */
async function extractUrlViaScripting(tabId: number): Promise<string | undefined> {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: false },
      world: 'MAIN' as chrome.scripting.ExecutionWorld,
      func: () => {
        // Deep search for play_addr_h264 / download_addr / play_addr
        function find(obj: unknown, depth: number): string | null {
          if (depth > 12 || !obj || typeof obj !== 'object') return null;
          const rec = obj as Record<string, unknown>;
          // Prefer H.264 (compatible) over HEVC
          for (const key of ['play_addr_h264', 'h264_play_addr', 'download_addr', 'play_addr_lowbr', 'play_addr']) {
            const addr = rec[key] as Record<string, unknown> | undefined;
            if (addr && typeof addr === 'object') {
              const list = addr.url_list;
              if (Array.isArray(list) && typeof list[0] === 'string' && (list[0] as string).startsWith('http')) {
                return list[0] as string;
              }
            }
          }
          // Any field with "_addr" suffix that has url_list (catch new field names)
          for (const [key, val] of Object.entries(rec)) {
            if (/_addr/i.test(key) && val && typeof val === 'object' && !/audio/i.test(key)) {
              const list = (val as Record<string, unknown>).url_list;
              if (Array.isArray(list) && typeof list[0] === 'string' && (list[0] as string).startsWith('http')) {
                return list[0] as string;
              }
            }
          }
          // Any url_list containing CDN video URLs
          if (rec.url_list && Array.isArray(rec.url_list)) {
            for (const u of rec.url_list) {
              if (
                typeof u === 'string' &&
                /douyinvod\.com|bytecdntp\.com/i.test(u as string) &&
                (u as string).startsWith('http')
              ) {
                return u as string;
              }
            }
          }
          for (const v of Object.values(rec)) {
            if (v && typeof v === 'object') {
              const r = find(v, depth + 1);
              if (r) return r;
            }
          }
          return null;
        }

        const w = window as unknown as Record<string, unknown>;

        // 1. _ROUTER_DATA (main SPA state)
        if (w._ROUTER_DATA) {
          const url = find(w._ROUTER_DATA, 0);
          if (url) return url;
        }

        // 2. __pace_f (Douyin's hydration data, array of [id, jsonString] pairs)
        const pf = w.__pace_f;
        if (Array.isArray(pf)) {
          for (const entry of pf) {
            try {
              const str = Array.isArray(entry) ? entry[1] : entry;
              if (typeof str !== 'string' || str.length < 100) continue;
              const data = JSON.parse(str);
              const url = find(data, 0);
              if (url) return url;
            } catch {
              /* ignore parse errors */
            }
          }
        }

        // 3. RENDER_DATA script tag (legacy SSR)
        const el = document.getElementById('RENDER_DATA');
        if (el?.textContent) {
          try {
            const decoded = decodeURIComponent(el.textContent);
            const data = JSON.parse(decoded);
            const url = find(data, 0);
            if (url) return url;
          } catch {
            /* ignore */
          }
        }

        // 4. SSR_HYDRATED_DATA / __INITIAL_STATE__
        for (const key of ['SSR_HYDRATED_DATA', '__INITIAL_STATE__', '__NEXT_DATA__']) {
          if (w[key]) {
            const url = find(w[key], 0);
            if (url) return url;
          }
        }

        // 5. Scan <video> elements for CDN URLs
        try {
          const videos = document.querySelectorAll('video');
          for (const v of videos) {
            const src = v.currentSrc || v.src || v.getAttribute('src') || '';
            if (
              src &&
              src.startsWith('http') &&
              !src.startsWith('blob:') &&
              /douyinvod\.com|bytecdntp\.com/i.test(src)
            ) {
              return src;
            }
          }
        } catch {
          /* ignore */
        }

        // 6. Scan all <script> tags for embedded video URLs (some pages embed data inline)
        try {
          const scripts = document.querySelectorAll('script[type="application/json"], script:not([src])');
          for (const s of scripts) {
            const text = s.textContent || '';
            if (text.length < 200 || text.length > 5_000_000) continue;
            if (!text.includes('play_addr') && !text.includes('douyinvod')) continue;
            try {
              const data = JSON.parse(text.startsWith('%') ? decodeURIComponent(text) : text);
              const url = find(data, 0);
              if (url) return url;
            } catch {
              /* ignore parse errors */
            }
          }
        } catch {
          /* ignore */
        }

        return null;
      },
    });

    const url = results?.[0]?.result;
    if (typeof url === 'string' && url.startsWith('http')) {
      log('extractUrlViaScripting: found URL →', url.substring(0, 150));
      return url;
    }
    warn('extractUrlViaScripting: no URL found in page state');
    return undefined;
  } catch (e) {
    err('extractUrlViaScripting error:', e);
    return undefined;
  }
}

/**
 * Proactively call Douyin's aweme detail API from within the page context
 * (which has cookies/session) to get the H.264 video URL.
 *
 * This is the most reliable method because it doesn't depend on intercepting
 * Douyin's own API calls — we make our own.
 */
async function fetchAwemeDetailViaScripting(tabId: number, videoId: string): Promise<string | undefined> {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: false },
      world: 'MAIN' as chrome.scripting.ExecutionWorld,
      args: [videoId],
      func: async (vid: string) => {
        function find(obj: unknown, depth: number): string | null {
          if (depth > 12 || !obj || typeof obj !== 'object') return null;
          const rec = obj as Record<string, unknown>;
          for (const key of ['play_addr_h264', 'h264_play_addr', 'download_addr', 'play_addr_lowbr', 'play_addr']) {
            const addr = rec[key] as Record<string, unknown> | undefined;
            if (addr && typeof addr === 'object') {
              const list = addr.url_list;
              if (Array.isArray(list) && typeof list[0] === 'string' && (list[0] as string).startsWith('http')) {
                return list[0] as string;
              }
            }
          }
          for (const [key, val] of Object.entries(rec)) {
            if (/_addr/i.test(key) && val && typeof val === 'object' && !/audio/i.test(key)) {
              const list = (val as Record<string, unknown>).url_list;
              if (Array.isArray(list) && typeof list[0] === 'string' && (list[0] as string).startsWith('http')) {
                return list[0] as string;
              }
            }
          }
          for (const v of Object.values(rec)) {
            if (v && typeof v === 'object') {
              const r = find(v, depth + 1);
              if (r) return r;
            }
          }
          return null;
        }

        try {
          const apiUrl = `https://www.douyin.com/aweme/v1/web/aweme/detail/?device_platform=webapp&aid=6383&channel=channel_pc_web&aweme_id=${vid}&pc_client_type=1&version_code=190500&version_name=19.5.0&cookie_enabled=true&browser_language=zh-CN&browser_platform=Win32&browser_name=Chrome&browser_online=true&engine_name=Blink&os_name=Windows&os_version=10&platform=PC&downlink=10&effective_type=4g`;
          const resp = await fetch(apiUrl, {
            method: 'GET',
            credentials: 'include',
            headers: { Accept: 'application/json' },
          });
          if (!resp.ok) return null;
          const data = await resp.json();
          return find(data, 0);
        } catch {
          return null;
        }
      },
    });

    const url = results?.[0]?.result;
    if (typeof url === 'string' && url.startsWith('http')) {
      log('fetchAwemeDetailViaScripting: found URL →', url.substring(0, 150));
      return url;
    }
    warn('fetchAwemeDetailViaScripting: no URL found from API');
    return undefined;
  } catch (e) {
    err('fetchAwemeDetailViaScripting error:', e);
    return undefined;
  }
}

// ==================== Douyin URL Resolution ====================

function cleanDouyinUrl(url: string): string {
  return url
    .replace(/\\u002F/g, '/')
    .replace(/\\\//g, '/')
    .replace(/\/playwm\//g, '/play/');
}

/**
 * Resolve the download URL for a Douyin video.
 *
 * Priority:
 *   1. URL captured by the MAIN-world interceptor (fetch/XHR of aweme/detail).
 *   2. URL observed by chrome.webRequest (the actual CDN request the
 *      browser makes when <video> or MSE loads media) — this catches the
 *      case where Douyin plays via MSE and no aweme/detail fetch happens.
 *
 * We never issue any fetch() to Douyin from the service worker — that
 * triggers CORS errors and returns bot-wall HTML without cookies.
 */
/**
 * Returns true if a URL is an MSE segment rather than a complete video file.
 * MSE segments (video-only or audio-only) produce broken downloads
 * (e.g. 0.5 MB with sound but no picture, or vice versa).
 */
function isMseSegment(url: string): boolean {
  // Matches /media-video..., /media-audio..., /media-init... in path.
  // Douyin uses patterns like /media-audio-und-mp4a/ or /media-video-avc1/ etc.
  return /\/media-(?:video|audio|init)/i.test(url);
}

async function resolveDouyinUrl(video: DetectedVideo, tabId?: number): Promise<string | undefined> {
  log(
    'resolveDouyinUrl enter. video.videoUrl=',
    video.videoUrl ? video.videoUrl.substring(0, 150) : '(none)',
    'tabId=',
    tabId,
  );

  // Priority 1: content-script URL (from API interception — usually H.264).
  if (video.videoUrl && video.videoUrl.startsWith('http') && !video.videoUrl.startsWith('blob:')) {
    if (isMseSegment(video.videoUrl)) {
      warn('resolveDouyinUrl: content-script URL is an MSE segment, skipping:', video.videoUrl.substring(0, 120));
    } else {
      const cleaned = cleanDouyinUrl(video.videoUrl);
      log('resolveDouyinUrl → using content-script URL (cleaned):', cleaned.substring(0, 150));
      return cleaned;
    }
  }

  // Priority 2: direct page-state extraction via chrome.scripting.executeScript.
  // Reads _ROUTER_DATA, __pace_f, RENDER_DATA etc. + <video> elements + scripts.
  // Searches for H.264 URLs first (play_addr_h264), avoiding HEVC.
  if (tabId != null) {
    log('resolveDouyinUrl: trying direct page-state extraction via chrome.scripting…');
    const injected = await extractUrlViaScripting(tabId);
    if (injected && !isMseSegment(injected)) {
      const cleaned = cleanDouyinUrl(injected);
      log('resolveDouyinUrl → using URL from chrome.scripting:', cleaned.substring(0, 150));
      return cleaned;
    }
    if (injected) warn('resolveDouyinUrl: scripting returned MSE segment, skipping');
  }

  // Priority 3: proactive API fetch — call Douyin's aweme detail API from
  // within the page context (has cookies) to get the H.264 URL directly.
  if (tabId != null && video.videoId) {
    log('resolveDouyinUrl: trying proactive API fetch for videoId', video.videoId);
    const apiUrl = await fetchAwemeDetailViaScripting(tabId, video.videoId);
    if (apiUrl && !isMseSegment(apiUrl)) {
      const cleaned = cleanDouyinUrl(apiUrl);
      log('resolveDouyinUrl → using URL from proactive API fetch:', cleaned.substring(0, 150));
      return cleaned;
    }
  }

  // Priority 4: webRequest observer — LAST RESORT.
  // This captures whatever URL the player is actually loading, which is often
  // HEVC. Only use when all H.264-preferred sources have failed.
  if (tabId != null) {
    const observed = tabLatestVideoUrl.get(tabId);
    if (observed) {
      if (isMseSegment(observed)) {
        warn('resolveDouyinUrl: webRequest URL is MSE segment, skipping:', observed.substring(0, 120));
      } else {
        const cleaned = cleanDouyinUrl(observed);
        warn('resolveDouyinUrl → using webRequest URL (may be HEVC):', cleaned.substring(0, 150));
        return cleaned;
      }
    }
    warn('resolveDouyinUrl: no usable webRequest URL for tab', tabId);
  }

  warn('resolveDouyinUrl FAIL: no complete video URL for videoId', video.videoId);
  return undefined;
}

// ==================== Bilibili URL Resolution (DASH) ====================

interface BilibiliDashResult {
  videoUrl: string;
  audioUrl: string;
}

async function resolveBilibiliDash(video: DetectedVideo): Promise<BilibiliDashResult | undefined> {
  try {
    let bvid = video.bvid;
    let cid = video.cid;

    if (!bvid) {
      const m = video.pageUrl.match(/\/video\/(BV[\w]+)/i);
      bvid = m?.[1];
    }
    if (!bvid) return undefined;

    if (!cid) {
      log('Fetching cid for', bvid);
      const r = await fetch(`https://api.bilibili.com/x/web-interface/view?bvid=${bvid}`, {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        },
      });
      const d = await r.json();
      if (d.code !== 0) {
        err('View API error:', d.code, d.message);
        return undefined;
      }
      cid = d.data?.cid || d.data?.pages?.[0]?.cid;
    }
    if (!cid) {
      err('No cid found');
      return undefined;
    }

    // fnval=16 → DASH format: separate video+audio streams, NO watermark.
    // fnval=0 (old durl format) embeds a "用户名 bilibili" watermark overlay.
    log('Fetching DASH playurl for bvid:', bvid, 'cid:', cid);

    const r = await fetch(`https://api.bilibili.com/x/player/playurl?bvid=${bvid}&cid=${cid}&qn=80&fnval=16&fourk=0`, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      },
    });
    const d = await r.json();

    if (d.code !== 0) {
      err('Playurl API error:', d.code, d.message);
      return undefined;
    }

    const dash = d.data?.dash;
    if (!dash) {
      warn('No DASH data in playurl response, falling back');
      return undefined;
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    type DashStream = Record<string, any>;

    // Select best H.264 video (codecid 7) — compatible with all players
    const h264Streams = ((dash.video || []) as DashStream[]).filter((v: DashStream) => v.codecid === 7);
    h264Streams.sort((a: DashStream, b: DashStream) => (b.bandwidth || 0) - (a.bandwidth || 0));
    const bestVideo: DashStream | undefined = h264Streams[0] || (dash.video as DashStream[])?.[0];

    // Select best audio stream (highest bandwidth = best quality)
    const audioStreams = (dash.audio || []) as DashStream[];
    audioStreams.sort((a: DashStream, b: DashStream) => (b.bandwidth || 0) - (a.bandwidth || 0));
    const bestAudio: DashStream | undefined = audioStreams[0];

    if (!bestVideo || !bestAudio) {
      err('DASH missing video or audio stream:', !!bestVideo, !!bestAudio);
      return undefined;
    }

    const videoUrl = bestVideo.baseUrl || bestVideo.base_url || bestVideo.backupUrl?.[0] || bestVideo.backup_url?.[0];
    const audioUrl = bestAudio.baseUrl || bestAudio.base_url || bestAudio.backupUrl?.[0] || bestAudio.backup_url?.[0];

    if (!videoUrl || !audioUrl) {
      err('DASH streams missing URLs');
      return undefined;
    }

    log('DASH resolved: video bw=', bestVideo.bandwidth, 'codec=', bestVideo.codecs, 'audio bw=', bestAudio.bandwidth);
    return { videoUrl, audioUrl };
  } catch (e) {
    err('Bilibili DASH error:', e);
    return undefined;
  }
}

/**
 * Download Bilibili DASH streams: fetch video+audio separately, remux into
 * a single MP4, and save. The service-worker fetch() gets the Referer header
 * injected by declarativeNetRequest session rules (tabIds=[-1]).
 */
async function downloadBilibiliDash(
  videoUrl: string,
  audioUrl: string,
  filename: string,
  tabId?: number,
): Promise<{ success: boolean; error?: string }> {
  const ua =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

  // Fetch video and audio in parallel
  log('downloadBilibiliDash: fetching video + audio...');
  let videoResp: Response, audioResp: Response;
  try {
    [videoResp, audioResp] = await Promise.all([
      fetch(videoUrl, { headers: { 'User-Agent': ua } }),
      fetch(audioUrl, { headers: { 'User-Agent': ua } }),
    ]);
  } catch (e) {
    err('downloadBilibiliDash: fetch failed:', e);
    return { success: false, error: `视频流下载失败: ${e}` };
  }

  if (!videoResp.ok) return { success: false, error: `视频流下载失败 (HTTP ${videoResp.status})` };
  if (!audioResp.ok) return { success: false, error: `音频流下载失败 (HTTP ${audioResp.status})` };

  const vCt = (videoResp.headers.get('Content-Type') || '').toLowerCase();
  const aCt = (audioResp.headers.get('Content-Type') || '').toLowerCase();
  if (vCt.includes('text/html') || aCt.includes('text/html')) {
    warn('downloadBilibiliDash: server returned HTML instead of media');
    return { success: false, error: '服务器返回了非视频内容，请刷新页面重试' };
  }

  const videoData = new Uint8Array(await videoResp.arrayBuffer());
  const audioData = new Uint8Array(await audioResp.arrayBuffer());

  const vMB = (videoData.length / 1024 / 1024).toFixed(1);
  const aMB = (audioData.length / 1024 / 1024).toFixed(1);
  log(`downloadBilibiliDash: video ${vMB}MB, audio ${aMB}MB → remuxing...`);

  if (videoData.length < 5000) {
    return { success: false, error: `视频流太小 (${videoData.length} 字节)，可能是错误页面` };
  }

  // Remux video + audio into single MP4
  let merged: Uint8Array;
  try {
    merged = remuxMp4(videoData, audioData);
  } catch (e) {
    err('downloadBilibiliDash: remux failed:', e);
    return { success: false, error: `视频音频合并失败: ${e}` };
  }

  const mergedMB = (merged.length / 1024 / 1024).toFixed(1);
  log(`downloadBilibiliDash: remuxed → ${mergedMB}MB, converting to data URL...`);

  let binary = '';
  const chunkSize = 8192;
  for (let i = 0; i < merged.length; i += chunkSize) {
    const chunk = merged.subarray(i, Math.min(i + chunkSize, merged.length));
    binary += String.fromCharCode.apply(null, Array.from(chunk));
  }
  const dataUrl = `data:video/mp4;base64,${btoa(binary)}`;

  log(`downloadBilibiliDash: data URL ready (${(dataUrl.length / 1024 / 1024).toFixed(1)}MB), saving...`);
  const dlId = await chrome.downloads.download({ url: dataUrl, filename, saveAs: true });
  log('downloadBilibiliDash: download queued, id=', dlId);
  if (dlId && tabId != null) downloadToTab.set(dlId, tabId);
  return { success: true };
}

// ==================== Init ====================

log(
  'Background service worker loaded. Version check: webRequest=media+xhr+other, verify Content-Type, full logging enabled.',
);
