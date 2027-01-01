import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getProcessDetail, getProcessNetwork, killProcess } from '../api';
import { parseIpcError } from '../errors';
import type { ProcessDetail, ProcessNetworkRow, ProcessNetworkSnapshot, ProcessTarget } from '../types';

interface Props {
  sessionId: string;
  /** 是否为当前可见标签；隐藏时仅 display:none 且停止轮询，不卸载组件 */
  visible: boolean;
  /** 从侧栏 Top5 点入时的自动选中目标 */
  target: ProcessTarget | null;
  onNotify: (msg: string) => void;
}

type SortKey =
  | 'pid' | 'user' | 'cpu' | 'mem' | 'name' | 'port'
  | 'ipCount' | 'connCount' | 'txRate' | 'rxRate';

const LIST_HEIGHT_KEY = 'ironssh.processListHeight';

const COLUMNS: { key: SortKey | null; label: string; width: number; numeric?: boolean }[] = [
  { key: 'pid', label: 'PID', width: 62, numeric: true },
  { key: 'user', label: '用户', width: 86 },
  { key: 'cpu', label: 'CPU', width: 62, numeric: true },
  { key: 'mem', label: '内存', width: 70, numeric: true },
  { key: 'name', label: '名称', width: 148 },
  { key: null, label: '监听IP', width: 148 },
  { key: 'port', label: '端口', width: 66, numeric: true },
  { key: null, label: '协议', width: 52 },
  { key: 'ipCount', label: 'IP数', width: 52, numeric: true },
  { key: 'connCount', label: '连接数', width: 60, numeric: true },
  { key: 'txRate', label: '↑上传', width: 76, numeric: true },
  { key: 'rxRate', label: '↓下载', width: 76, numeric: true },
];

/** 把 "42.7K/s" / "1.2M/s" 还原成字节/秒，供上传下载列正确排序 */
function parseRate(s: string): number {
  const m = /^([\d.]+)\s*([BKMGTP]?)\/s$/i.exec(s.trim());
  if (!m) return 0;
  const mult: Record<string, number> = {
    '': 1, B: 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4, P: 1024 ** 5,
  };
  return parseFloat(m[1]) * (mult[m[2].toUpperCase()] ?? 1);
}

/** 把 "412M" / "1.2G" 还原成字节数 */
function parseSize(s: string): number {
  const m = /^([\d.]+)\s*([BKMGTP]?)$/i.exec(s.trim());
  if (!m) return 0;
  const mult: Record<string, number> = {
    '': 1, B: 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4, P: 1024 ** 5,
  };
  return parseFloat(m[1]) * (mult[m[2].toUpperCase()] ?? 1);
}

function sortValue(row: ProcessNetworkRow, key: SortKey): number | string {
  switch (key) {
    case 'pid': return row.pid;
    case 'cpu': return parseFloat(row.cpu) || 0;
    case 'mem': return parseSize(row.mem);
    case 'ipCount': return row.ipCount;
    case 'connCount': return row.connCount;
    case 'txRate': return parseRate(row.txRate);
    case 'rxRate': return parseRate(row.rxRate);
    case 'port': return parseSize(row.port);
    default: return String(row[key]);
  }
}

function rowMatches(r: ProcessNetworkRow, s: { pid: number; name: string }): boolean {
  return s.pid > 0 ? r.pid === s.pid : r.name === s.name;
}

function rowKey(r: ProcessNetworkRow): string {
  return r.pid > 0 ? `p${r.pid}` : `n-${r.name}-${r.listenIp}-${r.port}`;
}

