import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { getVersion } from '@tauri-apps/api/app';
import { check as checkTauriUpdate, type Update } from '@tauri-apps/plugin-updater';
import { relaunch as relaunchApp } from '@tauri-apps/plugin-process';
import { errText } from './errors';
import { isTauri } from './api';

export type UpdateState =
  | { phase: 'idle' }
  | { phase: 'checking' }
  | { phase: 'up-to-date' }
  | { phase: 'available'; version: string; notes: string; update: Update }
  | { phase: 'downloading'; version: string; downloaded: number; total: number }
  | { phase: 'ready'; version: string }
  | { phase: 'error'; reason: string };

export interface AppUpdate {
  /** 当前运行版本，如 "0.1.2"；非 Tauri 环境为 "" */
  appVersion: string;
  state: UpdateState;
  /** 静默或手动检查更新 */
  check: (silent?: boolean) => Promise<void>;
  /** 重新拉取清单并下载安装 */
  start: () => Promise<void>;
  /** 取消下载，回到「发现新版本」 */
  cancel: () => void;
  /** 本次运行内不再提示 */
  ignore: () => void;
  /** 重启以启用已安装的更新 */
  relaunch: () => Promise<void>;
}

/** 把字节数格式化为 "8.4 MB" / "412 KB"，供下载进度行显示 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let v = bytes;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

/** 启动后 5 秒首次检查，之后每 30 分钟静默检查一次；tauri dev 下跳过，避免拉取线上清单 */
const CHECK_INTERVAL_MS = 30 * 60 * 1000;

export function useAppUpdate(): AppUpdate {
  const [appVersion, setAppVersion] = useState('');
  const [state, setState] = useState<UpdateState>({ phase: 'idle' });
  const ignoredRef = useRef(false);
  const cancelRef = useRef(false);
  const updateRef = useRef<Update | null>(null);
  const seqRef = useRef(0);
  const stateRef = useRef<UpdateState>(state);
  stateRef.current = state;

  const checkUpdate = useCallback(async (silent = false) => {
    if (!isTauri) return;
    const seq = ++seqRef.current;
    if (!silent) setState({ phase: 'checking' });
    try {
      const update = await checkTauriUpdate({ timeout: 8000 });
      if (seq !== seqRef.current) {
        await update?.close().catch(() => {});
        return;
      }
      if (!update) {
        if (stateRef.current.phase === 'available' || stateRef.current.phase === 'ready') {
          await updateRef.current?.close().catch(() => {});
          updateRef.current = null;
        }
        setState({ phase: 'up-to-date' });
        return;
      }
      if (stateRef.current.phase === 'available' || stateRef.current.phase === 'ready') {
        await updateRef.current?.close().catch(() => {});
      }
      updateRef.current = update;
      ignoredRef.current = false;
      setState({ phase: 'available', version: update.version, notes: update.body ?? '', update });
    } catch (e) {
      if (seq !== seqRef.current) return;
      // 启动后的静默检查失败完全静默（仓未就绪、CDN 缓存延迟、断网都不打扰）
      if (!silent) setState({ phase: 'error', reason: errText(e) });
    }
  }, []);

  useEffect(() => {
    if (!isTauri) return;
    let alive = true;
    let interval: number | undefined;
    getVersion().then((v) => { if (alive) setAppVersion(v); }).catch(() => {
      invoke<string>('app_version').then((v) => { if (alive) setAppVersion(v); }).catch(() => {});
    });
    const timer = window.setTimeout(() => {
      if (!alive) return;
      if (!ignoredRef.current && !import.meta.env.DEV) void checkUpdate(true);
      // 失败时 checkUpdate(silent=true) 静默吞掉错误，30 分钟后自动重试
      interval = window.setInterval(() => {
        if (alive && !ignoredRef.current && !import.meta.env.DEV) void checkUpdate(true);
      }, CHECK_INTERVAL_MS);
    }, 5000);
    return () => {
      alive = false;
      window.clearTimeout(timer);
      if (interval !== undefined) window.clearInterval(interval);
    };
    // 仅在组件挂载时启动定时静默检查
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [checkUpdate]);

  const start = useCallback(async () => {
    if (!isTauri) return;
    const seq = ++seqRef.current;
    cancelRef.current = false;
    setState({ phase: 'checking' });
    try {
      // 点更新前重新拉取清单，避免使用已被清理的旧版附件 URL
      const fresh = await checkTauriUpdate({ timeout: 8000 });
      if (seq !== seqRef.current) {
        await fresh?.close().catch(() => {});
        return;
      }
      if (!fresh) {
        await updateRef.current?.close().catch(() => {});
        updateRef.current = null;
        setState({ phase: 'up-to-date' });
        return;
      }
      const previous = updateRef.current;
      updateRef.current = fresh;
      if (previous && previous !== fresh) await previous.close().catch(() => {});
      let downloaded = 0;
      let total = 0;
      setState({ phase: 'downloading', version: fresh.version, downloaded: 0, total: 0 });
      await fresh.download((event) => {
        if (seq !== seqRef.current || cancelRef.current) return;
        if (event.event === 'Started') {
          total = event.data.contentLength ?? 0;
        } else if (event.event === 'Progress') {
          downloaded += event.data.chunkLength;
        }
        setState({ phase: 'downloading', version: fresh.version, downloaded, total });
      }, { timeout: 120000 });
      if (seq !== seqRef.current || cancelRef.current) return;
      await fresh.install();
      if (seq !== seqRef.current || cancelRef.current) return;
      setState({ phase: 'ready', version: fresh.version });
    } catch (e) {
      if (seq !== seqRef.current || cancelRef.current) return;
      setState({ phase: 'error', reason: errText(e) });
    }
  }, []);

  const cancel = useCallback(() => {
    cancelRef.current = true;
    seqRef.current += 1;
    const current = stateRef.current;
    if (current.phase === 'available') {
      setState(current);
      return;
    }
    const version = current.phase === 'downloading' ? current.version : updateRef.current?.version ?? '';
    void updateRef.current?.close().catch(() => {});
    if (version) {
      const cached = updateRef.current;
      if (cached) setState({ phase: 'available', version, notes: '', update: cached });
    } else {
      setState({ phase: 'idle' });
    }
  }, []);

  /** 点「暂不更新」：本次运行内停止自动检查/弹窗，但保留标题栏橘点，点版本号仍可重新打开弹窗 */
  const ignore = useCallback(() => {
    ignoredRef.current = true;
  }, []);

  const relaunch = useCallback(async () => {
    if (!isTauri) return;
    try {
      await relaunchApp();
    } catch (e) {
      setState({ phase: 'error', reason: errText(e) });
    }
  }, []);

  return { appVersion, state, check: checkUpdate, start, cancel, ignore, relaunch };
}
