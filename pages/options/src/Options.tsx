import '@src/Options.css';
import { withErrorBoundary, withSuspense } from '@extension/shared';
import { ErrorDisplay, LoadingSpinner } from '@extension/ui';

const Options = () => (
  <div className="options-container">
    <div className="options-header">
      <span className="icon">🎬</span>
      <div>
        <h1>下载视频小助手</h1>
        <p>设置</p>
      </div>
    </div>

    <div className="settings-card">
      <h2>支持的平台</h2>
      <div style={{ fontSize: '14px', lineHeight: '2' }}>
        <div>
          🎵 <strong>抖音</strong> — 无水印视频下载
        </div>
        <div>
          📺 <strong>哔哩哔哩</strong> — 无水印视频下载
        </div>
      </div>
    </div>

    <div className="settings-card">
      <h2>使用说明</h2>
      <div style={{ fontSize: '13px', lineHeight: '1.8', color: '#666' }}>
        <p>1. 打开抖音或哔哩哔哩的视频页面</p>
        <p>2. 点击页面右下角的下载按钮，或点击插件图标</p>
        <p>3. 选择保存位置，视频将自动下载</p>
        <p style={{ marginTop: '8px', color: '#999', fontSize: '12px' }}>
          提示：哔哩哔哩的原始视频流不含水印，本插件直接从API获取干净的视频流。
        </p>
      </div>
    </div>
  </div>
);

export default withErrorBoundary(withSuspense(Options, <LoadingSpinner />), ErrorDisplay);
