import { useEffect, useMemo, useRef, useState } from 'react';
import {
  cancelTransfer,
  getDownloadDir,
  loadTransferRecords,
  openDownloadDir,
  pauseTransfer,
  pickDownloadDir,
  retryTransferItem,
  saveTransferRecords,
} from '../api';
import {
  clearHistoryTransfers,
  getTransfers,
  hydrateTransfers,
  persistableRecords,
  setTransferPaused,
  subscribeTransfers,
  type TransferItem,
} from '../transfers';
import { errText } from '../errors';
import { formatBytes } from '../format';

function formatSpeed(bps: number): string {
  if (!bps || bps <= 0) return '';
  return `${formatBytes(bps)}/s`;
}

function formatEta(remaining: number, bps: number): string {
  if (!bps || bps <= 0 || remaining <= 0) return '';
  const sec = Math.ceil(remaining / bps);
  if (sec < 60) return `剩余 ${sec} 秒`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `剩余 ${m} 分 ${s} 秒`;
}

/** 把后端错误链压成一句人话，避免面板里塞满堆栈 */
function cleanError(raw?: string): string {
  if (!raw) return '';
  const line = raw.split('\n').map((s) => s.trim()).filter(Boolean).pop() ?? raw;
  return line.length > 48 ? `${line.slice(0, 48)}…` : line;
}

function shortDir(dir: string): string {
  if (!dir) return '系统下载目录';
  const parts = dir.replace(/[\\/]+$/, '').split(/[\\/]/);
  return parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : dir;
}

