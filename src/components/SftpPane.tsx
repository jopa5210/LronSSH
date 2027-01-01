import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import {
  isTauri,
  localPathKind,
  pickDownloadDir,
  sftpCreateFile,
  sftpDelete,
  sftpDownload,
  sftpDownloadDir,
  sftpList,
  sftpMkdir,
  sftpMove,
  sftpPickFolders,
  sftpPickUploads,
  sftpRename,
  sftpUpload,
  sftpUploadDir,
  checkSftpBookmarks,
  writeClipboardText,
} from '../api';
import type { BookmarkCheck, SftpBookmark, SftpEntry } from '../types';
import { ERROR_CODE, errText, parseIpcError } from '../errors';
import type { Boundary, ColKey } from '../sftpColumns';
import { useSftpResize } from '../useSftpResize';
import {
  ancestorPaths,
  canEditText,
  compareEntries,
  dirEntry,
  joinPath,
  type SortDir,
  type SortKey,
  type Target,
} from '../sftpEntries';
import FileEditor from './FileEditor';
import { FolderIcon } from './FolderIcon';

/** 「会话未连接」类错误的最大重试次数与间隔（等待 SSH 握手完成） */
const NOT_CONNECTED_RETRIES = 8;
const NOT_CONNECTED_DELAY_MS = 350;

/** 统一的 SFTP 请求重试策略：仅对结构化 SESSION_NOT_CONNECTED 重试，过期请求直接放弃 */
async function withConnectRetry<T>(
  call: () => Promise<T>,
  onSuccess: (value: T) => void,
  onFailure: (message: string) => void,
  isStale: () => boolean = () => false,
): Promise<void> {
  for (let n = 0; ; n++) {
    if (isStale()) return;
    try {
      const value = await call();
      if (!isStale()) onSuccess(value);
      return;
    } catch (e) {
      if (isStale()) return;
      const { code, message } = parseIpcError(e);
      if (code !== ERROR_CODE.SESSION_NOT_CONNECTED || n >= NOT_CONNECTED_RETRIES) {
        onFailure(message);
        return;
      }
      await new Promise<void>((resolve) => window.setTimeout(resolve, NOT_CONNECTED_DELAY_MS));
    }
  }
}

interface Props {
  sessionId: string;
  /** 当前会话 SSH 是否已连接；从 false→true 时自动刷新 SFTP（连接建立前的首屏请求会失败） */
  connected?: boolean;
  /** 是否为当前可见标签；隐藏标签不响应全局键盘/拖拽事件，切换时保留目录树与当前路径 */
  visible?: boolean;
  /** 设置变更（如显示隐藏文件）后递增，触发清空缓存并重新拉取 */
  refreshSeq?: number;
  /** 当前主机的路径收藏列表（由 App 层按 ip:port@user 隔离持有） */
  bookmarks?: SftpBookmark[];
  /** 收藏列表变更后回写 App 层并落盘 */
  onBookmarksChange?: (list: SftpBookmark[]) => void;
  onToggleCollapse: () => void;
}

const EMPTY_BOOKMARKS: SftpBookmark[] = [];

/** 收藏路径规范化：补前导 /、折叠连续 /、去尾部 /（根 / 除外） */
function normalizeBookmarkPath(p: string): string {
  let s = p.trim();
  if (!s.startsWith('/')) s = '/' + s;
  s = s.replace(/\/+/g, '/').replace(/\/+$/, '');
  return s || '/';
}

function defaultBookmarkLabel(p: string): string {
  return p.split('/').filter(Boolean).pop() || '/';
}

function bookmarkReason(reason?: string, offline = false): string {
  if (offline || reason === 'offline') return '当前未连接';
  switch (reason) {
    case 'not_dir': return '不是目录';
    case 'permission_denied': return '无访问权限';
    case 'timeout': return '检测超时';
    default: return '目录不存在';
  }
}

function BookmarkStarIcon({ active }: { active: boolean }) {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden="true">
      <path
        d="M8 1.6l1.95 3.95 4.36.63-3.16 3.08.75 4.34L8 11.54 4.1 13.6l.75-4.34L1.69 6.18l4.36-.63z"
        fill={active ? 'currentColor' : 'none'}
        stroke="currentColor"
        strokeWidth={active ? '1' : '1.2'}
        strokeLinejoin="round"
      />
    </svg>
  );
}

function BookmarkEditIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M11.2 2.3l2.5 2.5-7.4 7.4-3.3.8.8-3.3z" />
      <path d="M9.8 3.7l2.5 2.5" />
    </svg>
  );
}

function BookmarkDeleteIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
      <path d="M3.5 3.5l9 9M12.5 3.5l-9 9" />
    </svg>
  );
}

function FileIcon() {
  return (
    <svg className="entry-icon file" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
      <path d="M3 1.5h6.5L13 5v9.5H3z" style={{ fill: 'var(--surface-raised)', stroke: 'var(--muted)' }} strokeWidth="1" strokeLinejoin="round" />
      <path d="M9.5 1.5V5H13" style={{ fill: 'var(--border-soft)', stroke: 'var(--muted)' }} strokeWidth="1" strokeLinejoin="round" />
    </svg>
  );
}

function ExpandArrow({ expanded }: { expanded: boolean }) {
  return (
    <svg className="tree-arrow" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      {expanded ? (
        <path d="M4 6L8 10L12 6" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
      ) : (
        <path d="M6 4L10 8L6 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
      )}
    </svg>
  );
}

/** 行内重命名输入框：自动聚焦全选主文件名，Enter/Esc/失焦提交或取消，阻止冒泡以免触发行点击/拖拽/右键菜单 */
function InlineRename({
  initial,
  isDir,
  label = '重命名',
  onCommit,
  onCancel,
}: {
  initial: string;
  isDir: boolean;
  label?: string;
  onCommit: (value: string) => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(initial);
  const ref = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    // 文件默认只选主名（保留扩展名）；隐藏点文件或目录全选
    const dot = initial.lastIndexOf('.');
    const end = !isDir && dot > 0 ? dot : initial.length;
    el.setSelectionRange(0, end);
  }, [initial, isDir]);
  const finish = (commit: boolean) => {
    if (done.current) return;
    done.current = true;
    if (commit) onCommit(value);
    else onCancel();
  };
  return (
    <input
      ref={ref}
      className="sftp-inline-rename"
      value={value}
      maxLength={128}
      aria-label={label}
      onChange={(e) => setValue(e.target.value)}
      onBlur={() => finish(true)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Enter') { e.preventDefault(); finish(true); }
        else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
      }}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); }}
      onDragStart={(e) => { e.preventDefault(); e.stopPropagation(); }}
    />
  );
}

