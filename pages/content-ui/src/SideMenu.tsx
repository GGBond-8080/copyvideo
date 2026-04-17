/* eslint-disable func-style, jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions, jsx-a11y/mouse-events-have-key-events, import-x/exports-last -- floating menu is mouse-first; helpers reference each other */
/**
 * SideMenu - Right-side floating menu for video download extension.
 *
 * Layout (top → bottom):
 *   • Grip handle (only this is draggable — keeps buttons clickable)
 *   • Button 1: Scan & Download   - detect video on page and auto-download
 *   • Button 2: Paste Link        - open input panel for share-link download
 *   • Button 3: Direct Download   - download already-detected video
 *
 * The grip is intentionally the sole drag target. When the entire container
 * was draggable, a few pixels of cursor wobble during a normal button click
 * (common on touchpads) was enough to trip the drag-vs-click threshold and
 * swallow the click — which manifested as "buttons don't work" on Douyin.
 */

import { useState, useEffect, useRef, useCallback } from 'react';

function isContextValid(): boolean {
  try {
    return !!chrome.runtime?.id;
  } catch {
    return false;
  }
}

type ActiveState = {
  button: 1 | 2 | 3;
  status: 'working' | 'done' | 'error';
  message: string;
} | null;

type DetectedVideo = {
  title?: string;
  videoId?: string;
  platform?: string;
};

type LinkState = { status: string; message: string } | null;

