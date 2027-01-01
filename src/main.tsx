import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import { initCustomScrollbars } from './customScrollbar';
import './styles.css';

/** 兜底错误边界：渲染期出现异常时显示可恢复的提示，避免整页白屏 */
class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error) {
    console.error('[IronSSH] 渲染异常：', error);
  }

  render() {
    if (this.state.error) {
      return (
        <div
          style={{
            padding: '48px 32px',
            fontFamily: '-apple-system, "PingFang SC", sans-serif',
            fontSize: 13,
            color: '#3d3730',
            lineHeight: 1.7,
          }}
        >
          <div style={{ fontSize: 15, fontWeight: 600, marginBottom: 8 }}>界面加载出错</div>
          <div style={{ color: '#7a746b', marginBottom: 14, wordBreak: 'break-all' }}>
            {this.state.error.message}
          </div>
          <button
            onClick={() => window.location.reload()}
            style={{
              height: 28,
              padding: '0 14px',
              border: '1px solid #0e6e63',
              background: '#dcebe8',
              color: '#0e6e63',
              borderRadius: 2,
              cursor: 'pointer',
              fontSize: 12,
            }}
          >
            重新加载
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

// 禁用 WebView2 自带的浏览器右键菜单（返回/刷新/另存为/检查），
// 避免桌面应用里弹出网页菜单；应用内 SFTP 列表、会话列表的自定义右键菜单
// 由 React onContextMenu 独立处理，不受影响。
// 例外：在线文本编辑器的代码区与查找/替换输入框放行原生菜单，
// 保留「复制 / 粘贴 / 剪切 / 全选 / 撤销」等文本编辑能力（终端 xterm 的辅助 textarea 不受影响）。
document.addEventListener('contextmenu', (e) => {
  const t = e.target as HTMLElement | null;
  if (t?.closest('.fe-textarea, .fe-input')) return;
  e.preventDefault();
}, { capture: true });

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>,
);

// 自绘细滚动条：等首帧布局完成后挂接，后续新增容器由 MutationObserver 自动接管
requestAnimationFrame(() => initCustomScrollbars());