export function SftpPane({
  sessionId,
  connected = false,
  visible = true,
  refreshSeq = 0,
  bookmarks,
  onBookmarksChange,
  onToggleCollapse,
}: Props) {
  const [path, setPath] = useState('/root');
  const [editPath, setEditPath] = useState('/root');
  const [editing, setEditing] = useState(false);
  /** 目录访问历史栈：Alt+↑ / ↑ 按钮回退一格，Alt+↓ 前进一格（不改动栈内容） */
  const [navHistory, setNavHistory] = useState<string[]>(['/root']);
  const [navIndex, setNavIndex] = useState(0);
  const navHistoryRef = useRef(navHistory);
  navHistoryRef.current = navHistory;
  const navIndexRef = useRef(navIndex);
  navIndexRef.current = navIndex;
  const [entries, setEntries] = useState<SftpEntry[]>([]);
  const [childrenMap, setChildrenMap] = useState<Record<string, SftpEntry[]>>({});
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(['/', '/root']));
  const [menu, setMenu] = useState<{ x: number; y: number; area: 'tree' | 'files' } | null>(null);
  const [menuPos, setMenuPos] = useState<{ left: number; top: number } | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [treeSelected, setTreeSelected] = useState<Target | null>(null);
  /** 文件列表选中集合：普通点击单选，按住 Ctrl 点击加选/减选，Shift 点击范围选 */
  const [fileSelection, setFileSelection] = useState<Target[]>([]);
  const [anchorPath, setAnchorPath] = useState<string | null>(null);
  /** 仅当恰好选中一项时视为单目标（重命名/编辑/复制路径等基于此判断） */
  const fileSelected = fileSelection.length === 1 ? fileSelection[0] : null;
  const selectedPaths = new Set(fileSelection.map((t) => t.path));
  const activeSelected = menu?.area === 'tree' ? treeSelected : fileSelected;
  /** 文件列表处于多选时，右键菜单的下载/删除作用于整组；目录树仍为单选 */
  const menuMulti = menu?.area === 'files' && fileSelection.length > 1 ? fileSelection : null;
  const menuDownloadItems = menuMulti ?? (activeSelected ? [activeSelected] : []);
  const menuDeleteItems = menuMulti ?? (activeSelected ? [activeSelected] : []);
  const [notice, setNotice] = useState('');
  const [noticeError, setNoticeError] = useState(false);
  const [loading, setLoading] = useState(false);
  /** 外部文件拖入时的落点目标（null 表示不在有效投放区），用于高亮；kind 区分目录树节点 / 文件列表文件夹 / 文件列表空白 / 路径栏面包屑 */
  const [uploadDrop, setUploadDrop] = useState<{ kind: 'tree' | 'row' | 'files' | 'crumb'; dir: string } | null>(null);
  /** 远程内部拖动（文件/目录移动到其他文件夹）的落点高亮 */
  const [moveDrop, setMoveDrop] = useState<{ kind: 'tree' | 'row' | 'files' | 'crumb'; dir: string } | null>(null);
  /** 正在从文件列表拖出的远程条目（按住 Ctrl 多选时整组一起拖） */
  const [remoteDrag, setRemoteDrag] = useState<Target[]>([]);
  const remoteDragRef = useRef<Target[]>([]);
  const moveDropRef = useRef<{ kind: 'tree' | 'row' | 'files' | 'crumb'; dir: string } | null>(null);
  /** 拖动结束后短暂抑制随后的 click，避免拖完又重选一次行 */
  const suppressClickUntilRef = useRef(0);
  /** 组件卸载时兜底清理尚未结束的指针拖动，避免光标/选中态残留 */
  const dragCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => dragCleanupRef.current?.(), []);
  /** 跟随鼠标的拖拽浮层（由 pointermove 坐标驱动，跨平台一致） */
  const ghostRef = useRef<HTMLDivElement | null>(null);
  const ghostStartRef = useRef({ x: 0, y: 0 });
  /** 浮层语义模式：决定图标与提示文案（拖到文件夹上换成「放入文件夹」图标） */
  const [ghostMode, setGhostMode] = useState<'idle' | 'folder' | 'here'>('idle');
  const [ghostTarget, setGhostTarget] = useState('');
  const reqRef = useRef(0);
  /** 默认不排序：按服务器返回顺序展示，点表头后才排序 */
  const [sortKey, setSortKey] = useState<SortKey | null>(null);
  const [sortDir, setSortDir] = useState<SortDir>('asc');
  const {
    colWidths,
    nameWidth,
    treeWidth,
    resizingBoundary,
    suppressSortUntilRef,
    startTreeResize,
    startColResize,
  } = useSftpResize();
  const tableRef = useRef<HTMLTableElement>(null);

  const colResizer = (boundary: Boundary) => (
    <span
      className={`col-resizer ${resizingBoundary === boundary ? 'active' : ''}`}
      title="拖动调整列宽"
      onPointerDown={startColResize(boundary)}
      onClick={(e) => e.stopPropagation()}
    />
  );
  const [busy, setBusy] = useState(false);
  /** 单个 SFTP 命令长时间未返回时提供手动解锁，避免锁死整个面板 */
  const [busyStuck, setBusyStuck] = useState(false);
  const actionSeqRef = useRef(0);
  useEffect(() => {
    if (!busy) {
      setBusyStuck(false);
      return;
    }
    const t = window.setTimeout(() => setBusyStuck(true), 8000);
    return () => window.clearTimeout(t);
  }, [busy]);
  /** 内联新建草稿：与选择终端一致，不弹模态框，直接在文件列表插入可编辑行并聚焦名称 */
  const [createDraft, setCreateDraft] = useState<{
    mode: 'mkdir' | 'create';
    parent: string;
  } | null>(null);
  /** 行内重命名：area 区分触发自文件列表还是目录树，避免两处同时出现输入框 */
  const [inlineRename, setInlineRename] = useState<{
    path: string;
    oldName: string;
    isDir: boolean;
    area: 'files' | 'tree';
  } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<Target[]>([]);
  const [editorTarget, setEditorTarget] = useState<Target | null>(null);
  /** 路径收藏浮层与可达性检测状态 */
  const [bookmarksOpen, setBookmarksOpen] = useState(false);
  const [bookmarkChecks, setBookmarkChecks] = useState<Record<string, BookmarkCheck>>({});
  const [checkingBookmarks, setCheckingBookmarks] = useState(false);
  const [bookmarkEditId, setBookmarkEditId] = useState<string | null>(null);
  const [bmLabelDraft, setBmLabelDraft] = useState('');
  const [bmPathDraft, setBmPathDraft] = useState('');
  const [bmPopPos, setBmPopPos] = useState<{ left: number; top: number } | null>(null);
  const bmStarRef = useRef<HTMLButtonElement>(null);
  const checkSeqRef = useRef(0);

  const sortedEntries = useMemo(() => {
    const list = [...entries];
    if (!sortKey) return list;
    const sign = sortDir === 'asc' ? 1 : -1;
    list.sort((a, b) => {
      // 升序：文件夹在前、文件在后；降序整体反转（文件在前、文件夹在后）
      const dirDiff = (a.type === 'd' ? 0 : 1) - (b.type === 'd' ? 0 : 1);
      if (dirDiff !== 0) return dirDiff * sign;
      return compareEntries(a, b, sortKey) * sign;
    });
    return list;
  }, [entries, sortKey, sortDir]);

  const toggleSort = (key: SortKey) => {
    if (sortKey === key) setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    else {
      setSortKey(key);
      setSortDir('asc');
    }
  };

  const header = (key: SortKey, label: string, className = '', resizer?: Boundary) => (
    <th
      className={`sortable ${className}`}
      title={`按${label}排序`}
      onClick={() => {
        if (Date.now() < suppressSortUntilRef.current) return;
        toggleSort(key);
      }}
    >
      <span className="th-inner">
        {label}
        <span className={`sort-arrow ${sortKey === key ? 'active' : ''}`}>
          {sortKey === key ? (sortDir === 'asc' ? '▲' : '▼') : '▲'}
        </span>
      </span>
      {resizer !== undefined && colResizer(resizer)}
    </th>
  );

  const loadedRef = useRef<Set<string>>(new Set());
  const loadingRef = useRef<Set<string>>(new Set());

  const loadChildren = useCallback(
    (dir: string) => {
      if (loadedRef.current.has(dir) || loadingRef.current.has(dir)) return;
      loadingRef.current.add(dir);
      void withConnectRetry(
        () => sftpList(sessionId, dir, false),
        (list) => {
          loadedRef.current.add(dir);
          setChildrenMap((prev) => ({ ...prev, [dir]: list.filter((e) => e.type === 'd') }));
        },
        () => {
          loadedRef.current.add(dir);
          setChildrenMap((prev) => ({ ...prev, [dir]: [] }));
        },
      ).finally(() => {
        loadingRef.current.delete(dir);
      });
    },
    [sessionId],
  );

  const parentOf = (p: string) => {
    const i = p.lastIndexOf('/');
    return i <= 0 ? '/' : p.slice(0, i);
  };

  const refresh = (target = path) => {
    const req = ++reqRef.current;
    const start = Date.now();
    setLoading(true);
    void withConnectRetry(
      () => sftpList(sessionId, target, true),
      (list) => {
        setEntries(list);
        // 刷新后校准选中态：若条目已不在目标目录中则清除，避免对已删除条目继续操作
        setFileSelection((prev) => prev.filter((t) =>
          !(parentOf(t.path) === target && !list.some((e) => e.name === t.entry.name))));
      },
      (message) => flash(message, true),
      () => req !== reqRef.current,
    ).finally(() => {
      const remain = Math.max(0, 260 - (Date.now() - start));
      window.setTimeout(() => {
        if (req === reqRef.current) setLoading(false);
      }, remain);
    });
    loadedRef.current.delete(target);
    loadChildren(target);
  };

  useEffect(() => {
    setPath('/root');
    setEditPath('/root');
    setNavHistory(['/root']);
    setNavIndex(0);
    loadedRef.current.clear();
    loadingRef.current.clear();
    setChildrenMap({});
    setExpanded(new Set(['/', '/root']));
    ancestorPaths('/root').forEach(loadChildren);
  }, [sessionId, loadChildren]);

  useEffect(() => {
    refresh(path);
    ancestorPaths(path).forEach(loadChildren);
  }, [sessionId, path, loadChildren]);

  // SSH 连接建立晚于 SFTP 组件挂载时，连接就绪后清空此前失败加载的缓存并重新拉取
  const prevConnected = useRef(connected);
  useEffect(() => {
    if (connected && !prevConnected.current) {
      loadedRef.current.clear();
      loadingRef.current.clear();
      setChildrenMap({});
      refresh(path);
      ancestorPaths(path).forEach(loadChildren);
    }
    prevConnected.current = connected;
  }, [connected]);

  // 设置（如显示隐藏文件）变更后清空缓存并重新拉取列表
  const lastRefreshSeq = useRef(refreshSeq);
  useEffect(() => {
    if (refreshSeq === lastRefreshSeq.current) return;
    lastRefreshSeq.current = refreshSeq;
    loadedRef.current.clear();
    loadingRef.current.clear();
    setChildrenMap({});
    refresh(path);
    ancestorPaths(path).forEach(loadChildren);
  }, [refreshSeq]);

  useEffect(() => {
    if (!visible) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'F5') {
        e.preventDefault();
        refresh();
      }
      if (e.key === 'Escape') {
        setMenu(null);
        setBookmarksOpen(false);
        setBookmarkEditId(null);
        if (fileSelection.length) setFileSelection([]);
      }
      // 无弹窗、非路径编辑、非行内编辑时生效
      const inputFocused = document.activeElement instanceof HTMLInputElement
        || document.activeElement instanceof HTMLTextAreaElement;
      if (document.querySelector('.modal-mask') || inlineRename || createDraft || editing || busy || inputFocused) return;
      // Ctrl+A：全选当前目录文件列表
      if ((e.ctrlKey || e.metaKey) && (e.key === 'a' || e.key === 'A')) {
        if (sortedEntries.length) {
          e.preventDefault();
          setFileSelection(sortedEntries.map((x) => ({ path: joinPath(path, x.name), entry: x })));
          setAnchorPath(sortedEntries.length ? joinPath(path, sortedEntries[0].name) : null);
        }
      }
      // F2：对当前选中项就地重命名
      if (e.key === 'F2') {
        const t = fileSelected ?? treeSelected;
        if (t) {
          e.preventDefault();
          e.stopPropagation();
          startInlineRename(t, fileSelected ? 'files' : 'tree');
        }
      }
    };
    const onClick = () => {
      setMenu(null);
      setBookmarksOpen(false);
      setBookmarkEditId(null);
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('click', onClick);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('click', onClick);
    };
  });

  /** 右键菜单按实际宽高定位：下方放不下则向上翻，始终完整落在视口内 */
  useLayoutEffect(() => {
    if (!menu || !menuRef.current) {
      setMenuPos(null);
      return;
    }
    const el = menuRef.current;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const pad = 6;
    const left = Math.max(pad, Math.min(menu.x, window.innerWidth - w - pad));
    const down = menu.y + h <= window.innerHeight - pad;
    const top = down ? menu.y : Math.max(pad, Math.min(menu.y - h, window.innerHeight - h - pad));
    setMenuPos({ left, top });
  }, [menu, menuMulti?.length]);

  /**
   * 桌面端拖入本地文件到 SFTP：Tauri 原生事件提供绝对路径与物理坐标。
   * 根据落点决定上传目标目录：
   *  - 目录树节点 → 上传到该目录
   *  - 文件列表中的文件夹行 → 上传到该文件夹
   *  - 文件列表空白 → 上传到当前 path
   * 并在 enter / over 阶段高亮落点，leave / drop 后清除。
   */
  useEffect(() => {
    if (!isTauri || !visible) return;
    const targetAt = (x: number, y: number): { kind: 'tree' | 'row' | 'files' | 'crumb'; dir: string } | null => {
      const dpr = window.devicePixelRatio || 1;
      const el = document.elementFromPoint(x / dpr, y / dpr);
      if (!el) return null;
      const crumb = el.closest('.sftp-crumb[data-dir]') as HTMLElement | null;
      if (crumb?.dataset.dir) return { kind: 'crumb', dir: crumb.dataset.dir };
      const treeNode = el.closest('.tree-node') as HTMLElement | null;
      if (treeNode?.dataset.dir) return { kind: 'tree', dir: treeNode.dataset.dir };
      const row = el.closest('tr[data-entry-name]') as HTMLElement | null;
      if (row?.closest('.sftp-files')) {
        if (row.dataset.entryType === 'd' && row.dataset.entryName) {
          return { kind: 'row', dir: joinPath(path, row.dataset.entryName) };
        }
        return { kind: 'files', dir: path };
      }
      if (el.closest('.sftp-files')) return { kind: 'files', dir: path };
      return null;
    };
    let alive = true;
    let unlisten: (() => void) | undefined;
    let lastDrop = { sig: '', at: 0 };
    getCurrentWebview()
      .onDragDropEvent((event) => {
        if (!alive) return;
        if (event.payload.type === 'drop') {
          const t = targetAt(event.payload.position.x, event.payload.position.y);
          setUploadDrop(null);
          const paths = Array.from(new Set(event.payload.paths));
          if (t && paths.length) {
            // 同一次拖拽只应上传一遍：按「目标目录 + 路径集合」做短窗去重，
            // 防止 pasteboard 重复路径或事件重复派发导致上传两次
            const sig = `${t.dir}\0${paths.join('\0')}`;
            const now = Date.now();
            if (sig !== lastDrop.sig || now - lastDrop.at > 400) {
              lastDrop = { sig, at: now };
              void uploadFromPaths(paths, t.dir);
            }
          }
        } else if (event.payload.type === 'enter' || event.payload.type === 'over') {
          setUploadDrop(targetAt(event.payload.position.x, event.payload.position.y));
        } else if (event.payload.type === 'leave') {
          setUploadDrop(null);
        }
      })
      .then((fn) => {
        // 注册是异步 IPC：若 effect 已 cleanup（StrictMode 双挂载或 path/visible 变化），
        // 此时 unlisten 仍为 undefined，必须立刻注销，否则旧监听器残留会重复处理 drop
        if (alive) unlisten = fn;
        else fn();
      })
      .catch(() => {});
    return () => {
      alive = false;
      unlisten?.();
    };
  }, [sessionId, path, visible]);

  const applyPath = (p: string) => {
    setPath(p);
    setEditPath(p);
    setEditing(false);
    setFileSelection([]);
    setAnchorPath(null);
    setExpanded((prev) => new Set([...prev, ...ancestorPaths(p)]));
    ancestorPaths(p).forEach(loadChildren);
  };

  const navigate = (p: string) => {
    const hist = navHistoryRef.current.slice(0, navIndexRef.current + 1);
    if (hist[hist.length - 1] !== p) hist.push(p);
    setNavHistory(hist);
    setNavIndex(hist.length - 1);
    applyPath(p);
  };

  const goBack = () => {
    const i = navIndexRef.current;
    if (i <= 0) return;
    setNavIndex(i - 1);
    applyPath(navHistoryRef.current[i - 1]);
  };

  const goForward = () => {
    const i = navIndexRef.current;
    if (i >= navHistoryRef.current.length - 1) return;
    setNavIndex(i + 1);
    applyPath(navHistoryRef.current[i + 1]);
  };

  // ↑ 按钮：按目录层级返回上级，直到根目录 '/' 为止（与其它导航一致写入历史栈，保证 path 与指针同步）
  const goUp = () => {
    if (path === '/') return;
    navigate(parentOf(path));
  };

  // Alt+↑ / Alt+↓：基于访问历史栈回退 / 前进；SFTP 可见、无弹窗、非路径编辑时生效
  useEffect(() => {
    if (!visible) return;
    const onKey = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
      if (document.querySelector('.modal-mask')) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'ArrowUp') goBack();
      else goForward();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [visible]);

  const toggleExpand = (dir: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(dir)) next.delete(dir);
      else next.add(dir);
      return next;
    });
    loadChildren(dir);
  };

  const flash = (msg: string, error = false) => {
    setNotice(msg);
    setNoticeError(error);
    setTimeout(() => setNotice(''), 1800);
  };

  // ---------- 路径收藏：仅通过右键菜单添加，按主机隔离，本地落盘 ----------
  const bookmarkList = bookmarks ?? EMPTY_BOOKMARKS;

  const checkBookmarks = useCallback(async () => {
    if (!connected || !bookmarkList.length) {
      setBookmarkChecks({});
      setCheckingBookmarks(false);
      return;
    }
    const seq = ++checkSeqRef.current;
    setCheckingBookmarks(true);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // 前端兜底超时：即便后端 SFTP 探测未返回，也不能让列表长期停在「检测中」
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('check timeout')), 15000);
      });
      const res = await Promise.race([
        checkSftpBookmarks(sessionId, bookmarkList.map((b) => b.path)),
        timeout,
      ]);
      if (seq !== checkSeqRef.current) return;
      const map: Record<string, BookmarkCheck> = {};
      for (const r of res) map[r.path] = r;
      setBookmarkChecks(map);
    } catch {
      if (seq !== checkSeqRef.current) return;
      setBookmarkChecks({});
    } finally {
      if (timer) clearTimeout(timer);
      if (seq === checkSeqRef.current) setCheckingBookmarks(false);
    }
  }, [connected, sessionId, bookmarkList]);

  useEffect(() => {
    if (!bookmarksOpen || !visible) return;
    void checkBookmarks();
  }, [bookmarksOpen, visible, checkBookmarks]);

  // 切换主机/连接状态时清空检测缓存与编辑态
  useEffect(() => {
    setBookmarkChecks({});
    setBookmarkEditId(null);
  }, [sessionId, connected]);

  /** 收藏浮层用 fixed 定位，避免被 .sftp-wrap 的 overflow:hidden 裁切 */
  useLayoutEffect(() => {
    if (!bookmarksOpen || !bmStarRef.current) {
      setBmPopPos(null);
      return;
    }
    const rect = bmStarRef.current.getBoundingClientRect();
    const width = 340;
    const height = Math.min(280, 46 + bookmarkList.length * 44 + 28);
    const left = Math.max(6, Math.min(rect.left, window.innerWidth - width - 6));
    const spaceBelow = window.innerHeight - rect.bottom - 8;
    const top = spaceBelow >= Math.min(height, 180)
      ? rect.bottom + 3
      : Math.max(6, rect.top - height - 3);
    setBmPopPos({ left, top });
  }, [bookmarksOpen, bookmarkList.length]);

  const toggleBookmarks = () => {
    setBookmarksOpen((v) => {
      if (v) {
        setBookmarkEditId(null);
        setBookmarkChecks({});
      }
      return !v;
    });
  };

  const addBookmark = (rawPath: string) => {
    const p = normalizeBookmarkPath(rawPath);
    if (bookmarkList.some((b) => b.path === p)) {
      flash('已收藏该路径');
      setBookmarksOpen(true);
      return;
    }
    const item: SftpBookmark = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      path: p,
      label: null,
      createdAt: Date.now(),
    };
    onBookmarksChange?.([item, ...bookmarkList]);
    // 来源于当前连接可见的目录/文件列表项，直接判定可达
    setBookmarkChecks((prev) => ({ ...prev, [p]: { path: p, ok: true } }));
    setBookmarksOpen(true);
    flash(`已收藏 ${p}`);
  };

  const deleteBookmark = (b: SftpBookmark) => {
    onBookmarksChange?.(bookmarkList.filter((x) => x.id !== b.id));
    setBookmarkChecks((prev) => {
      if (!(b.path in prev)) return prev;
      const next = { ...prev };
      delete next[b.path];
      return next;
    });
    if (bookmarkEditId === b.id) setBookmarkEditId(null);
    flash(`已删除收藏 ${b.path}`);
  };

  const startBookmarkEdit = (b: SftpBookmark) => {
    setBookmarkEditId(b.id);
    setBmLabelDraft(b.label?.trim() || defaultBookmarkLabel(b.path));
    setBmPathDraft(b.path);
  };

  const saveBookmarkEdit = (b: SftpBookmark) => {
    const nextPath = normalizeBookmarkPath(bmPathDraft);
    const nextLabel = bmLabelDraft.trim() || defaultBookmarkLabel(nextPath);
    const oldLabel = b.label?.trim() || defaultBookmarkLabel(b.path);
    if (bookmarkList.some((x) => x.id !== b.id && x.path === nextPath)) {
      flash('已收藏该路径，未保存重复项', true);
      return;
    }
    if (nextPath !== b.path || nextLabel !== oldLabel) {
      onBookmarksChange?.(bookmarkList.map((x) => (
        x.id === b.id
          ? { ...x, path: nextPath, label: nextLabel === defaultBookmarkLabel(nextPath) ? null : nextLabel }
          : x
      )));
      if (nextPath !== b.path) {
        setBookmarkChecks((prev) => {
          if (!(b.path in prev)) return prev;
          const next = { ...prev };
          delete next[b.path];
          return next;
        });
        flash('已保存名称与路径，正在重新检测可达性');
      } else {
        flash(`已保存名称「${nextLabel}」`);
      }
    }
    setBookmarkEditId(null);
  };

  const invalidateTree = (dir: string) => {
    loadedRef.current.delete(dir);
    setChildrenMap((prev) => {
      if (!(dir in prev)) return prev;
      const next = { ...prev };
      delete next[dir];
      return next;
    });
    loadChildren(dir);
  };

  const runAction = async (
    fn: () => Promise<void>,
    successMsg?: string,
    treeDirs: string[] = [],
    quiet = false,
  ): Promise<boolean> => {
    if (busy) return false;
    const seq = ++actionSeqRef.current;
    setBusy(true);
    try {
      await fn();
      refresh();
      new Set([...ancestorPaths(path), ...treeDirs.flatMap(ancestorPaths)]).forEach(invalidateTree);
      if (successMsg && !quiet) flash(successMsg);
      return true;
    } catch (e) {
      if (!quiet) {
        const msg = errText(e);
        flash(/No such file|不存在/i.test(msg) ? '目标不存在或已被删除' : msg, true);
      }
      return false;
    } finally {
      if (seq === actionSeqRef.current) setBusy(false);
    }
  };

  const uploadFromPaths = async (paths: string[], targetDir = path) => {
    if (!paths.length) return;
    // 传输结果由传输面板统一呈现，不弹右下角 toast
    await runAction(async () => {
      const dirs: string[] = [];
      const files: string[] = [];
      for (const p of paths) {
        if ((await localPathKind(p)) === 'dir') dirs.push(p);
        else files.push(p);
      }
      if (files.length) await sftpUpload(sessionId, targetDir, files);
      for (const d of dirs) await sftpUploadDir(sessionId, targetDir, d);
    }, undefined, [], true);
  };

  const triggerUpload = async () => {
    const paths = await sftpPickUploads();
    if (paths?.length) void uploadFromPaths(paths);
  };

  const triggerFolderUpload = async () => {
    const paths = await sftpPickFolders();
    if (paths?.length) void uploadFromPaths(paths);
  };

  /** 目录下载弹一次保存位置选择器；文件与目录可混合批量下载 */
  const downloadTargets = async (targets: Target[]) => {
    if (!targets.length) return;
    const dirs = targets.filter((t) => t.entry.type === 'd');
    const files = targets.filter((t) => t.entry.type !== 'd');
    // 原生保存位置对话框在 busy 之外等待，避免取消/超时后锁死整个 SFTP 面板
    let parent = '';
    if (dirs.length) {
      parent = (await pickDownloadDir('选择文件夹保存位置')) ?? '';
      if (!parent && !files.length) return;
    }
    await runAction(async () => {
      for (const f of files) {
        await sftpDownload(sessionId, f.path, f.entry.name);
      }
      if (parent) {
        for (const d of dirs) {
          await sftpDownloadDir(sessionId, d.path, parent, d.entry.name);
        }
      }
    }, undefined, [], true);
  };

  const downloadTarget = (target: Target) => downloadTargets([target]);

  /** 按视口坐标判定内部移动落点：路径栏面包屑 / 目录树节点 / 文件夹行 / 文件列表空白区 */
  const moveTargetAtPoint = (clientX: number, clientY: number): { kind: 'tree' | 'row' | 'files' | 'crumb'; dir: string } | null => {
    const el = document.elementFromPoint(clientX, clientY);
    if (!el) return null;
    const crumb = el.closest('.sftp-crumb[data-dir]') as HTMLElement | null;
    if (crumb?.dataset.dir) return { kind: 'crumb', dir: crumb.dataset.dir };
    const treeNode = el.closest('.tree-node') as HTMLElement | null;
    if (treeNode?.dataset.dir) return { kind: 'tree', dir: treeNode.dataset.dir };
    const row = el.closest('tr[data-entry-name]') as HTMLElement | null;
    if (row?.closest('.sftp-files')) {
      if (row.dataset.entryType === 'd' && row.dataset.entryName) {
        return { kind: 'row', dir: joinPath(path, row.dataset.entryName) };
      }
      return { kind: 'files', dir: path };
    }
    if (el.closest('.sftp-files')) return { kind: 'files', dir: path };
    return null;
  };

  /** 单次拖动要移动的条目集合：拖到已选中的行则整组移动，否则只拖当前行 */
  const dragItemsOf = (target: Target): Target[] =>
    selectedPaths.has(target.path) && fileSelection.length > 1 ? fileSelection : [target];

  /** 执行一次远程移动（drop 与 dragend 兜底共用），支持整组批量移动 */
  const performRemoteMove = (items: { path: string; name: string }[], dir: string) => {
    // 过滤掉落到自身、原父目录或目标目录子树的无效项
    const valid = items.filter((t) => t.path !== dir && parentOf(t.path) !== dir && !dir.startsWith(`${t.path}/`));
    if (!valid.length) return;
    void runAction(async () => {
      for (const t of valid) {
        await sftpMove(sessionId, t.path, dir);
      }
    }, `已移动 ${valid.length > 1 ? `${valid.length} 项` : valid[0].name} → ${dir}`,
      [...valid.flatMap((t) => [parentOf(t.path)]), dir]);
    valid.forEach((t) => clearSelectionAt(t.path));
  };

  /** 浮层挂载后立即显形，避免第一帧透明 */
  useEffect(() => {
    if (remoteDrag.length) ghostRef.current?.classList.add('visible');
  }, [remoteDrag]);

  /**
   * 远程文件/目录拖动（Pointer Events）：拖到其它文件夹即移动，按住 Cmd/Ctrl 多选时整组一起拖。
   * 不用 HTML5 Drag and Drop —— macOS WKWebView 下 Tauri 的原生拖放处理器会拦截
   * draggingEntered / performDragOperation，页面内部的 dragover/drop 收不到；
   * Pointer Events 跨平台行为一致，且不影响本地文件从系统拖入上传（Tauri onDragDropEvent）。
   */
  const startRemotePointerDrag = (e: React.PointerEvent, target: Target) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest('input, button, textarea, select')) return;
    const items = dragItemsOf(target);
    const startX = e.clientX;
    const startY = e.clientY;
    let started = false;
    let lastDrop: ReturnType<typeof moveTargetAtPoint> = null;

    const updateGhost = (clientX: number, clientY: number) => {
      const g = ghostRef.current;
      if (g) {
        g.style.transform = `translate3d(${clientX + 14}px, ${clientY + 14}px, 0)`;
        g.classList.add('visible');
      }
      const t = moveTargetAtPoint(clientX, clientY);
      if (t?.dir !== lastDrop?.dir || t?.kind !== lastDrop?.kind) {
        lastDrop = t;
        moveDropRef.current = t;
        setMoveDrop(t);
        if (!t) {
          setGhostMode('here');
          setGhostTarget('');
          return;
        }
        const first = items[0];
        // 「放入某个文件夹」还是「留在当前目录」
        setGhostMode(t?.kind === 'tree' || t?.kind === 'row' || t?.kind === 'crumb' ? 'folder' : 'here');
        setGhostTarget(t?.kind === 'crumb'
          ? (t.dir === '/' ? '根目录 /' : (t.dir.split('/').pop() || '/'))
          : (t.dir === parentOf(first?.path || '') ? '当前目录' : (t.dir.split('/').pop() || '/')));
      }
    };

    const cleanup = () => {
      document.removeEventListener('pointermove', onMove, true);
      document.removeEventListener('pointerup', onUp, true);
      document.removeEventListener('pointercancel', onCancel, true);
      document.documentElement.classList.remove('sftp-pointer-dragging');
      document.body.style.cursor = '';
      ghostRef.current?.classList.remove('visible');
      remoteDragRef.current = [];
      moveDropRef.current = null;
      setRemoteDrag([]);
      setMoveDrop(null);
      setGhostMode('idle');
      dragCleanupRef.current = null;
    };
    dragCleanupRef.current = cleanup;

    const onMove = (ev: PointerEvent) => {
      if (!started) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 6) return;
        started = true;
        ghostStartRef.current = { x: startX, y: startY };
        remoteDragRef.current = items;
        document.documentElement.classList.add('sftp-pointer-dragging');
        document.body.style.cursor = 'grabbing';
        setGhostMode('idle');
        setRemoteDrag(items);
      }
      ev.preventDefault();
      updateGhost(ev.clientX, ev.clientY);
    };

    const onUp = (ev: PointerEvent) => {
      const t = started ? moveTargetAtPoint(ev.clientX, ev.clientY) : null;
      cleanup();
      if (started) suppressClickUntilRef.current = Date.now() + 250;
      if (t) performRemoteMove(items.map((it) => ({ path: it.path, name: it.entry.name })), t.dir);
    };

    const onCancel = () => cleanup();

    document.addEventListener('pointermove', onMove, true);
    document.addEventListener('pointerup', onUp, true);
    document.addEventListener('pointercancel', onCancel, true);
  };

  /** 删除/重命名成功后清除指向旧路径的选中态，避免右键菜单仍对已不存在的目标提供操作 */
  const clearSelectionAt = (oldPath: string, newPath?: string) => {
    const mapSel = (sel: Target | null): Target | null => {
      if (!sel) return sel;
      const hit = sel.path === oldPath || sel.path.startsWith(`${oldPath}/`);
      if (!hit) return sel;
      return newPath && sel.path === oldPath
        ? { path: newPath, entry: { ...sel.entry, name: newPath.split('/').pop() || sel.entry.name } }
        : null;
    };
    setFileSelection((prev) => prev
      .filter((t) => !(t.path === oldPath || t.path.startsWith(`${oldPath}/`)))
      .map((t) => newPath && t.path === oldPath
        ? { path: newPath, entry: { ...t.entry, name: newPath.split('/').pop() || t.entry.name } }
        : t));
    setTreeSelected(mapSel);
  };

  // 草稿行出现在长列表末尾时滚动到可视区域，保证新建输入框立即可见
  useEffect(() => {
    if (!createDraft) return;
    document.querySelector('.sftp-create-draft input')?.scrollIntoView({ block: 'nearest' });
  }, [createDraft]);

  /** 提交内联新建：空名称视为取消，成功后刷新父目录树与列表 */
  const commitCreateDraft = async (value: string) => {
    const d = createDraft;
    setCreateDraft(null);
    if (!d) return;
    const name = value.trim();
    if (!name) return;
    const task =
      d.mode === 'mkdir'
        ? () => sftpMkdir(sessionId, d.parent, name)
        : () => sftpCreateFile(sessionId, d.parent, name);
    const label = d.mode === 'mkdir' ? '新建文件夹' : '新建文件';
    await runAction(task, `已${label} ${name}`, [d.parent]);
  };

  /** 提交行内重命名：空/同名视为取消；成功后刷新父目录树与列表，并同步当前路径与选中态 */
  const startInlineRename = (target: Target, area: 'files' | 'tree') => {
    if (target.path === '/') return;
    setInlineRename({
      path: target.path,
      oldName: target.entry.name,
      isDir: target.entry.type === 'd',
      area,
    });
    setMenu(null);
  };

  const commitInlineRename = async (value: string) => {
    const r = inlineRename;
    setInlineRename(null);
    if (!r) return;
    const name = value.trim();
    if (!name || name === r.oldName) return;
    const parent = parentOf(r.path);
    const newPath = joinPath(parent, name);
    const ok = await runAction(
      () => sftpRename(sessionId, r.path, name),
      `已重命名为 ${name}`,
      [parent],
    );
    if (!ok) return;
    clearSelectionAt(r.path, newPath);
    // 若重命名的是当前目录或其祖先，同步更新当前路径与面包屑
    if (path === r.path || path.startsWith(`${r.path}/`)) {
      navigate(newPath + path.slice(r.path.length));
    }
  };

  const submitDelete = async () => {
    const items = confirmDelete;
    if (!items.length) return;
    setConfirmDelete([]);
    const ok = await runAction(async () => {
      for (const t of items) {
        await sftpDelete(sessionId, t.path, t.entry.type === 'd');
      }
    }, `已删除 ${items.length > 1 ? `${items.length} 项` : items[0].entry.name}`,
      items.map((t) => parentOf(t.path)));
    if (ok) items.forEach((t) => clearSelectionAt(t.path));
  };

  const renderBranch = (dir: string, name: string, depth: number) => {
    const isExpanded = expanded.has(dir);
    const children = childrenMap[dir];
    const isLeaf = children !== undefined && children.length === 0;
    return (
      <div key={dir}>
        <div
          data-dir={dir}
          className={`tree-node ${path === dir ? 'active' : ''} ${treeSelected?.path === dir ? 'selected' : ''} ${activeDrop?.kind === 'tree' && activeDrop.dir === dir ? 'drop-target' : ''} ${inlineRename?.area === 'tree' && inlineRename.path === dir ? 'inline-renaming' : ''}`}
          style={{ paddingLeft: 4 + depth * 14 }}
          onClick={() => {
            navigate(dir);
            setTreeSelected({ path: dir, entry: dirEntry(name) });
          }}
          onContextMenu={(ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            setTreeSelected({ path: dir, entry: dirEntry(name) });
            setMenu({ x: ev.clientX, y: ev.clientY, area: 'tree' });
          }}
          title={dir}
        >
          <span
            className="tree-arrow-wrap"
            onClick={(e) => {
              if (isLeaf) return;
              e.stopPropagation();
              toggleExpand(dir);
            }}
          >
            {!isLeaf && <ExpandArrow expanded={isExpanded} />}
          </span>
          <FolderIcon size={16} className="entry-icon folder" />
          {inlineRename?.area === 'tree' && inlineRename.path === dir ? (
            <InlineRename
              initial={inlineRename.oldName}
              isDir
              onCommit={(v) => void commitInlineRename(v)}
              onCancel={() => setInlineRename(null)}
            />
          ) : (
            <span className="tree-label">{name}</span>
          )}
        </div>
        {isExpanded && (children ?? []).map((child) => renderBranch(joinPath(dir, child.name), child.name, depth + 1))}
      </div>
    );
  };

  const crumbs = path.split('/').filter(Boolean).map((seg, i, arr) => ({
    label: seg,
    dir: '/' + arr.slice(0, i + 1).join('/'),
  }));
  /** 本地上传落点与远程内部移动落点共用同一套高亮样式 */
  const activeDrop = moveDrop ?? uploadDrop;

  return (
    <div className="sftp" style={{ display: visible ? 'flex' : 'none' }}>
      <div className="sftp-body">
        <div
          className="sftp-tree"
          style={{ flex: `0 0 ${treeWidth}px` }}
          onContextMenu={(e) => {
            e.preventDefault();
            setMenu({ x: e.clientX, y: e.clientY, area: 'tree' });
          }}
        >
          {renderBranch('/', '/', 0)}
        </div>
        <div
          className="tree-splitter"
          title="拖动调整目录树宽度"
          onPointerDown={startTreeResize}
        />
        <div className="sftp-files-wrap">
        <div className="sftp-pathbar" title={path}>
          <div className="sftp-nav-group">
            <button
              className="sftp-nav-btn"
              title="返回上级目录"
              disabled={path === '/'}
              onClick={goUp}
            >
              <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
                <path d="M8 12.5V3.5M4 7l4-4 4 4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
            <button
              className="sftp-nav-btn"
              title="刷新 (F5)"
              onClick={() => refresh()}
            >
              <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
                <path d="M12.8 6A5 5 0 1 0 13 9" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                <path d="M13 3v3h-3" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
            <button
              className="sftp-nav-btn"
              title="新建文件夹"
              disabled={busy}
              onClick={() => setCreateDraft({ mode: 'mkdir', parent: path })}
            >
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M1.5 4.2A1.2 1.2 0 0 1 2.7 3h3.4l1.3 1.5h5.9A1.2 1.2 0 0 1 14.5 5.7v6.6a1.2 1.2 0 0 1-1.2 1.2H2.7a1.2 1.2 0 0 1-1.2-1.2z" />
                <path d="M8 7v4M6 9h4" strokeWidth="1.3" />
              </svg>
            </button>
            <button
              className="sftp-nav-btn"
              title="新建文件"
              disabled={busy}
              onClick={() => setCreateDraft({ mode: 'create', parent: path })}
            >
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M2.4 2.4h6.4L12 5.4v7.2a.9.9 0 0 1-.9.9H3.3a.9.9 0 0 1-.9-.9z" />
                <path d="M8.8 2.4v3h3.2" />
                <path d="M6.9 6.4v4M4.9 8.4h4" strokeWidth="1.3" />
              </svg>
            </button>
            <button
              ref={bmStarRef}
              className={`sftp-nav-btn bm-star-btn${bookmarksOpen ? ' active' : ''}`}
              title={bookmarksOpen ? '收起路径收藏夹' : '打开路径收藏夹'}
              onClick={(e) => {
                e.stopPropagation();
                toggleBookmarks();
              }}
            >
              <BookmarkStarIcon active={bookmarksOpen} />
            </button>
          </div>
          <span className="sftp-pathbar-sep" />
          {editing ? (
            <input
              autoFocus
              value={editPath}
              onChange={(e) => setEditPath(e.target.value)}
              onBlur={() => setEditing(false)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') navigate(editPath.trim() || '/');
                if (e.key === 'Escape') {
                  setEditPath(path);
                  setEditing(false);
                }
              }}
            />
          ) : (
            <div className="sftp-breadcrumb" onClick={() => setEditing(true)} title="点击输入绝对路径">
              <span
                data-dir="/"
                className={`sftp-crumb ${path === '/' ? 'cur' : ''} ${activeDrop?.kind === 'crumb' && activeDrop.dir === '/' ? 'drop-target' : ''}`}
                onClick={(e) => { e.stopPropagation(); navigate('/'); }}
              >/</span>
              {crumbs.map((c, i) => (
                <span key={c.dir} className="sftp-crumb-wrap">
                  <span className="sftp-crumb-sep">›</span>
                  <span
                    data-dir={c.dir}
                    className={`sftp-crumb ${i === crumbs.length - 1 ? 'cur' : ''} ${activeDrop?.kind === 'crumb' && activeDrop.dir === c.dir ? 'drop-target' : ''}`}
                    title={c.dir}
                    onClick={(e) => { e.stopPropagation(); navigate(c.dir); }}
                  >{c.label}</span>
                </span>
              ))}
            </div>
          )}
          {loading && <span className="sftp-spinner" title="加载中" />}
          <button className="sftp-collapse-btn" title="收起 SFTP" onClick={onToggleCollapse}>
            ▾
          </button>
          {bookmarksOpen && bmPopPos && (
            <div
              className="bm-popover"
              style={{ left: bmPopPos.left, top: bmPopPos.top }}
              onClick={(e) => e.stopPropagation()}
            >
              <div className="bm-head">
                <span className="bm-title">路径收藏</span>
                <button
                  className="bm-mini-btn"
                  disabled={!connected || checkingBookmarks}
                  onClick={() => void checkBookmarks()}
                >刷新</button>
              </div>
              <div className="bm-list">
                {bookmarkList.length === 0 ? (
                  <div className="bm-empty">
                    <strong>还没有收藏路径</strong>
                    在 SFTP 空白处、文件或文件夹上右键
                    <br />
                    选择「添加到收藏」即可保存路径
                  </div>
                ) : bookmarkList.map((b) => {
                  const check = bookmarkChecks[b.path];
                  const offline = !connected;
                  const checkingThis = checkingBookmarks && !check;
                  const dead = !offline && !checkingThis && check && !check.ok;
                  const disabled = offline || checkingThis || Boolean(dead);
                  const reason = bookmarkReason(check?.reason, offline);
                  const label = b.label?.trim() || defaultBookmarkLabel(b.path);
                  const isEditing = bookmarkEditId === b.id;
                  return (
                    <div
                      key={b.id}
                      className={`bm-item${disabled ? ' dead' : ''}${isEditing ? ' editing' : ''}`}
                      title={disabled ? `${reason}，不能跳转；可编辑路径修正或删除` : '单击跳转；双击名称或路径可编辑'}
                      onBlur={(e) => {
                        if (isEditing && !e.currentTarget.contains(e.relatedTarget as Node)) {
                          saveBookmarkEdit(b);
                        }
                      }}
                      onClick={() => {
                        if (disabled || isEditing) return;
                        navigate(b.path);
                        setBookmarksOpen(false);
                      }}
                    >
                      <span className="bm-icon"><FolderIcon size={16} className="entry-icon folder" /></span>
                      <span
                        className="bm-body"
                        onDoubleClick={(e) => {
                          if (checkingThis) return;
                          e.stopPropagation();
                          startBookmarkEdit(b);
                        }}
                      >
                        {isEditing ? (
                          <>
                            <div className="bm-name">
                              <input
                                autoFocus
                                className="bm-rename-input"
                                value={bmLabelDraft}
                                aria-label="收藏名称"
                                onChange={(e) => setBmLabelDraft(e.target.value)}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') { e.preventDefault(); saveBookmarkEdit(b); }
                                  else if (e.key === 'Escape') { e.preventDefault(); setBookmarkEditId(null); }
                                }}
                              />
                            </div>
                            <div className="bm-path">
                              <input
                                className="bm-rename-input bm-path-input"
                                value={bmPathDraft}
                                aria-label="收藏路径"
                                onChange={(e) => setBmPathDraft(e.target.value)}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') { e.preventDefault(); saveBookmarkEdit(b); }
                                  else if (e.key === 'Escape') { e.preventDefault(); setBookmarkEditId(null); }
                                }}
                              />
                            </div>
                          </>
                        ) : (
                          <>
                            <div className="bm-name">
                              {label}
                              {disabled && <span className="bm-badge">{reason}</span>}
                            </div>
                            <div className="bm-path">{b.path}</div>
                          </>
                        )}
                      </span>
                      {/* 检测中也保留删除按钮（定稿：检测中仅可删除），避免探测慢时无法删除 */}
                      <span className="bm-actions">
                        {checkingThis && <span className="sftp-spinner" title="检测中" />}
                        {!checkingThis && (
                          <button
                            className="bm-edit"
                            title="编辑名称与路径"
                            onClick={(e) => {
                              e.stopPropagation();
                              if (isEditing) saveBookmarkEdit(b);
                              else startBookmarkEdit(b);
                            }}
                          ><BookmarkEditIcon /></button>
                        )}
                        <button
                          className="bm-del"
                          title="删除收藏"
                          onClick={(e) => {
                            e.stopPropagation();
                            deleteBookmark(b);
                          }}
                        ><BookmarkDeleteIcon /></button>
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
        <div
          className={`sftp-files ${activeDrop?.kind === 'files' ? 'drop-target' : ''}`}
          onClick={(e) => {
            // 点击列表空白区（行、表头、控件之外）取消文件选择
            const el = e.target as HTMLElement;
            if (el.closest('tr, thead, button, input')) return;
            if (fileSelection.length) {
              setFileSelection([]);
              setAnchorPath(null);
            }
            setMenu(null);
          }}
          onContextMenu={(e) => {
            e.preventDefault();
            setMenu({ x: e.clientX, y: e.clientY, area: 'files' });
          }}
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
          }}
        >
          <table
            className="sftp-table"
            ref={tableRef}
            style={{ width: nameWidth + (Object.keys(colWidths) as ColKey[]).reduce((s, k) => s + colWidths[k], 0) }}
          >
            <colgroup>
              <col style={{ width: nameWidth }} />
              <col style={{ width: colWidths.size }} />
              <col style={{ width: colWidths.type }} />
              <col style={{ width: colWidths.time }} />
              <col style={{ width: colWidths.perm }} />
              <col style={{ width: colWidths.owner }} />
            </colgroup>
            <thead>
              <tr>
                {header('name', '文件名', '', 0)}
                {header('size', '大小', 'num', 1)}
                <th>类型{colResizer(2)}</th>
                {header('modified', '修改时间', '', 3)}
                <th>权限{colResizer(4)}</th>
                <th>用户·用户组</th>
              </tr>
            </thead>
            <tbody>
              {sortedEntries.map((e) => {
                const fullPath = joinPath(path, e.name);
                const isDropRow = activeDrop?.kind === 'row' && activeDrop.dir === fullPath;
                return (
                <tr
                  key={e.name}
                  data-entry-name={e.name}
                  data-entry-type={e.type}
                  className={`${e.type === 'd' ? 'dir' : ''} ${selectedPaths.has(fullPath) ? 'selected' : ''} ${isDropRow ? 'drop-target' : ''} ${remoteDrag.some((t) => t.path === fullPath) ? 'drag-source' : ''} ${inlineRename?.area === 'files' && inlineRename.path === fullPath ? 'inline-renaming' : ''}`}
                  onClick={(ev) => {
                    if (Date.now() < suppressClickUntilRef.current) return;
                    const t = { path: fullPath, entry: e };
                    if (ev.ctrlKey || ev.metaKey) {
                      // 按住 Ctrl：加选 / 减选
                      setFileSelection((prev) => selectedPaths.has(fullPath)
                        ? prev.filter((x) => x.path !== fullPath)
                        : [...prev, t]);
                      setAnchorPath(fullPath);
                    } else if (ev.shiftKey && anchorPath) {
                      // 按住 Shift：从锚点到当前行的范围选
                      const a = sortedEntries.findIndex((x) => joinPath(path, x.name) === anchorPath);
                      const b = sortedEntries.findIndex((x) => joinPath(path, x.name) === fullPath);
                      if (a >= 0 && b >= 0) {
                        const [from, to] = a < b ? [a, b] : [b, a];
                        setFileSelection(sortedEntries.slice(from, to + 1).map((x) => ({
                          path: joinPath(path, x.name),
                          entry: x,
                        })));
                      } else {
                        setFileSelection([t]);
                        setAnchorPath(fullPath);
                      }
                    } else if (fileSelection.length === 1 && fileSelection[0].path === fullPath) {
                      // 再次单击已选中的行：取消选择
                      setFileSelection([]);
                      setAnchorPath(null);
                    } else {
                      setFileSelection([t]);
                      setAnchorPath(fullPath);
                    }
                  }}
                  onDoubleClick={() => {
                    if (e.type === 'd') navigate(fullPath);
                    else void downloadTarget({ path: fullPath, entry: e });
                  }}
                  onPointerDown={(ev) => startRemotePointerDrag(ev, { path: fullPath, entry: e })}
                  onContextMenu={(ev) => {
                    ev.preventDefault();
                    ev.stopPropagation();
                    // 右键命中已选中的行时保留多选，否则只选中当前行
                    if (!selectedPaths.has(fullPath)) {
                      setFileSelection([{ path: fullPath, entry: e }]);
                      setAnchorPath(fullPath);
                    }
                    setMenu({ x: ev.clientX, y: ev.clientY, area: 'files' });
                  }}
                >
                  <td>
                    <span className="entry-cell">
                      {e.type === 'd' ? <FolderIcon className="entry-icon folder" /> : <FileIcon />}
                      {inlineRename?.area === 'files' && inlineRename.path === fullPath ? (
                        <InlineRename
                          initial={inlineRename.oldName}
                          isDir={e.type === 'd'}
                          onCommit={(v) => void commitInlineRename(v)}
                          onCancel={() => setInlineRename(null)}
                        />
                      ) : (
                        <span className="entry-name" title={e.name}>{e.name}</span>
                      )}
                    </span>
                  </td>
                  <td className="num">{e.size}</td>
                  <td>{e.type === 'd' ? '文件夹' : '文件'}</td>
                  <td>{e.modified}</td>
                  <td>{e.permissions}</td>
                  <td>{e.owner}</td>
                </tr>
                );
              })}
              {createDraft?.parent === path && (
                <tr className="inline-renaming sftp-create-draft">
                  <td>
                    <span className="entry-cell">
                      {createDraft.mode === 'mkdir'
                        ? <FolderIcon size={16} className="entry-icon folder" />
                        : <FileIcon />}
                      <InlineRename
                        initial=""
                        isDir={createDraft.mode === 'mkdir'}
                        label={createDraft.mode === 'mkdir' ? '新建文件夹名称' : '新建文件名称'}
                        onCommit={(v) => void commitCreateDraft(v)}
                        onCancel={() => setCreateDraft(null)}
                      />
                    </span>
                  </td>
                  <td /><td /><td /><td /><td />
                </tr>
              )}
            </tbody>
          </table>
        </div>
        {loading && (
          <div className="sftp-loading">
            <span className="sftp-spinner" />
            <span>加载中…</span>
          </div>
        )}
        </div>
      </div>
      {remoteDrag.length > 0 && (
        <div
          className={`sftp-drag-ghost mode-${ghostMode}`}
          ref={ghostRef}
          style={{ transform: `translate3d(${ghostStartRef.current.x + 14}px, ${ghostStartRef.current.y + 14}px, 0)` }}
        >
          <span className="sftp-drag-ghost-icon" key={ghostMode} aria-hidden="true">
            {ghostMode === 'folder' ? (
              /* 悬停到文件夹：打开的文件夹 + 向下箭头，表示「放入此文件夹」 */
              <svg width="18" height="18" viewBox="0 0 18 18">
                <path d="M1.5 4.6a1.2 1.2 0 0 1 1.2-1.2h3.6l1.4 1.6h6.6a1.2 1.2 0 0 1 1.2 1.2v1.2H1.5z" fill="var(--teal-border)" stroke="var(--teal-text)" strokeWidth="1.1" strokeLinejoin="round" />
                <path d="M1.5 7.4h14.6l-1.3 6.4a1.2 1.2 0 0 1-1.2 1H2.8a1.2 1.2 0 0 1-1.2-1z" fill="var(--teal-surface)" stroke="var(--teal-text)" strokeWidth="1.1" strokeLinejoin="round" />
                <path d="M9 9.2v4.2M7.2 11.8L9 13.6l1.8-1.8" fill="none" stroke="var(--teal-text)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            ) : remoteDrag.length > 1 ? (
              <svg width="16" height="16" viewBox="0 0 16 16"><rect x="1.5" y="1.5" width="8" height="8" rx="1" fill="none" stroke="currentColor" strokeWidth="1.2" /><rect x="6.5" y="6.5" width="8" height="8" rx="1" fill="var(--bg)" stroke="currentColor" strokeWidth="1.2" /></svg>
            ) : remoteDrag[0].entry.type === 'd' ? (
              <svg width="16" height="16" viewBox="0 0 16 16"><path d="M1.5 4.2A1.2 1.2 0 0 1 2.7 3h3.4l1.3 1.5h5.9A1.2 1.2 0 0 1 14.5 5.7v6.6a1.2 1.2 0 0 1-1.2 1.2H2.7a1.2 1.2 0 0 1-1.2-1.2z" fill="currentColor" opacity="0.9" /></svg>
            ) : (
              <svg width="16" height="16" viewBox="0 0 16 16"><path d="M3.5 1.8h6l3 3v9.4a.8.8 0 0 1-.8.8H3.5a.8.8 0 0 1-.8-.8V2.6a.8.8 0 0 1 .8-.8z" fill="none" stroke="currentColor" strokeWidth="1.2" /><path d="M9.5 1.8v3h3" fill="none" stroke="currentColor" strokeWidth="1.2" /></svg>
            )}
          </span>
          <span className="sftp-drag-ghost-body">
            <span className="sftp-drag-ghost-name">{remoteDrag.length > 1 ? `${remoteDrag.length} 项` : remoteDrag[0].entry.name}</span>
            <span className="sftp-drag-ghost-hint">
              {ghostMode === 'folder' ? `放入 ${ghostTarget}`
                : ghostMode === 'here' ? '移动到当前目录'
                : '拖到文件夹移动'}
            </span>
          </span>
        </div>
      )}
      {menu && (
        <div
          ref={menuRef}
          className="context-menu"
          style={{
            left: menuPos ? menuPos.left : menu.x,
            top: menuPos ? menuPos.top : menu.y,
            visibility: menuPos ? 'visible' : 'hidden',
          }}
          onClick={(e) => e.stopPropagation()}
        >
          {menuMulti && <div className="menu-hint">已选 {menuMulti.length} 项</div>}
          {busyStuck && (
            <button
              onClick={() => {
                ++actionSeqRef.current;
                setBusy(false);
                setBusyStuck(false);
                flash('已解除操作锁定');
                setMenu(null);
              }}
            >
              操作卡住，点此解除锁定
            </button>
          )}
          <button
            disabled={busy}
            onClick={() => {
              void triggerUpload();
              setMenu(null);
            }}
          >
            上传
          </button>
          <button
            disabled={busy}
            onClick={() => {
              void triggerFolderUpload();
              setMenu(null);
            }}
          >
            上传文件夹…
          </button>
          <button
            disabled={!menuDownloadItems.length || busy}
            onClick={() => {
              void downloadTargets(menuDownloadItems);
              setMenu(null);
            }}
          >
            {menuMulti ? `下载选中项 (${menuDownloadItems.length})` : '下载'}
          </button>
          <button
            disabled={!canEditText(activeSelected) || busy}
            title={activeSelected && canEditText(activeSelected) ? '在线编辑文本文件' : '仅支持常用文本文件（≤2MB）'}
            onClick={() => {
              if (activeSelected) setEditorTarget(activeSelected);
              setMenu(null);
            }}
          >
            编辑
          </button>
          <div className="sep" />
          <button
            disabled={busy}
            onClick={() => {
              const parent = menu.area === 'tree' && activeSelected?.entry.type === 'd' ? activeSelected.path : path;
              if (parent !== path) navigate(parent);
              setCreateDraft({ mode: 'mkdir', parent });
              setMenu(null);
            }}
          >
            新建文件夹
          </button>
          <button
            disabled={busy}
            onClick={() => {
              const parent = menu.area === 'tree' && activeSelected?.entry.type === 'd' ? activeSelected.path : path;
              if (parent !== path) navigate(parent);
              setCreateDraft({ mode: 'create', parent });
              setMenu(null);
            }}
          >
            新建文件
          </button>
          <div className="sep" />
          <button
            disabled={!activeSelected || busy || activeSelected.path === '/'}
            title={activeSelected?.path === '/' ? '根目录不可重命名' : '重命名 (F2)'}
            onClick={() => {
              if (activeSelected) startInlineRename(activeSelected, menu.area);
            }}
          >
            重命名
          </button>
          <button
            disabled={!menuDeleteItems.length || busy}
            onClick={() => {
              if (menuDeleteItems.length) setConfirmDelete(menuDeleteItems);
              setMenu(null);
            }}
          >
            {menuMulti ? `删除 ${menuDeleteItems.length} 项` : '删除'}
          </button>
          <div className="sep" />
          <button
            onClick={() => {
              refresh();
              setMenu(null);
            }}
          >
            刷新 (F5)
          </button>
          <button
            onClick={() => {
              const copyPath = activeSelected?.path ?? path;
              void writeClipboardText(copyPath);
              flash(`已复制 ${copyPath}`);
              setMenu(null);
            }}
          >
            复制当前路径
          </button>
          <button
            className="bm-menu-item"
            onClick={() => {
              // 无选中或选中文件时收藏当前路径；选中文件夹时收藏该目录路径
              const target = menuMulti
                ? path
                : activeSelected?.entry.type === 'd'
                  ? activeSelected.path
                  : path;
              addBookmark(target);
              setMenu(null);
            }}
          >
            添加到收藏
          </button>
          {menu?.area === 'files' && fileSelection.length > 0 && (
            <>
              <div className="sep" />
              <button
                onClick={() => {
                  setFileSelection([]);
                  setAnchorPath(null);
                  setMenu(null);
                }}
              >
                取消选择
              </button>
            </>
          )}
        </div>
      )}
      {confirmDelete.length > 0 && (
        <div className="modal-mask" onClick={() => setConfirmDelete([])}>
          <div className="modal" style={{ width: 420 }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <span>确认删除</span>
              <button className="modal-close" title="关闭" onClick={() => setConfirmDelete([])}>×</button>
            </div>
            <div className="modal-body">
              {confirmDelete.length === 1
                ? <>确定要删除{confirmDelete[0].entry.type === 'd' ? '文件夹' : '文件'}「{confirmDelete[0].entry.name}」{confirmDelete[0].entry.type === 'd' ? '及其全部内容' : ''}吗？此操作不可撤销。</>
                : <>确定要删除选中的 <strong>{confirmDelete.length}</strong> 项吗？此操作不可撤销。<div className="del-names">{confirmDelete.slice(0, 8).map((t) => t.entry.name).join('、')}{confirmDelete.length > 8 ? ` 等 ${confirmDelete.length} 项` : ''}</div></>}
            </div>
            <div className="modal-foot">
              <button className="btn" onClick={() => setConfirmDelete([])}>取消</button>
              <button className="btn btn-danger" onClick={() => void submitDelete()}>删除</button>
            </div>
          </div>
        </div>
      )}
      {editorTarget && (
        <FileEditor
          sessionId={sessionId}
          path={editorTarget.path}
          fileName={editorTarget.entry.name}
          onClose={() => setEditorTarget(null)}
          onSaved={() => {
            refresh();
            invalidateTree(parentOf(editorTarget.path));
            flash(`已保存 ${editorTarget.entry.name}`);
          }}
        />
      )}
      {visible && notice && (
        <div
          style={{
            position: 'fixed',
            bottom: 30,
            right: 16,
            zIndex: 300,
            background: noticeError ? 'var(--danger-surface)' : 'var(--teal-surface)',
            border: `1px solid ${noticeError ? 'var(--danger-border)' : 'var(--teal-border)'}`,
            color: noticeError ? 'var(--danger-text)' : 'var(--teal-text)',
            padding: '5px 12px',
            fontSize: 13,
          }}
        >
          {notice}
        </div>
      )}
    </div>
  );
}
