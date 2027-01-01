import { useEffect, useState } from 'react';
import type { Session, SystemMetrics } from '../types';

interface Props {
  /** 当前活动终端对应的会话；所有标签关闭时为 null */
  activeSession: Session | null;
  metrics: SystemMetrics | null;
  onCopyIp: (ip: string) => void;
  onConnect: (session: Session) => void;
  onOpenSysInfo: (session: Session) => void;
  onOpenProcess: (session: Session, target: { pid: number; name: string }) => void;
  onNewSession: () => void;
  onEditSession: (session: Session) => void;
  onDeleteSession: (session: Session) => void;
}

function Meter({ percent, usedLabel, totalLabel }: { percent: number; usedLabel: string; totalLabel?: string }) {
  const level = percent <= 50 ? 'level-ok' : percent <= 80 ? 'level-warn' : 'level-danger';
  const right = totalLabel ? `${usedLabel}/${totalLabel}` : '';
  return (
    <div className="meter">
      <div className={`meter-fill ${level}`} style={{ width: `${Math.min(100, Math.max(0, percent))}%` }} />
      <div className="meter-text">
        <span>{percent}%</span>
        <span>{right}</span>
      </div>
    </div>
  );
}

function shortRate(rate: string) {
  return rate
    .replace(/ KB\/s$/, 'K')
    .replace(/ MB\/s$/, 'M')
    .replace(/ GB\/s$/, 'G')
    .replace(/ B\/s$/, '');
}

/** 把 human_size 生成的 "988K" / "893M" / "1.2G" 还原成字节数，供内存列正确排序 */
function parseSize(s: string): number {
  const m = /^([\d.]+)\s*([BKMGTP]?)$/i.exec(s.trim());
  if (!m) return 0;
  const num = parseFloat(m[1]);
  const mult: Record<string, number> = {
    '': 1, B: 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4, P: 1024 ** 5,
  };
  return num * (mult[m[2].toUpperCase()] ?? 1);
}

