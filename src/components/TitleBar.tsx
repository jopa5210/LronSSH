import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { isTauri } from '../api';
import type { AppUpdate } from '../updater';

type OsKind = 'macos' | 'windows' | 'linux' | null;

interface Props {
  update: AppUpdate;
  /** 点击带橘点的版本号时打开更新确认弹窗 */
  onOpenUpdate: () => void;
}

/** 用 navigator.platform 做同步初值，避免异步 IPC 返回前标题栏 Height 跳动 */
function detectOsSync(): OsKind {
  if (!isTauri) return null;
  const p = navigator.platform || '';
  if (/Mac/i.test(p)) return 'macos';
  if (/Win/i.test(p)) return 'windows';
  if (/Linux/i.test(p)) return 'linux';
  return null;
}

/** 自定义标题栏：macOS 用 Overlay 保留红绿灯，Win/Linux 用 decorations:false 自绘 */
export function TitleBar({ update, onOpenUpdate }: Props) {
  const [os, setOs] = useState<OsKind>(detectOsSync);
  const [rustVersion, setRustVersion] = useState('');

  // 同步平台到根元素，供最大化弹窗等按平台留出标题栏高度（macOS 交通灯不被遮挡）
  useEffect(() => {
    if (os) document.documentElement.dataset.platform = os;
    else delete document.documentElement.dataset.platform;
  }, [os]);

  useEffect(() => {
    if (!isTauri) return;
    let alive = true;
    invoke<string>('app_platform').then((p) => {
      if (!alive) return;
      setOs(p === 'macos' || p === 'windows' || p === 'linux' ? p : null);
    }).catch(() => {});
    // 版本号直接取自 Rust Cargo.toml，确保标题栏始终带版本，不依赖 updater 侧 getVersion
    invoke<string>('app_version').then((v) => {
      if (alive) setRustVersion(v);
    }).catch(() => {});
    return () => { alive = false; };
  }, []);

  if (!os) return null;

  const { state } = update;
  const appVersion = rustVersion || update.appVersion;
  // 最新态 / 静默检查中：无橘点、点击无效；发现新版本及后续下载/就绪/失败：保留橘点可点击
  const hasUpdate =
    state.phase === 'available'
    || state.phase === 'downloading'
    || state.phase === 'ready'
    || state.phase === 'error';
  const versionText = appVersion ? `IronSSH v${appVersion}` : 'IronSSH';
  const tip = state.phase === 'available'
    ? `发现新版本 v${state.version}，点击查看`
    : state.phase === 'downloading'
      ? `正在下载 v${state.version}，点击查看`
      : state.phase === 'ready'
        ? `v${state.version} 已就绪，点击重启`
        : state.phase === 'error'
          ? '更新失败，点击查看'
          : '';

  /** Win/Linux 自绘标题栏双击切换最大化；macOS 由原生层 macos_zoom 接管双击放大/还原 */
  const handleDoubleClick = () => {
    void getCurrentWindow().toggleMaximize().catch(() => {});
  };

  const titleButton = (
    <div className={`title-text${hasUpdate ? ' has-update' : ''}`}>
      <span
        className="title-version"
        onMouseDown={(e) => { if (hasUpdate) e.stopPropagation(); }}
        onClick={hasUpdate ? onOpenUpdate : undefined}
        role={hasUpdate ? 'button' : undefined}
        title={hasUpdate ? tip : undefined}
      >
        {versionText}
        {hasUpdate && <span className="title-dot" aria-label="有新版本" />}
      </span>
      {hasUpdate && <span className="titlebar-tooltip">{tip}</span>}
    </div>
  );

  return (
    <div
      className={`titlebar ${os}`}
      onMouseDown={os === 'macos'
        ? () => { void getCurrentWindow().startDragging().catch(() => {}); }
        : undefined}
    >
      {os !== 'macos' && (
        <div className="titlebar-left">
          <span className="titlebar-app-icon" aria-hidden="true">I</span>
          {titleButton}
        </div>
      )}
      {/* 独立拖拽层：避开版本号按钮和窗口控件，防止点击按钮误触发窗口拖动 */}
      <div
        className="titlebar-drag"
        data-tauri-drag-region={os !== 'macos' ? true : undefined}
        onDoubleClick={os !== 'macos' ? handleDoubleClick : undefined}
      />
      {os === 'macos' && <div className="titlebar-center">{titleButton}</div>}
      {os !== 'macos' && (
        <div className={`titlebar-controls ${os}`}>
          <button
            className="tb-btn min"
            title="最小化"
            onMouseDown={(e) => e.stopPropagation()}
            onClick={() => void getCurrentWindow().minimize().catch(() => {})}
          >
            <svg viewBox="0 0 10 10" aria-hidden="true"><path d="M1 5h8" stroke="currentColor" strokeWidth="1.1" /></svg>
          </button>
          <button
            className="tb-btn max"
            title="最大化"
            onMouseDown={(e) => e.stopPropagation()}
            onClick={() => void getCurrentWindow().toggleMaximize().catch(() => {})}
          >
            <svg viewBox="0 0 10 10" aria-hidden="true"><rect x="1.5" y="1.5" width="7" height="7" fill="none" stroke="currentColor" strokeWidth="1" /></svg>
          </button>
          <button
            className="tb-btn close"
            title="关闭"
            onMouseDown={(e) => e.stopPropagation()}
            onClick={() => void getCurrentWindow().close().catch(() => {})}
          >
            <svg viewBox="0 0 10 10" aria-hidden="true"><path d="M2 2l6 6M8 2l-6 6" stroke="currentColor" strokeWidth="1.1" /></svg>
          </button>
        </div>
      )}
    </div>
  );
}
