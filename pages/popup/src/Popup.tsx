/* eslint-disable jsx-a11y/anchor-is-valid, jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- popup anchors open tabs via chrome.tabs.create */
import '@src/Popup.css';
import { withErrorBoundary, withSuspense } from '@extension/shared';
import { ErrorDisplay, LoadingSpinner } from '@extension/ui';
import { useEffect, useState } from 'react';

interface DetectedVideo {
  platform: 'douyin' | 'bilibili';
  videoId: string;
  title: string;
  thumbnail: string;
  videoUrl?: string;
  pageUrl: string;
}

type Status = 'idle' | 'working' | 'ok' | 'err';

const Popup = () => {
  const [video, setVideo] = useState<DetectedVideo | null>(null);
  const [loading, setLoading] = useState(true);
  const [dlStatus, setDlStatus] = useState<Status>('idle');
  const [dlMsg, setDlMsg] = useState('');

  const [link, setLink] = useState('');
  const [linkStatus, setLinkStatus] = useState<Status>('idle');
  const [linkMsg, setLinkMsg] = useState('');

  useEffect(() => {
    (async () => {
      try {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (tab?.id) {
          const r = await chrome.runtime.sendMessage({ type: 'GET_VIDEO_INFO', tabId: tab.id });
          if (r?.success && r.data) setVideo(r.data);
        }
      } catch {
        /* ignore */
      }
      setLoading(false);
    })();
  }, []);

  const handleDownload = async () => {
    if (!video) return;
    setDlStatus('working');
    setDlMsg('');
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      const r = await chrome.runtime.sendMessage({ type: 'DOWNLOAD_VIDEO', tabId: tab?.id });
      if (r?.success) {
        setDlStatus('ok');
        setDlMsg('');
        setTimeout(() => setDlStatus('idle'), 3000);
      } else {
        setDlStatus('err');
        setDlMsg(r?.error || '下载失败');
        setTimeout(() => {
          setDlStatus('idle');
          setDlMsg('');
        }, 5000);
      }
    } catch {
      setDlStatus('err');
      setDlMsg('连接失败，请重试');
      setTimeout(() => {
        setDlStatus('idle');
        setDlMsg('');
      }, 5000);
    }
  };

  const handleLinkDownload = async () => {
    if (!link.trim()) return;
    setLinkStatus('working');
    setLinkMsg('');
    try {
      const r = await chrome.runtime.sendMessage({ type: 'DOWNLOAD_FROM_URL', url: link });
      if (r?.success) {
        setLinkStatus('ok');
        setLinkMsg('');
        setTimeout(() => {
          setLinkStatus('idle');
          setLinkMsg('');
        }, 3000);
      } else {
        setLinkStatus('err');
        setLinkMsg(r?.error || '下载失败');
        setTimeout(() => {
          setLinkStatus('idle');
          setLinkMsg('');
        }, 6000);
      }
    } catch {
      setLinkStatus('err');
      setLinkMsg('解析失败，请检查链接');
      setTimeout(() => {
        setLinkStatus('idle');
        setLinkMsg('');
      }, 5000);
    }
  };

  const dlBtnCls = `btn-dl ${dlStatus === 'ok' ? 'ok' : dlStatus === 'err' ? 'err' : ''}`;
  const linkBtnCls = `btn-link ${linkStatus === 'ok' ? 'ok' : linkStatus === 'err' ? 'err' : ''}`;

  const dlLabel =
    dlStatus === 'working'
      ? '下载中...'
      : dlStatus === 'ok'
        ? '下载已开始'
        : dlStatus === 'err'
          ? '下载失败'
          : '下载无水印视频';

  const linkLabel =
    linkStatus === 'working'
      ? '正在识别...'
      : linkStatus === 'ok'
        ? '已开始下载'
        : linkStatus === 'err'
          ? '失败，点击重试'
          : '识别并下载';

  if (loading) {
    return (
      <div className="popup">
        <div className="loading">
          <div className="spinner" />
          检测中...
        </div>
      </div>
    );
  }

  return (
    <div className="popup">
      {/* ---- Header ---- */}
      <div className="popup-hd">
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none">
          <rect x="2" y="4" width="20" height="16" rx="3" stroke="#1a1a1a" strokeWidth="2" />
          <polygon points="10,9 16,12 10,15" fill="#1a1a1a" />
        </svg>
        <h1>下载视频小助手</h1>
        <span className="ver">v0.5</span>
      </div>

      {/* ---- Video card or empty ---- */}
      {video ? (
        <>
          <div className="vcard">
            {video.thumbnail && (
              <div className="vcard-thumb">
                <img
                  src={video.thumbnail}
                  alt=""
                  onError={e => ((e.target as HTMLImageElement).style.display = 'none')}
                />
                <span className={`badge ${video.platform === 'douyin' ? 'badge-douyin' : 'badge-bili'}`}>
                  {video.platform === 'douyin' ? '抖音' : 'B站'}
                </span>
              </div>
            )}
            <div className="vcard-body">
              <p className="vcard-title">{video.title}</p>
            </div>
          </div>

          <button className={dlBtnCls} onClick={handleDownload} disabled={dlStatus === 'working'}>
            {dlStatus === 'working' && <div className="spinner" style={{ width: 14, height: 14, borderWidth: 2 }} />}
            {dlLabel}
          </button>
          {dlMsg && <p className={`msg ${dlStatus === 'err' ? 'err' : 'ok'}`}>{dlMsg}</p>}
        </>
      ) : (
        <div className="empty">
          <p>
            打开<b>抖音</b>或<b>哔哩哔哩</b>的视频页面
            <br />
            插件会自动识别视频
          </p>
          <div className="tags">
            <span className="tag">抖音</span>
            <span className="tag">哔哩哔哩</span>
          </div>
        </div>
      )}

      {/* ---- Link input ---- */}
      <div className="link-sec">
        <div className="divider">
          <span>或粘贴分享链接</span>
        </div>
        <textarea
          className="link-input"
          rows={2}
          placeholder={'在抖音 APP 点击 分享 → 复制链接，粘贴到这里'}
          value={link}
          onChange={e => setLink(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && linkStatus !== 'working') {
              e.preventDefault();
              handleLinkDownload();
            }
          }}
          disabled={linkStatus === 'working'}
        />
        <button className={linkBtnCls} onClick={handleLinkDownload} disabled={linkStatus === 'working' || !link.trim()}>
          {linkStatus === 'working' && (
            <div className="spinner" style={{ width: 14, height: 14, borderWidth: 2, borderTopColor: '#1a1a1a' }} />
          )}
          {linkLabel}
        </button>
        {linkMsg && <p className={`msg ${linkStatus === 'err' ? 'err' : 'ok'}`}>{linkMsg}</p>}
      </div>

      {/* ---- Footer ---- */}
      <div className="foot">
        <a onClick={() => chrome.runtime.openOptionsPage()}>设置</a>
      </div>
    </div>
  );
};

export default withErrorBoundary(withSuspense(Popup, <LoadingSpinner />), ErrorDisplay);
