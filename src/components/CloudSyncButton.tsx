import { useEffect, useState } from 'react';
import { getCloudSyncStatus, subscribeCloudSync, syncNow, type CloudSyncStatus } from '../api';

function formatTime(ms: number): string {
  if (!ms) return '';
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

function buildTitle(s: CloudSyncStatus): string {
  if (s.state === 'disabled') return '云同步未开启 · 点击前往设置';
  if (s.state === 'syncing') return '云同步中…';
  const time = s.lastSyncAt ? `（${formatTime(s.lastSyncAt)}）` : '';
  if (s.state === 'conflict') return `云同步有 ${s.conflictCount || 1} 处冲突待裁决 · 点击处理`;
  if (s.state === 'error') return `云同步失败：${s.lastError || '未知错误'} · 点击重试`;
  if (s.state === 'pending') return `本地有改动待同步${time} · 点击立即同步`;
  return `云同步已同步${time} · 点击立即同步`;
}

/** 状态栏云同步按钮：显示同步状态，有冲突时打开裁决窗，否则立即同步一次 */
export function CloudSyncButton({
  onOpenSettings,
  onOpenConflicts,
}: {
  onOpenSettings: () => void;
  onOpenConflicts: () => void;
}) {
  const [status, setStatus] = useState<CloudSyncStatus>(() => getCloudSyncStatus());

  useEffect(() => subscribeCloudSync(() => setStatus(getCloudSyncStatus())), []);

  const onClick = async () => {
    if (status.state === 'disabled') {
      onOpenSettings();
      return;
    }
    if (status.state === 'syncing') return;
    if (status.state === 'conflict') {
      onOpenConflicts();
      return;
    }
    try {
      await syncNow();
    } catch {
      // 失败状态已由 store 记录并反映到角标，tooltip 显示原因
    }
  };

  const state = status.state;
  return (
    <div className="cloud-sync-slot">
      <button
        className={`cloud-sync-btn state-${state}`}
        title={buildTitle(status)}
        aria-label={buildTitle(status)}
        disabled={state === 'syncing'}
        onClick={() => void onClick()}
      >
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          {state === 'disabled' ? (
            <>
              <path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9z" />
              <path d="M3 3l18 18" />
            </>
          ) : state === 'syncing' ? (
            <>
              <path d="M21 12a9 9 0 1 1-6.22-8.56" />
              <path d="M21 3v6h-6" />
            </>
          ) : (
            <path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9z" />
          )}
        </svg>
        {state === 'conflict' ? (
          <span className="cloud-sync-badge">{status.conflictCount || 1}</span>
        ) : state === 'synced' ? (
          <span className="cloud-sync-dot ok" />
        ) : state === 'pending' ? (
          <span className="cloud-sync-dot warn" />
        ) : state === 'syncing' ? (
          <span className="cloud-sync-dot warn pulse" />
        ) : state === 'error' ? (
          <span className="cloud-sync-dot err" />
        ) : null}
      </button>
    </div>
  );
}