export function Sidebar({
  activeSession,
  metrics,
  onCopyIp,
  onConnect,
  onOpenSysInfo,
  onOpenProcess,
  onNewSession,
  onEditSession,
  onDeleteSession,
}: Props) {
  const [sortBy, setSortBy] = useState<'cpu' | 'mem'>('cpu');
  const [menu, setMenu] = useState<{ x: number; y: number; session: Session } | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenu(null);
    };
    const onClick = () => setMenu(null);
    window.addEventListener('keydown', onKey);
    window.addEventListener('click', onClick);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('click', onClick);
    };
  });

  const processes = metrics
    ? [...metrics.processes].sort((a, b) =>
        sortBy === 'cpu' ? Number(b.pcpu) - Number(a.pcpu) : parseSize(b.rss) - parseSize(a.rss),
      )
    : [];

  return (
    <>
      <div className="monitor-section">
        <div className="section-title">
          <span>系统监控</span>
          <button
            className="sysinfo-btn"
            disabled={!activeSession}
            title={activeSession ? '查看系统信息' : '先打开一个终端'}
            onClick={() => activeSession && onOpenSysInfo(activeSession)}
          >
            系统信息
          </button>
        </div>
        <div
          className="monitor-row ip-row"
          title={activeSession ? [activeSession.osHint, activeSession.note].filter(Boolean).join(' · ') : undefined}
          onContextMenu={(e) => {
            if (!activeSession) return;
            e.preventDefault();
            setMenu({ x: e.clientX, y: e.clientY, session: activeSession });
          }}
        >
          <span className="monitor-label monitor-label-metric">IP</span>
          <span
            className={`monitor-ip ${activeSession ? '' : 'empty'}`}
            onClick={() => activeSession && onCopyIp(activeSession.ip)}
            onDoubleClick={() => activeSession && onConnect(activeSession)}
            title={activeSession ? '单击复制 IP，双击打开终端' : undefined}
          >
            {activeSession ? activeSession.ip : '-'}
          </span>
        </div>

        {!metrics ? (
          <>
            <div className="monitor-row">
              <span className="monitor-label">运行</span>
              <span className="monitor-value">-</span>
            </div>
            <div className="monitor-row">
              <span className="monitor-label">负载</span>
              <span className="monitor-value">-</span>
            </div>
            <div className="monitor-row">
              <span className="monitor-label monitor-label-metric">CPU</span>
              <Meter percent={0} usedLabel="" />
            </div>
            <div className="monitor-row">
              <span className="monitor-label monitor-label-metric">内存</span>
              <Meter percent={0} usedLabel="0" totalLabel="0" />
            </div>
            <div className="monitor-row">
              <span className="monitor-label monitor-label-metric">交换</span>
              <Meter percent={0} usedLabel="0" totalLabel="0" />
            </div>
            <div className="monitor-row">
              <span className="monitor-label monitor-label-metric">硬盘</span>
              <Meter percent={0} usedLabel="0" totalLabel="0" />
            </div>
            <div className="proc-section">
              <div className="proc-table proc-head">
                <span>内存</span>
                <span>CPU</span>
                <span>命令</span>
              </div>
              <div className="proc-empty">未连接</div>
            </div>
            <div className="monitor-row net-row">
              <span className="monitor-label">网络</span>
              <span className="monitor-value">↑ 0  ↓ 0</span>
            </div>
          </>
        ) : (
          <>
            <div className="monitor-row">
              <span className="monitor-label">运行</span>
              <span className="monitor-value">{metrics.uptime}</span>
            </div>
            <div className="monitor-row">
              <span className="monitor-label">负载</span>
              <span className="monitor-value">{metrics.load.join('  ')}</span>
            </div>
            <div className="monitor-row">
              <span className="monitor-label monitor-label-metric">CPU</span>
              <Meter percent={metrics.cpu.percent} usedLabel={metrics.cpu.usedLabel} />
            </div>
            <div className="monitor-row">
              <span className="monitor-label monitor-label-metric">内存</span>
              <Meter percent={metrics.mem.percent} usedLabel={metrics.mem.usedLabel} totalLabel={metrics.mem.totalLabel} />
            </div>
            <div className="monitor-row">
              <span className="monitor-label monitor-label-metric">交换</span>
              <Meter percent={metrics.swap.percent} usedLabel={metrics.swap.usedLabel} totalLabel={metrics.swap.totalLabel} />
            </div>
            <div className="monitor-row">
              <span className="monitor-label monitor-label-metric">硬盘</span>
              <Meter percent={metrics.disk.percent} usedLabel={metrics.disk.usedLabel} totalLabel={metrics.disk.totalLabel} />
            </div>

            <div className="proc-section">
              <div className="proc-table proc-head">
                <button className={sortBy === 'mem' ? 'active' : ''} onClick={() => setSortBy('mem')}>
                  内存
                </button>
                <button className={sortBy === 'cpu' ? 'active' : ''} onClick={() => setSortBy('cpu')}>
                  CPU
                </button>
                <span>命令</span>
              </div>
              {processes.slice(0, 5).map((p, i) => (
                <button
                  type="button"
                  className="proc-table proc-row"
                  key={`${p.pid}-${p.comm}-${i}`}
                  disabled={!activeSession}
                  title={activeSession
                    ? `${p.comm}${p.pid > 0 ? ` (PID ${p.pid})` : ''} · 点击查看进程与网络`
                    : p.comm}
                  onClick={() => activeSession && onOpenProcess(activeSession, { pid: p.pid, name: p.comm })}
                >
                  <span>{p.rss}</span>
                  <span>{p.pcpu}</span>
                  <span title={p.comm}>{p.comm}</span>
                </button>
              ))}
            </div>

            <div className="monitor-row net-row">
              <span className="monitor-label">网络</span>
              <span className="monitor-value">
                <span className="net-tx">↑ {shortRate(metrics.net.txRate)}</span>{' '}
                <span className="net-rx">↓ {shortRate(metrics.net.rxRate)}</span>
              </span>
            </div>
          </>
        )}
      </div>

      {menu && (
        <div
          className="context-menu"
          style={{
            left: Math.min(menu.x, window.innerWidth - 150),
            top: Math.min(menu.y, window.innerHeight - 140),
          }}
          onClick={(e) => e.stopPropagation()}
        >
          <button
            onClick={() => {
              onConnect(menu.session);
              setMenu(null);
            }}
          >
            连接
          </button>
          <button
            onClick={() => {
              onEditSession(menu.session);
              setMenu(null);
            }}
          >
            编辑连接
          </button>
          <button
            onClick={() => {
              onNewSession();
              setMenu(null);
            }}
          >
            新建连接
          </button>
          <div className="sep" />
          <button
            onClick={() => {
              onDeleteSession(menu.session);
              setMenu(null);
            }}
          >
            删除连接
          </button>
        </div>
      )}
    </>
  );
}
