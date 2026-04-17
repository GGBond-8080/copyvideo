/* eslint-env browser */
/* global chrome, fetch, Blob, URL */
// Offscreen document for creating Blob URLs from fetched video data.
// Service workers don't have URL.createObjectURL, but offscreen documents do.
// The fetch() here gets Referer injected by declarativeNetRequest session rules
// (tabIds: -1) since this document is not in any tab.

const blobUrls = new Map();

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.target !== 'offscreen') return false;

  if (msg.action === 'fetch-blob-url') {
    (async () => {
      try {
        const resp = await fetch(msg.url, {
          headers: msg.headers || {},
        });
        if (!resp.ok) {
          sendResponse({ error: 'HTTP ' + resp.status });
          return;
        }
        const ct = (resp.headers.get('Content-Type') || '').toLowerCase();
        if (ct.includes('text/html')) {
          sendResponse({ error: 'Server returned HTML instead of video' });
          return;
        }
        const blob = new Blob([await resp.arrayBuffer()], { type: 'video/mp4' });
        const blobUrl = URL.createObjectURL(blob);
        blobUrls.set(blobUrl, true);
        sendResponse({ blobUrl: blobUrl });
      } catch (e) {
        sendResponse({ error: String(e) });
      }
    })();
    return true;
  }

  if (msg.action === 'revoke-blob-url') {
    try {
      if (blobUrls.has(msg.url)) {
        URL.revokeObjectURL(msg.url);
        blobUrls.delete(msg.url);
      }
    } catch {
      /* ignore */
    }
    sendResponse({ ok: true });
    return false;
  }

  return false;
});