export function TransferPanel({ statusHint }: { statusHint?: string }) {
  const [items, setItems] = useState<TransferItem[]>(() => getTransfers());
  const [open, setOpen] = useState(false);
  const [downloadDir, setDownloadDir] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [notice, setNotice] = useState('');
  const [retrying, setRetrying] = useState<Set<string>>(() => new Set());
  const slotRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => subscribeTransfers(() => setItems(getTransfers())), []);

  // 传输面板展开时，点击面板与按钮之外的任意区域自动收起
  useEffect(() => {
    if (!open) return;
    const onOutside = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (slotRef.current?.contains(target) || panelRef.current?.contains(target)) return;
      setOpen(false);
    };
    document.addEventListener('mousedown', onOutside);
    return () => document.removeEventListener('mousedown', onOutside);
  }, [open]);

  useEffect(() => {
    let alive = true;
    Promise.all([loadTransferRecords(), getDownloadDir()]).then(([records, dir]) => {
      if (!alive) return;
      hydrateTransfers(records);
      setDownloadDir(dir);
      setLoaded(true);
    });
    return () => {
      alive = false;
    };
  }, []);

  const active = useMemo(() => items.filter((i) => i.status === 'active'), [items]);
  const history = useMemo(() => items.filter((i) => i.status !== 'active'), [items]);

  // 历史记录变化（结束 / 清空）时落盘，实现「永久保留，仅清空删除」
  const historySig = history.map((i) => `${i.id}:${i.status}:${i.error ?? ''}`).join('|');
  useEffect(() => {
    if (!loaded) return;
    void saveTransferRecords(persistableRecords()).catch(() => {});
  }, [historySig, loaded]);

  const flash = (msg: string) => {
    setNotice(msg);
    setTimeout(() => setNotice((cur) => (cur === msg ? '' : cur)), 2000);
  };

  const onChangeDir = async () => {
    const picked = await pickDownloadDir();
    if (!picked) return;
    try {
      await setDownloadDir(picked);
      setDownloadDir(picked);
      flash('已修改下载目录');
    } catch (e) {
      flash(`修改失败：${errText(e)}`);
    }
  };

  const onOpenDir = async (path?: string) => {
    try {
      await openDownloadDir(path);
    } catch (e) {
      flash(`打开目录失败：${errText(e)}`);
    }
  };

  const onCancel = async (id: string) => {
    try {
      await cancelTransfer(id);
    } catch (e) {
      flash(`取消失败：${errText(e)}`);
    }
  };

  const onPause = async (it: TransferItem) => {
    const next = !it.paused;
    try {
      await pauseTransfer(it.id, next);
      setTransferPaused(it.id, next);
    } catch (e) {
      flash(`${next ? '暂停' : '继续'}失败：${errText(e)}`);
    }
  };

  const onRetry = async (it: TransferItem) => {
    if (retrying.has(it.id) || !it.retry) return;
    setRetrying((cur) => new Set(cur).add(it.id));
    try {
      const msg = await retryTransferItem(it);
      flash(msg);
    } catch (e) {
      flash(`重试失败：${errText(e)}`);
    } finally {
      setRetrying((cur) => {
        const next = new Set(cur);
        next.delete(it.id);
        return next;
      });
    }
  };

  const onClear = () => {
    clearHistoryTransfers();
  };

  return (
    <>
      <div className="transfer-slot" ref={slotRef}>
        <button
          className={`transfer-btn ${active.length ? 'busy' : ''} ${open ? 'open' : ''}`}
          title={statusHint ? `传输记录 · ${statusHint}` : '传输记录'}
          onClick={() => setOpen((v) => !v)}
        >
          <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M5 2.5v9m0 0L2.5 9M5 11.5L7.5 9M11 13.5v-9m0 0L8.5 7M11 4.5L13.5 7"
              fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          {active.length > 0 && <span className="transfer-badge">{active.length}</span>}
        </button>
      </div>

      {open && (
        <div className="transfer-panel" ref={panelRef} onClick={(e) => e.stopPropagation()}>
          <div className="transfer-panel-head">
            <span className="transfer-title">传输</span>
            <div className="transfer-head-actions">
              {history.length > 0 && (
                <button className="transfer-text-btn" onClick={onClear} title="清空传输记录">
                  清空
                </button>
              )}
              <button className="transfer-icon-btn" title="收起" onClick={() => setOpen(false)}>
                <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
                </svg>
              </button>
            </div>
          </div>

          <div className="transfer-dir-bar" title={downloadDir || '系统下载目录'}>
            <span className="transfer-dir-label">下载路径</span>
            <button className="transfer-dir-path" onClick={() => void onOpenDir()} title="点击打开下载目录">
              {shortDir(downloadDir)}
              <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true">
                <path d="M2.5 5.5h4l1.2-1.5h5.8v7.5h-11z" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
              </svg>
            </button>
            <button className="transfer-text-btn" onClick={() => void onChangeDir()}>修改</button>
          </div>

          <div className="transfer-list">
            {active.map((it) => {
              const pct = it.total > 0 ? Math.min(100, Math.round((it.transferred / it.total) * 100)) : 0;
              const speed = formatSpeed(it.speed);
              const eta = formatEta(it.total - it.transferred, it.speed);
              return (
                <div className={`transfer-row active${it.paused ? ' paused' : ''}`} key={it.id}>
                  <div className="transfer-row-top">
                    <span className="transfer-dir-icon" title={it.direction === 'upload' ? '上传' : '下载'}>
                      {it.direction === 'upload' ? '↑' : '↓'}
                    </span>
                    <span className="transfer-name" title={it.filename}>{it.filename}</span>
                    <span className="transfer-pct">
                      {it.paused ? '已暂停' : it.total > 0 ? `${pct}%` : formatBytes(it.transferred)}
                    </span>
                    <button
                      className="transfer-icon-btn"
                      title={it.paused ? '继续传输' : '暂停传输'}
                      onClick={() => void onPause(it)}
                    >
                      {it.paused ? (
                        <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true">
                          <path d="M5 3.2l8 4.8-8 4.8z" fill="currentColor" />
                        </svg>
                      ) : (
                        <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true">
                          <path d="M5.5 3.5v9M10.5 3.5v9" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
                        </svg>
                      )}
                    </button>
                    <button className="transfer-icon-btn" title="取消传输" onClick={() => void onCancel(it.id)}>
                      <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true">
                        <path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                      </svg>
                    </button>
                  </div>
                  <div className="transfer-track">
                    <div
                      className={`transfer-fill ${it.total <= 0 ? 'indeterminate' : ''}`}
                      style={it.total > 0 ? { width: `${pct}%` } : undefined}
                    />
                  </div>
                  <div className="transfer-row-meta">
                    <button
                      className="transfer-target transfer-target-link"
                      title={it.direction === 'download' ? '点击打开下载目录' : it.targetPath}
                      onClick={() => {
                        if (it.direction === 'download') {
                          const parent = it.targetPath.replace(/[\\/][^\\/]*$/, '');
                          void onOpenDir(parent || undefined);
                        }
                      }}
                    >
                      {it.targetPath}
                    </button>
                    <span className="transfer-stat">
                      {formatBytes(it.transferred)} / {it.total > 0 ? formatBytes(it.total) : '…'}
                      {speed ? ` · ${speed}` : ''}
                      {eta ? ` · ${eta}` : ''}
                    </span>
                  </div>
                  {it.filesTotal != null && (
                    <div className="transfer-row-meta">
                      <span className="transfer-stat" title={it.currentFile}>
                        {it.filesDone ?? 0}/{it.filesTotal} 个文件
                        {it.currentFile ? ` · ${it.currentFile.split('/').pop()}` : ''}
                      </span>
                    </div>
                  )}
                </div>
              );
            })}

            {history.map((it) => {
              const ok = it.status === 'success';
              const cancelled = it.status === 'cancelled';
              const result = ok
                ? (it.direction === 'upload' ? '上传成功' : '下载成功')
                : cancelled
                  ? '已取消'
                  : `${it.direction === 'upload' ? '上传失败' : '下载失败'}${it.error ? ` · ${cleanError(it.error)}` : ''}`;
              return (
                <div className="transfer-row done" key={it.id}>
                  <span className={`transfer-status-icon ${ok ? 'ok' : cancelled ? 'muted' : 'err'}`}>
                    {ok ? '✓' : cancelled ? '–' : '✕'}
                  </span>
                  <span className="transfer-name" title={it.filename}>{it.filename}</span>
                  <span className={`transfer-result ${ok ? 'ok' : cancelled ? 'muted' : 'err'}`} title={result}>
                    {result}
                  </span>
                  {!ok && it.retry && (
                    <button
                      className="transfer-retry-btn"
                      disabled={retrying.has(it.id)}
                      title="重试传输（断点续传）"
                      onClick={() => void onRetry(it)}
                    >
                      <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true">
                        <path d="M13 8a5 5 0 1 1-1.46-3.54M13 2.5V6H9.5"
                          fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                      </svg>
                    </button>
                  )}
                </div>
              );
            })}

            {active.length === 0 && history.length === 0 && (
              <div className="transfer-empty">暂无传输任务</div>
            )}
          </div>

          {notice && <div className="transfer-notice">{notice}</div>}
        </div>
      )}
    </>
  );
}