export function ProcessNetworkPane({ sessionId, visible, target, onNotify }: Props) {
  const [snapshot, setSnapshot] = useState<ProcessNetworkSnapshot | null>(null);
  const [selected, setSelected] = useState<{ pid: number; name: string } | null>(null);
  const [detail, setDetail] = useState<ProcessDetail | null>(null);
  const [detailError, setDetailError] = useState('');
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<{ key: SortKey; dir: 'asc' | 'desc' }>({ key: 'mem', dir: 'desc' });
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [menu, setMenu] = useState<{ x: number; y: number; row: ProcessNetworkRow } | null>(null);
  const [killConfirm, setKillConfirm] = useState<{ row: ProcessNetworkRow; force: boolean } | null>(null);
  const [listHeight, setListHeight] = useState(() => Number(localStorage.getItem(LIST_HEIGHT_KEY)) || 280);

  const rowsRef = useRef<ProcessNetworkRow[]>([]);
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const pendingTargetRef = useRef<ProcessTarget | null>(null);
  const lastTargetSeqRef = useRef(0);
  const busyListRef = useRef(false);
  const detailSeqRef = useRef(0);
  const splitRef = useRef<{ start: number; base: number; current: number } | null>(null);

  /** 首帧或刷新后按 PID（PID=0 时按名称）保持/应用选中目标 */
  const applySelection = useCallback((rows: ProcessNetworkRow[]) => {
    const pending = pendingTargetRef.current;
    let next = selectedRef.current;
    if (pending) {
      const hit = rows.find((r) => pending.pid > 0 && r.pid === pending.pid)
        ?? rows.find((r) => r.name === pending.name)
        ?? null;
      if (hit) {
        next = { pid: hit.pid, name: hit.name };
        pendingTargetRef.current = null;
      }
    } else if (next && !rows.some((r) => rowMatches(r, next!))) {
      next = null;
    }
    if (next !== selectedRef.current) {
      selectedRef.current = next;
      setSelected(next);
    }
  }, []);

  const pullList = useCallback(async () => {
    if (busyListRef.current) return;
    busyListRef.current = true;
    try {
      const snap = await getProcessNetwork(sessionId);
      rowsRef.current = snap.rows;
      setSnapshot(snap);
      applySelection(snap.rows);
      // 菜单打开时若目标行已消失则自动关闭，避免对已退出进程执行操作
      setMenu((prev) => (prev && !snap.rows.some((r) => rowKey(r) === rowKey(prev.row)) ? null : prev));
    } catch {
      // 瞬时失败保留上一帧数据，等下一个节拍再试
    } finally {
      busyListRef.current = false;
    }
  }, [sessionId, applySelection]);

  // 用递增序号丢弃过期响应：快速切换选中行时后发的请求不会被先发的旧响应覆盖
  const pullDetail = useCallback(async (pid: number) => {
    const seq = ++detailSeqRef.current;
    try {
      const d = await getProcessDetail(sessionId, pid);
      if (seq === detailSeqRef.current && selectedRef.current?.pid === pid) {
        setDetail(d);
        setDetailError('');
      }
    } catch (e) {
      if (seq === detailSeqRef.current && selectedRef.current?.pid === pid) {
        setDetail(null);
        setDetailError(parseIpcError(e).message);
      }
    }
  }, [sessionId]);

  // 列表 2 秒静默刷新（自包含双帧差分，与左侧系统监控同节拍）；仅可见时轮询
  useEffect(() => {
    if (!visible) return;
    void pullList();
    const timer = window.setInterval(() => void pullList(), 2000);
    return () => window.clearInterval(timer);
  }, [visible, pullList]);

  // 点击侧栏 Top5（含重复点击同一进程）时暂存目标并立即触发一次采集
  useEffect(() => {
    if (!target || target.seq === lastTargetSeqRef.current) return;
    lastTargetSeqRef.current = target.seq;
    pendingTargetRef.current = target;
    if (visible) void pullList();
  }, [visible, target, pullList]);

  // 选中进程变化时立即采集详情，之后每 5 秒静默刷新；仅可见且 PID 有效时执行
  useEffect(() => {
    if (!visible || !selected || selected.pid <= 0) {
      setDetail(null);
      setDetailError('');
      return;
    }
    void pullDetail(selected.pid);
    const timer = window.setInterval(() => void pullDetail(selected.pid), 5000);
    return () => window.clearInterval(timer);
  }, [selected?.pid, selected?.name, visible, pullDetail]);

  // 右键菜单：点击别处、按 Esc 或失焦即关闭
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    window.addEventListener('click', close);
    window.addEventListener('keydown', onKey);
    window.addEventListener('blur', close);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('blur', close);
    };
  }, [menu]);

  // 列表 / 详情之间的可拖动分割条：高度存在 splitRef 中，避免每次移动重绑监听
  useEffect(() => {
    const finish = () => {
      const d = splitRef.current;
      if (!d) return;
      splitRef.current = null;
      document.body.style.cursor = '';
      localStorage.setItem(LIST_HEIGHT_KEY, String(d.current));
    };
    const onMove = (e: PointerEvent) => {
      const d = splitRef.current;
      if (!d) return;
      if (e.pointerType === 'mouse' && e.buttons === 0) {
        finish();
        return;
      }
      d.current = Math.min(600, Math.max(120, d.base + (e.clientY - d.start)));
      setListHeight(d.current);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
    window.addEventListener('blur', finish);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      window.removeEventListener('blur', finish);
    };
  }, []);

  const visibleRows = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = (snapshot?.rows ?? []).filter((r) =>
      !q
      || String(r.pid).includes(q)
      || r.name.toLowerCase().includes(q)
      || r.user.toLowerCase().includes(q)
      || r.port.includes(q)
      || r.listenIp.toLowerCase().includes(q),
    );
    const sign = sort.dir === 'asc' ? 1 : -1;
    return [...list].sort((a, b) => {
      const av = sortValue(a, sort.key);
      const bv = sortValue(b, sort.key);
      return typeof av === 'number' && typeof bv === 'number'
        ? (av - bv) * sign
        : String(av).localeCompare(String(bv), 'zh-CN') * sign;
    });
  }, [snapshot?.rows, query, sort]);

  const toggleSort = (key: SortKey, numeric?: boolean) => {
    setSort((prev) => prev.key === key
      ? { key, dir: prev.dir === 'asc' ? 'desc' : 'asc' }
      : { key, dir: numeric ? 'desc' : 'asc' });
  };

  const selectRow = (row: ProcessNetworkRow) => {
    const next = { pid: row.pid, name: row.name };
    selectedRef.current = next;
    pendingTargetRef.current = null;
    setSelected(next);
  };

  const toggleExpand = (key: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const confirmKill = async () => {
    if (!killConfirm) return;
    const { row, force } = killConfirm;
    setKillConfirm(null);
    try {
      await killProcess(sessionId, row.pid, force);
      onNotify(`已${force ? '强制' : ''}结束进程 ${row.pid} (${row.name})`);
      if (selectedRef.current?.pid === row.pid) {
        selectedRef.current = null;
        setSelected(null);
        setDetail(null);
      }
      void pullList();
    } catch (e) {
      onNotify(`结束进程失败：${parseIpcError(e).message}`);
    }
  };

  const hiddenStyle = visible ? undefined : ({ display: 'none' } as const);

  return (
    <div className="pn-pane" style={hiddenStyle}>
      <div className="pn-toolbar">
        <span className="pn-title">进程与网络</span>
        <input
          className="pn-search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="搜索 PID / 名称 / 用户 / 端口"
          aria-label="搜索进程"
        />
        <button type="button" className="pn-btn" onClick={() => void pullList()}>刷新</button>
        <span className="pn-hint">2s 自动更新</span>
      </div>

      {snapshot?.notice && (
        <div className="pn-notice" title={snapshot.notice}>
          <span className="pn-notice-icon">ⓘ</span> {snapshot.notice}
        </div>
      )}

      <div className="pn-table-wrap" style={{ height: listHeight }}>
        <table className="pn-table">
          <colgroup>
            {COLUMNS.map((c) => <col key={c.label} style={{ width: c.width }} />)}
          </colgroup>
          <thead>
            <tr>
              {COLUMNS.map((c) => (
                <th key={c.label}>
                  {c.key ? (
                    <button
                      type="button"
                      className={`pn-sort${sort.key === c.key ? ' active' : ''}`}
                      onClick={() => toggleSort(c.key!, c.numeric)}
                    >
                      {c.label}
                      {sort.key === c.key && <span className="pn-arrow">{sort.dir === 'asc' ? ' ▲' : ' ▼'}</span>}
                    </button>
                  ) : c.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {visibleRows.map((row) => {
              const key = rowKey(row);
              const isSelected = selected != null && rowMatches(row, selected);
              const extra = row.extraListens;
              return [
                <tr
                  key={key}
                  className={`pn-row${isSelected ? ' selected' : ''}`}
                  onClick={() => selectRow(row)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    selectRow(row);
                    setMenu({ x: e.clientX, y: e.clientY, row });
                  }}
                >
                  <td title={row.pid === 0 ? '远端权限不足，无法读取该进程 PID' : String(row.pid)}>
                    {row.pid === 0 ? '-' : row.pid}
                  </td>
                  <td title={row.user}>{row.user}</td>
                  <td>{row.cpu}</td>
                  <td>{row.mem}</td>
                  <td className="ellipsis" title={row.name}>{row.name}</td>
                  <td className="ellipsis" title={row.listenIp === '-' ? undefined : row.listenIp}>
                    {row.listenIp}
                    {extra.length > 0 && (
                      <button
                        type="button"
                        className="pn-expand"
                        title={`另有 ${extra.length} 个监听端点`}
                        onClick={(e) => { e.stopPropagation(); toggleExpand(key); }}
                      >
                        {expanded.has(key) ? '▾' : `▸${extra.length}`}
                      </button>
                    )}
                  </td>
                  <td>{row.port}</td>
                  <td>{row.protocol}</td>
                  <td>{row.ipCount}</td>
                  <td>{row.connCount}</td>
                  <td title={row.txTotal === '-' ? undefined : `累计上传 ${row.txTotal}`}>{row.txRate}</td>
                  <td title={row.rxTotal === '-' ? undefined : `累计下载 ${row.rxTotal}`}>{row.rxRate}</td>
                </tr>,
                ...(expanded.has(key) && extra.length > 0 ? [
                  <tr key={`${key}-extra`} className="pn-extra-row">
                    <td colSpan={12}>
                      其他监听端点：{extra.map((ep, i) => (
                        <span className="pn-endpoint" key={`${ep.ip}-${ep.port}-${ep.protocol}-${i}`}>
                          {ep.ip}:{ep.port} ({ep.protocol})
                        </span>
                      ))}
                    </td>
                  </tr>,
                ] : []),
              ];
            })}
          </tbody>
        </table>
        {visibleRows.length === 0 && (
          <div className="pn-empty">{snapshot ? '没有匹配的进程' : '采集进程与网络中…'}</div>
        )}
      </div>

      <div
        className="pn-splitter"
        title="拖动调整进程列表高度"
        onPointerDown={(e) => {
          e.preventDefault();
          splitRef.current = { start: e.clientY, base: listHeight, current: listHeight };
          document.body.style.cursor = 'row-resize';
          try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* ignore */ }
        }}
      />

      <div className="pn-detail-wrap">
        <div className="pn-detail-head">
          <span className="pn-title">进程详情</span>
          {selected && (
            <span className="pn-detail-tag">
              PID {selected.pid || '-'} · {selected.name}
            </span>
          )}
          <button
            type="button"
            className="pn-btn"
            disabled={!selected || selected.pid <= 0}
            onClick={() => selected && void pullDetail(selected.pid)}
          >
            刷新详情
          </button>
        </div>
        {detail && selected && detail.pid === selected.pid ? (
          <div className="pn-detail-cols">
            <div className="pn-detail-left">
              <div className="pn-detail-fields">
                <span className="k">PID</span><span className="v">{detail.pid}</span>
                <span className="k">名称</span><span className="v">{detail.name}</span>
                <span className="k">位置</span><span className="v" title={detail.exe}>{detail.exe}</span>
                <span className="k">工作目录</span><span className="v" title={detail.cwd}>{detail.cwd}</span>
                <span className="k">命令</span><span className="v" title={detail.cmd}>{detail.cmd}</span>
              </div>
              <div className="pn-detail-subtitle">关联连接 <b>{detail.connCount}</b></div>
              <div className="pn-detail-scroll">
                <table className="data-table pn-conn-table">
                  <colgroup>
                    <col style={{ width: 52 }} /><col style={{ width: 150 }} />
                    <col style={{ width: 160 }} /><col style={{ width: 90 }} />
                  </colgroup>
                  <thead>
                    <tr><th>协议</th><th>本地地址</th><th>对端地址（来源）</th><th>状态</th></tr>
                  </thead>
                  <tbody>
                    {detail.connections.map((c, i) => (
                      <tr key={`${c.protocol}-${c.localAddr}-${c.remoteAddr}-${c.state}-${i}`}>
                        <td>{c.protocol}</td>
                        <td className="ellipsis" title={c.localAddr}>{c.localAddr}</td>
                        <td className="ellipsis" title={c.remoteAddr}>{c.remoteAddr}</td>
                        <td>{c.state}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {detail.connections.length === 0 && (
                  <div className="pn-empty-inline">暂无归属该进程的连接或权限不足</div>
                )}
              </div>
            </div>
            <div className="pn-detail-right">
              <div className="pn-detail-subtitle">环境变量（{detail.env.length} 项）</div>
              <div className="pn-detail-scroll">
                <table className="data-table pn-env-table">
                  <colgroup><col style={{ width: 150 }} /><col /></colgroup>
                  <thead><tr><th>键</th><th>值</th></tr></thead>
                  <tbody>
                    {detail.env.map((entry, i) => {
                      const pos = entry.indexOf('=');
                      const k = pos >= 0 ? entry.slice(0, pos) : entry;
                      const v = pos >= 0 ? entry.slice(pos + 1) : '';
                      return (
                        <tr key={`${k}-${i}`}>
                          <td className="ellipsis" title={k}>{k}</td>
                          <td className="ellipsis" title={v}>{v}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
                {detail.env.length === 0 && (
                  <div className="pn-empty-inline">无可见环境变量或权限不足</div>
                )}
              </div>
            </div>
          </div>
        ) : (
          <div className="pn-detail-placeholder">
            {detailError || (selected && selected.pid === 0
              ? '远端权限不足，无法读取该进程的 PID 与详细信息'
              : '点击上方进程查看详细信息')}
          </div>
        )}
      </div>

      {menu && (
        <div
          className="context-menu"
          style={{
            left: Math.min(menu.x, window.innerWidth - 180),
            top: Math.min(menu.y, window.innerHeight - 160),
          }}
          onClick={(e) => e.stopPropagation()}
          onContextMenu={(e) => e.preventDefault()}
        >
          <div className="menu-hint">PID {menu.row.pid || '-'} · {menu.row.name}</div>
          <button
            type="button"
            onClick={() => { selectRow(menu.row); setMenu(null); }}
          >
            查看详情
          </button>
          <button
            type="button"
            disabled={menu.row.pid <= 0}
            onClick={() => {
              navigator.clipboard?.writeText(String(menu.row.pid)).catch(() => {});
              onNotify(`已复制 PID ${menu.row.pid}`);
              setMenu(null);
            }}
          >
            复制 PID
          </button>
          <div className="sep" />
          <button
            type="button"
            disabled={menu.row.pid <= 1}
            title={menu.row.pid <= 1 ? 'PID 无效或权限不足' : '发送 SIGTERM'}
            onClick={() => { setKillConfirm({ row: menu.row, force: false }); setMenu(null); }}
          >
            结束进程（SIGTERM）
          </button>
          <button
            type="button"
            className="danger"
            disabled={menu.row.pid <= 1}
            title={menu.row.pid <= 1 ? 'PID 无效或权限不足' : '发送 SIGKILL'}
            onClick={() => { setKillConfirm({ row: menu.row, force: true }); setMenu(null); }}
          >
            强制结束（SIGKILL）
          </button>
        </div>
      )}

      {killConfirm && (
        <div className="modal-mask" onMouseDown={() => setKillConfirm(null)}>
          <div className="modal" style={{ width: 380 }} onMouseDown={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <span>{killConfirm.force ? '强制结束进程' : '结束进程'}</span>
              <button className="modal-close" title="关闭" onClick={() => setKillConfirm(null)}>
                <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
                </svg>
              </button>
            </div>
            <div className="modal-body" style={{ fontSize: 13, lineHeight: 1.65 }}>
              确定{killConfirm.force ? '强制' : ''}结束进程 <b>{killConfirm.row.name}</b>（PID <b>{killConfirm.row.pid}</b>）吗？
              <br />
              {killConfirm.force
                ? '强制结束（SIGKILL）会立即终止进程，可能导致未保存的数据丢失，请谨慎操作。'
                : '将向该进程发送 SIGTERM 信号，请求其正常退出。'}
            </div>
            <div className="modal-foot">
              <button type="button" className="btn" onClick={() => setKillConfirm(null)}>取消</button>
              <button type="button" className="btn btn-danger" onClick={() => void confirmKill()}>
                {killConfirm.force ? '强制结束' : '结束进程'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