// eslint-disable-next-line @typescript-eslint/no-unused-vars -- platform reserved for site-specific UI
export default function SideMenu({ platform: _platform }: { platform?: 'douyin' | 'bilibili' }) {
  const [videoDetected, setVideoDetected] = useState(false);
  const [detectedVideo, setDetectedVideo] = useState<DetectedVideo | null>(null);
  const [hoveredBtn, setHoveredBtn] = useState<number | null>(null);
  const [active, setActive] = useState<ActiveState>(null);
  const [showLinkPanel, setShowLinkPanel] = useState(false);
  const [linkInput, setLinkInput] = useState('');
  const [position, setPosition] = useState({ right: 16, bottom: 80 });
  const [isDragging, setIsDragging] = useState(false);
  const [linkState, setLinkState] = useState<LinkState>(null);

  const activeRef = useRef<ActiveState>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const downloadTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tabIdRef = useRef<number | null>(null);

  useEffect(() => {
    activeRef.current = active;
  }, [active]);

  // ==================== Get tabId + link-download state on mount ====================

  useEffect(() => {
    (async () => {
      if (!isContextValid()) return;
      try {
        const { tabId } = await chrome.runtime.sendMessage({ type: 'GET_TAB_ID' });
        if (tabId) {
          tabIdRef.current = tabId;
          // Check if there's an active link download for this tab (e.g.
          // user pasted a link → page navigated → this SideMenu is new).
          const ls = await chrome.runtime.sendMessage({ type: 'GET_LINK_STATUS', tabId });
          if (ls?.status && ls.status !== 'idle') {
            setLinkState(ls);
          }
        }
      } catch {
        /* ignore */
      }
    })();
  }, []);

  // ==================== Listen for link-download progress updates ====================

  useEffect(() => {
    const handler = (msg: { type?: string; status?: string; message?: string }) => {
      if (msg?.type !== 'LINK_STATUS') return;
      if (msg.status === 'idle' || !msg.status) {
        setLinkState(null);
      } else {
        setLinkState({ status: msg.status, message: msg.message || '' });
      }
    };
    chrome.runtime.onMessage.addListener(handler);
    return () => chrome.runtime.onMessage.removeListener(handler);
  }, []);

  // ==================== Video-detection polling + URL change reset ====================

  useEffect(() => {
    let lastUrl = location.href;
    let stopped = false;

    const check = async () => {
      if (stopped || !isContextValid()) return;
      try {
        if (location.href !== lastUrl) {
          lastUrl = location.href;
          setVideoDetected(false);
          setDetectedVideo(null);
        }

        const tabId = tabIdRef.current ?? (await chrome.runtime.sendMessage({ type: 'GET_TAB_ID' }))?.tabId;
        if (!tabId) return;
        tabIdRef.current = tabId;

        const resp = await chrome.runtime.sendMessage({ type: 'GET_VIDEO_INFO', tabId });
        if (resp?.success && resp.data) {
          setVideoDetected(true);
          setDetectedVideo({
            title: resp.data.title,
            videoId: resp.data.videoId,
            platform: resp.data.platform,
          });
        } else {
          setVideoDetected(false);
          setDetectedVideo(null);
        }
      } catch {
        /* ignore */
      }
    };

    check();
    const interval = setInterval(check, 2000);
    return () => {
      stopped = true;
      clearInterval(interval);
    };
  }, []);

  // ==================== Download-complete listener ====================

  useEffect(() => {
    const handler = (msg: { type?: string; reason?: string }) => {
      if (msg?.type === 'DOWNLOAD_COMPLETE') {
        if (downloadTimeoutRef.current) {
          clearTimeout(downloadTimeoutRef.current);
          downloadTimeoutRef.current = null;
        }
        const btn = (activeRef.current?.button ?? 1) as 1 | 2 | 3;
        setActive({ button: btn, status: 'done', message: '下载完成!' });
        setTimeout(() => setActive(null), 3000);
      } else if (msg?.type === 'DOWNLOAD_CANCELLED') {
        // User cancelled the Save As dialog, or the download was
        // interrupted. Reset the UI immediately so the user can
        // try again without waiting for the safety timeout.
        if (downloadTimeoutRef.current) {
          clearTimeout(downloadTimeoutRef.current);
          downloadTimeoutRef.current = null;
        }
        const btn = (activeRef.current?.button ?? 1) as 1 | 2 | 3;
        const isCancel = msg.reason === 'USER_CANCELED' || !msg.reason || msg.reason === 'FILE_NO_FILE';
        setActive({
          button: btn,
          status: 'error',
          message: isCancel ? '已取消下载' : `下载中断 (${msg.reason})`,
        });
        setTimeout(() => setActive(null), 2500);
      }
    };
    chrome.runtime.onMessage.addListener(handler);
    return () => chrome.runtime.onMessage.removeListener(handler);
  }, []);

  useEffect(() => {
    if (showLinkPanel) setTimeout(() => inputRef.current?.focus(), 100);
  }, [showLinkPanel]);

  // ==================== Drag support (handle only) ====================
  //
  // We use Pointer Events + setPointerCapture rather than document-level
  // mousemove listeners. Pointer capture locks subsequent pointermove and
  // pointerup events to the captured element, bypassing any page-level
  // event interception Douyin might be doing on document/window.

  const onHandlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      e.stopPropagation();
      const handleEl = e.currentTarget;
      const pointerId = e.pointerId;

      try {
        handleEl.setPointerCapture(pointerId);
      } catch {
        /* older browsers — fall back to document listeners */
      }

      const startX = e.clientX;
      const startY = e.clientY;
      const startRight = position.right;
      const startBottom = position.bottom;
      setIsDragging(true);

      const onMove = (ev: PointerEvent) => {
        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;
        const containerEl = containerRef.current;
        const w = containerEl?.offsetWidth ?? 44;
        const h = containerEl?.offsetHeight ?? 180;

        setPosition({
          right: Math.max(4, Math.min(startRight - dx, window.innerWidth - w - 4)),
          bottom: Math.max(4, Math.min(startBottom - dy, window.innerHeight - h - 4)),
        });
      };

      const cleanup = () => {
        setIsDragging(false);
        try {
          handleEl.releasePointerCapture(pointerId);
        } catch {
          /* already released */
        }
        handleEl.removeEventListener('pointermove', onMove);
        handleEl.removeEventListener('pointerup', cleanup);
        handleEl.removeEventListener('pointercancel', cleanup);
      };

      handleEl.addEventListener('pointermove', onMove);
      handleEl.addEventListener('pointerup', cleanup);
      handleEl.addEventListener('pointercancel', cleanup);
    },
    [position.right, position.bottom],
  );

  // ==================== Actions ====================

  function showError(btn: 1 | 2 | 3, msg: string) {
    setActive({ button: btn, status: 'error', message: msg });
    setTimeout(() => setActive(null), 4000);
  }

  function startSafetyTimeout() {
    // Most downloads either complete or fire DOWNLOAD_CANCELLED within
    // seconds. Keep this short so the UI never sits "stuck" for long
    // if a message is ever lost.
    if (downloadTimeoutRef.current) clearTimeout(downloadTimeoutRef.current);
    downloadTimeoutRef.current = setTimeout(() => setActive(null), 15_000);
  }

  async function sendDownloadVideo(): Promise<{ success: boolean; error?: string }> {
    const tabId = tabIdRef.current;
    return await chrome.runtime.sendMessage({ type: 'DOWNLOAD_VIDEO', tabId });
  }

  const handleScan = async () => {
    if (!isContextValid()) return showError(1, '扩展已更新，请刷新页面');
    setActive({ button: 1, status: 'working', message: '正在识别视频...' });

    const deadline = Date.now() + 15_000;
    let lastError = '未识别到视频';

    while (Date.now() < deadline) {
      try {
        const resp = await sendDownloadVideo();
        if (resp?.success) {
          setActive({ button: 1, status: 'working', message: '下载中...' });
          startSafetyTimeout();
          return;
        }
        lastError = resp?.error || lastError;
        if (lastError.includes('未检测到视频')) {
          setActive({ button: 1, status: 'working', message: '正在识别视频...' });
          await new Promise(r => setTimeout(r, 1500));
          continue;
        }
        showError(1, lastError);
        return;
      } catch {
        showError(1, '连接失败，请刷新页面');
        return;
      }
    }
    showError(1, '未能识别到视频，请刷新页面后重试');
  };

  const handleLinkDownload = async () => {
    if (!linkInput.trim()) return;
    if (!isContextValid()) return showError(2, '扩展已更新，请刷新页面');
    setActive({ button: 2, status: 'working', message: '正在解析链接...' });
    try {
      const resp = await chrome.runtime.sendMessage({ type: 'DOWNLOAD_FROM_URL', url: linkInput });
      if (resp?.success) {
        setActive({ button: 2, status: 'working', message: '下载中...' });
        setShowLinkPanel(false);
        setLinkInput('');
        startSafetyTimeout();
      } else {
        showError(2, resp?.error || '解析失败');
      }
    } catch {
      showError(2, '连接失败');
    }
  };

  const handleDirectDownload = async () => {
    if (!videoDetected) return;
    if (!isContextValid()) return showError(3, '扩展已更新，请刷新页面');
    setActive({ button: 3, status: 'working', message: '正在下载...' });
    try {
      const resp = await sendDownloadVideo();
      if (resp?.success) {
        setActive({ button: 3, status: 'working', message: '下载中...' });
        startSafetyTimeout();
      } else {
        showError(3, resp?.error || '下载失败');
      }
    } catch {
      showError(3, '连接失败');
    }
  };

  // Read text from the OS clipboard and insert it into the link input.
  // This is a fallback for sites (like Douyin) that intercept Ctrl+V at
  // the document level and prevent the native paste from reaching our
  // shadow-DOM input.
  const handlePasteFromClipboard = async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text) {
        setLinkInput(text);
        setTimeout(() => inputRef.current?.focus(), 0);
      }
    } catch {
      // Clipboard permission denied — focus the input so the user can try
      // the browser's right-click paste menu instead.
      inputRef.current?.focus();
    }
  };

  // ==================== Style helpers ====================

  const isWorking = active?.status === 'working';

  function getBtnBg(id: number): string {
    const isActiveBtn = active?.button === id;
    if (isActiveBtn && active!.status === 'working') return '#1890ff';
    if (isActiveBtn && active!.status === 'done') return '#52c41a';
    if (isActiveBtn && active!.status === 'error') return '#ff4d4f';
    if (id === 3 && !videoDetected) return '#f5f5f5';
    if (id === 2 && showLinkPanel) return '#1a1a1a';
    if (hoveredBtn === id && !(id === 3 && !videoDetected) && !isDragging) return '#1a1a1a';
    return '#ffffff';
  }

  function getBtnShadow(id: number): string {
    const isActiveBtn = active?.button === id;
    if (isActiveBtn && active!.status === 'working') return '0 2px 12px rgba(24,144,255,0.4)';
    if (isActiveBtn && active!.status === 'done') return '0 2px 12px rgba(82,196,26,0.4)';
    if (isActiveBtn && active!.status === 'error') return '0 2px 12px rgba(255,77,79,0.4)';
    return '0 2px 8px rgba(0,0,0,0.1)';
  }

  function getIconColor(id: number): string {
    const isActiveBtn = active?.button === id;
    if (isActiveBtn) return '#ffffff';
    if (id === 3 && !videoDetected) return '#ccc';
    if (id === 2 && showLinkPanel) return '#ffffff';
    if (hoveredBtn === id && !(id === 3 && !videoDetected) && !isDragging) return '#ffffff';
    return '#555';
  }

  function getBtnCursor(id: number): string {
    if (id === 3 && !videoDetected) return 'not-allowed';
    if (isWorking && active?.button !== id) return 'not-allowed';
    return 'pointer';
  }

  function isBtnFunctionallyDisabled(id: number): boolean {
    if (id === 2) return false;
    if (id === 3 && !videoDetected) return true;
    if (isWorking) return true;
    return false;
  }

  function getTooltip(id: number): string {
    if (id === 1) return '识别并下载';
    if (id === 2) return '粘贴链接';
    if (id === 3) {
      if (!videoDetected) return '未自动识别到视频';
      const title = detectedVideo?.title?.trim();
      if (title) {
        const preview = title.length > 24 ? title.slice(0, 24) + '...' : title;
        return `下载：${preview}`;
      }
      return '下载视频';
    }
    return '';
  }

  function shouldShowTooltip(id: number): boolean {
    if (isDragging) return false;
    if (hoveredBtn !== id) return false;
    if (active?.message) return false;
    if (showLinkPanel && id === 2) return false;
    if (active?.button === id) return false;
    return true;
  }

  const keyframes = `
    @keyframes sm-pulse {
      0%, 100% { box-shadow: 0 2px 12px rgba(24,144,255,0.4); }
      50% { box-shadow: 0 0 0 6px rgba(24,144,255,0.12), 0 2px 12px rgba(24,144,255,0.4); }
    }
    @keyframes sm-spin {
      from { transform: rotate(0deg); }
      to { transform: rotate(360deg); }
    }
    @keyframes sm-fade {
      from { opacity: 0; transform: translateX(8px); }
      to { opacity: 1; transform: translateX(0); }
    }
    @keyframes sm-slide {
      from { opacity: 0; transform: translateX(12px); }
      to { opacity: 1; transform: translateX(0); }
    }
  `;

  const btnActions: Record<number, () => void> = {
    1: handleScan,
    2: () => setShowLinkPanel(prev => !prev),
    3: handleDirectDownload,
  };

  const icons: Record<number, typeof ScanIcon> = {
    1: ScanIcon,
    2: LinkIcon,
    3: DownloadIcon,
  };

  const canSubmitLink = !!linkInput.trim() && !isWorking;

  return (
    <div
      ref={containerRef}
      style={{
        position: 'fixed',
        right: `${position.right}px`,
        bottom: `${position.bottom}px`,
        zIndex: 99999,
        fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
        userSelect: 'none',
      }}>
      <style>{keyframes}</style>

      {/* ---- Status toast ---- */}
      {active?.message && (
        <div
          style={{
            position: 'absolute',
            right: '56px',
            bottom: '50%',
            transform: 'translateY(50%)',
            background:
              active.status === 'done' ? '#52c41a' : active.status === 'error' ? '#ff4d4f' : 'rgba(0,0,0,0.85)',
            color: '#fff',
            padding: '8px 14px',
            borderRadius: '8px',
            fontSize: '12px',
            lineHeight: '1.5',
            whiteSpace: 'nowrap',
            boxShadow: '0 4px 12px rgba(0,0,0,0.15)',
            pointerEvents: 'none',
            animation: 'sm-fade 0.2s ease-out',
            maxWidth: '220px',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
          }}>
          {active.message}
        </div>
      )}

      {/* ---- Drag handle (only this triggers drag) ---- */}
      <div
        onPointerDown={onHandlePointerDown}
        title="拖动菜单"
        style={{
          width: '44px',
          height: '26px',
          marginBottom: '8px',
          cursor: isDragging ? 'grabbing' : 'grab',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          borderRadius: '13px',
          background: isDragging ? '#1a1a1a' : '#ffffff',
          boxShadow: '0 2px 8px rgba(0,0,0,0.12)',
          transition: 'background 0.2s',
          touchAction: 'none',
        }}>
        <svg width="20" height="12" viewBox="0 0 20 12" fill="none" style={{ pointerEvents: 'none' }}>
          <circle cx="4" cy="4" r="1.5" fill={isDragging ? '#fff' : '#666'} />
          <circle cx="10" cy="4" r="1.5" fill={isDragging ? '#fff' : '#666'} />
          <circle cx="16" cy="4" r="1.5" fill={isDragging ? '#fff' : '#666'} />
          <circle cx="4" cy="8" r="1.5" fill={isDragging ? '#fff' : '#666'} />
          <circle cx="10" cy="8" r="1.5" fill={isDragging ? '#fff' : '#666'} />
          <circle cx="16" cy="8" r="1.5" fill={isDragging ? '#fff' : '#666'} />
        </svg>
      </div>

      {/* ---- Button group ---- */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', position: 'relative', zIndex: 2 }}>
        {/* Link-download status capsule: replaces button 1 when a link download
            was triggered via the paste panel and the background is working.
            This survives page navigation (the new SideMenu queries the state
            on mount) so the user always sees that the plugin is alive. */}
        {linkState && linkState.status !== 'idle' && (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
              background:
                linkState.status === 'done' ? '#f0fdf4' : linkState.status === 'error' ? '#fef2f2' : '#ffffff',
              borderRadius: '22px',
              padding: '8px 14px 8px 10px',
              boxShadow: '0 2px 10px rgba(0,0,0,0.1)',
              fontSize: '12px',
              color: linkState.status === 'done' ? '#16a34a' : linkState.status === 'error' ? '#dc2626' : '#333',
              whiteSpace: 'nowrap',
              animation: 'sm-fade 0.25s ease-out',
              lineHeight: 1.3,
              fontWeight: 500,
            }}>
            {(linkState.status === 'detecting' || linkState.status === 'downloading') && (
              <LoadingIcon color="#1890ff" />
            )}
            {linkState.status === 'done' && (
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
                <circle cx="12" cy="12" r="10" stroke="#16a34a" strokeWidth="2" />
                <path d="M8 12l3 3 5-5" stroke="#16a34a" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            )}
            {linkState.status === 'error' && (
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
                <circle cx="12" cy="12" r="10" stroke="#dc2626" strokeWidth="2" />
                <path d="M15 9l-6 6M9 9l6 6" stroke="#dc2626" strokeWidth="2" strokeLinecap="round" />
              </svg>
            )}
            <span>{linkState.message}</span>
          </div>
        )}

        {/* Regular buttons — hide button 1 (Scan & Download); users rely on auto-detect + button 3. */}
        {([1, 2, 3] as const).map(id => {
          if (id === 1) return null;

          const disabled = isBtnFunctionallyDisabled(id);
          const Icon = icons[id];
          const isActiveWorking = active?.button === id && active.status === 'working';

          return (
            <div key={id} style={{ position: 'relative' }}>
              {shouldShowTooltip(id) && (
                <div
                  style={{
                    position: 'absolute',
                    right: '52px',
                    top: '50%',
                    transform: 'translateY(-50%)',
                    background: 'rgba(0,0,0,0.8)',
                    color: '#fff',
                    padding: '6px 12px',
                    borderRadius: '6px',
                    fontSize: '12px',
                    whiteSpace: 'nowrap',
                    pointerEvents: 'none',
                    animation: 'sm-fade 0.15s ease-out',
                    lineHeight: 1.4,
                    maxWidth: '260px',
                  }}>
                  {getTooltip(id)}
                </div>
              )}

              <button
                onClick={() => {
                  if (disabled) return;
                  btnActions[id]();
                }}
                onMouseEnter={() => setHoveredBtn(id)}
                onMouseLeave={() => setHoveredBtn(null)}
                style={{
                  width: '44px',
                  height: '44px',
                  borderRadius: '50%',
                  border: 'none',
                  background: getBtnBg(id),
                  cursor: getBtnCursor(id),
                  boxShadow: getBtnShadow(id),
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  padding: 0,
                  transition: 'all 0.25s cubic-bezier(0.4, 0, 0.2, 1)',
                  animation: isActiveWorking ? 'sm-pulse 2s ease-in-out infinite' : 'none',
                  outline: 'none',
                  position: 'relative',
                }}>
                {isActiveWorking ? <LoadingIcon color="#fff" /> : <Icon color={getIconColor(id)} />}

                {id === 3 && videoDetected && !active?.button && (
                  <span
                    style={{
                      position: 'absolute',
                      top: '-1px',
                      right: '-1px',
                      width: '10px',
                      height: '10px',
                      borderRadius: '50%',
                      background: '#52c41a',
                      border: '2px solid #fff',
                    }}
                  />
                )}
              </button>
            </div>
          );
        })}
      </div>

      {/* ---- Link input panel ---- */}
      {showLinkPanel && (
        <div
          style={{
            position: 'absolute',
            right: '60px',
            bottom: '50%',
            transform: 'translateY(50%)',
            background: '#ffffff',
            borderRadius: '12px',
            boxShadow: '0 8px 32px rgba(0,0,0,0.15)',
            padding: '16px',
            width: '300px',
            animation: 'sm-slide 0.2s ease-out',
            zIndex: 3,
            cursor: 'default',
          }}
          onMouseDown={e => e.stopPropagation()}
          onClick={e => e.stopPropagation()}>
          <div style={{ fontSize: '13px', fontWeight: 600, color: '#333', marginBottom: '10px' }}>粘贴分享链接</div>

          <div style={{ display: 'flex', gap: '6px' }}>
            <input
              ref={inputRef}
              type="text"
              value={linkInput}
              onChange={e => setLinkInput(e.target.value)}
              placeholder="粘贴抖音/B站分享链接..."
              onKeyDown={e => {
                // Stop the host page (e.g. Douyin) from hijacking the keystroke.
                e.stopPropagation();
                if (e.key === 'Enter') handleLinkDownload();
              }}
              onKeyUp={e => e.stopPropagation()}
              onKeyDownCapture={e => e.stopPropagation()}
              onPaste={e => {
                // Explicitly stop propagation and let the browser's default
                // paste handler fire. We also pull from clipboardData as a
                // safeguard in case the host page cancels the native paste.
                e.stopPropagation();
                const text = e.clipboardData?.getData('text');
                if (text) {
                  e.preventDefault();
                  const target = e.currentTarget;
                  const start = target.selectionStart ?? linkInput.length;
                  const end = target.selectionEnd ?? linkInput.length;
                  const next = linkInput.slice(0, start) + text + linkInput.slice(end);
                  setLinkInput(next);
                }
              }}
              style={{
                flex: 1,
                padding: '10px 12px',
                border: '1.5px solid #e8e8e8',
                borderRadius: '8px',
                fontSize: '13px',
                outline: 'none',
                boxSizing: 'border-box' as const,
                color: '#333',
                background: '#fafafa',
                transition: 'border-color 0.2s, background 0.2s',
                minWidth: 0,
              }}
              onFocus={e => {
                e.currentTarget.style.borderColor = '#1890ff';
                e.currentTarget.style.background = '#fff';
              }}
              onBlur={e => {
                e.currentTarget.style.borderColor = '#e8e8e8';
                e.currentTarget.style.background = '#fafafa';
              }}
            />
            <button
              onClick={handlePasteFromClipboard}
              title="从剪贴板粘贴"
              style={{
                padding: '0 12px',
                background: '#f5f5f5',
                border: '1.5px solid #e8e8e8',
                borderRadius: '8px',
                fontSize: '12px',
                color: '#555',
                cursor: 'pointer',
                whiteSpace: 'nowrap',
                fontWeight: 500,
                transition: 'all 0.2s',
              }}
              onMouseOver={e => {
                e.currentTarget.style.background = '#eaeaea';
              }}
              onMouseOut={e => {
                e.currentTarget.style.background = '#f5f5f5';
              }}>
              粘贴
            </button>
          </div>

          <button
            onClick={handleLinkDownload}
            onMouseOver={e => {
              if (canSubmitLink) e.currentTarget.style.background = '#333';
            }}
            onMouseOut={e => {
              if (canSubmitLink) e.currentTarget.style.background = '#1a1a1a';
            }}
            style={{
              width: '100%',
              marginTop: '10px',
              padding: '10px',
              background: canSubmitLink ? '#1a1a1a' : '#f0f0f0',
              color: canSubmitLink ? '#fff' : '#bbb',
              border: 'none',
              borderRadius: '8px',
              fontSize: '13px',
              cursor: canSubmitLink ? 'pointer' : 'not-allowed',
              fontWeight: 500,
              transition: 'all 0.2s',
            }}>
            识别并下载
          </button>

          <div
            style={{
              fontSize: '11px',
              color: '#999',
              marginTop: '8px',
              lineHeight: 1.4,
            }}>
            提示：若 Ctrl+V 无效，请点击上方"粘贴"按钮
          </div>
        </div>
      )}
    </div>
  );
}

// ==================== SVG icons ====================

function ScanIcon({ color }: { color: string }) {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none">
      <path d="M2 7V2h5" stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M22 7V2h-5" stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M2 17v5h5" stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M22 17v5h-5" stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
      <polygon points="10,7 18,12 10,17" fill={color} />
    </svg>
  );
}

function LinkIcon({ color }: { color: string }) {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none">
      <path
        d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"
        stroke={color}
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"
        stroke={color}
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function DownloadIcon({ color }: { color: string }) {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none">
      <path
        d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"
        stroke={color}
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <polyline points="7 10 12 15 17 10" stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
      <line
        x1="12"
        y1="15"
        x2="12"
        y2="3"
        stroke={color}
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function LoadingIcon({ color }: { color: string }) {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" style={{ animation: 'sm-spin 1s linear infinite' }}>
      <circle cx="12" cy="12" r="10" stroke={color} strokeWidth="2.5" opacity="0.25" />
      <path d="M12 2a10 10 0 0 1 10 10" stroke={color} strokeWidth="2.5" strokeLinecap="round" />
    </svg>
  );
}
