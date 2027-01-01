import { useEffect, useRef } from 'react';
import { formatBytes, type AppUpdate } from '../updater';

interface Props {
  update: AppUpdate;
  /** 关闭弹窗（等同「暂不更新」，本次运行内不再自动弹出，但保留标题栏橘点） */
  onDismiss: () => void;
}

/** 标题栏版本号点击后弹出的更新确认 / 进度弹窗，沿用 .modal 视觉规范 */
export function UpdateDialog({ update, onDismiss }: Props) {
  const { appVersion, state, check, start, cancel, relaunch } = update;
  const ver = appVersion ? `v${appVersion}` : '';
  const dismissRef = useRef(onDismiss);
  dismissRef.current = onDismiss;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') dismissRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  let head = '发现新版本';
  let body: React.ReactNode = null;
  let foot: React.ReactNode = null;

  switch (state.phase) {
    case 'checking':
      head = '检查更新';
      body = <p className="update-desc">正在检查是否有新版本…</p>;
      foot = <button className="btn" onClick={onDismiss}>取消</button>;
      break;
    case 'available':
      body = (
        <>
          <div className="update-ver-compare">
            <span className="old">{ver}</span>
            <span className="arrow">→</span>
            <span className="new">v{state.version}</span>
            <span className="pill">可更新</span>
          </div>
          <p className="update-desc">有新版本可用，是否现在下载并安装更新？</p>
          {state.notes.trim() && (
            <div className="update-notes">更新说明：{state.notes.trim()}</div>
          )}
        </>
      );
      foot = (
        <>
          <button className="btn btn-primary" onClick={() => void start()}>立即更新</button>
          <button className="btn" onClick={onDismiss}>暂不更新</button>
        </>
      );
      break;
    case 'downloading': {
      const pct = state.total > 0 ? Math.min(100, Math.round(state.downloaded / state.total * 100)) : 0;
      const size = `${formatBytes(state.downloaded)}${state.total > 0 ? ` / ${formatBytes(state.total)}` : ''}`;
      head = '正在更新';
      body = (
        <>
          <p className="update-desc">正在下载 v{state.version}（{pct}%）</p>
          <div className="update-progress"><i style={{ width: `${pct}%` }} /></div>
          <div className="update-size">{size}</div>
        </>
      );
      foot = <button className="btn" onClick={cancel}>取消</button>;
      break;
    }
    case 'ready':
      head = '更新已就绪';
      body = <p className="update-desc">v{state.version} 已下载并安装，重启后即可生效。</p>;
      foot = (
        <>
          <button className="btn btn-primary" onClick={() => void relaunch()}>立即重启</button>
          <button className="btn" onClick={onDismiss}>稍后重启</button>
        </>
      );
      break;
    case 'error':
      head = '更新失败';
      body = <div className="update-notes err">更新失败：{state.reason}</div>;
      foot = (
        <>
          <button className="btn btn-primary" onClick={() => void check()}>重新检查</button>
          <button className="btn" onClick={onDismiss}>暂不更新</button>
        </>
      );
      break;
    default:
      return null;
  }

  return (
    <div className="modal-mask" onMouseDown={onDismiss}>
      <div className="modal" style={{ width: 452 }} onMouseDown={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <span>{head}</span>
          <button className="modal-close" title="关闭" onClick={onDismiss}>
            <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" /></svg>
          </button>
        </div>
        <div className="modal-body">{body}</div>
        <div className="modal-foot">{foot}</div>
      </div>
    </div>
  );
}
