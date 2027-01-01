import { useEffect, useRef, useState } from 'react';
import type { Folder, Session } from '../types';
import { NAME_MAX, clampName, withSuffix } from '../limits';
import { childrenOf, descendantIds, moveFolder, parentOf, type FolderMove } from '../folderTree';
import { FolderIcon } from './FolderIcon';
import { getCredential, writeClipboardText } from '../api';

interface Props {
  sessions: Session[];
  folders: Folder[];
  onPick: (session: Session) => void;
  onNewTerminal: (folderId: string | null) => void;
  onCreateFolder: (name: string, parentId: string | null) => { folder: Folder } | { error: string };
  onDeleteFolder: (folder: Folder) => Promise<{ ok: boolean; text: string }>;
  onRenameFolder: (folder: Folder, name: string) => Promise<{ ok: boolean; text: string }>;
  onMoveSessions: (sessions: Session[], folderId: string | null) => Promise<{ ok: boolean; text: string } | null>;
  onReorderSessions: (ordered: Session[]) => Promise<{ ok: boolean; text: string } | null>;
  onReorderFolders: (ordered: Folder[]) => Promise<{ ok: boolean; text: string } | null>;
  onRenameSession: (session: Session, name: string) => Promise<{ ok: boolean; text: string }>;
  onDuplicateSessions: (sessions: Session[], folderId: string | null) => Promise<{ ok: boolean; text: string }>;
  onEditSession: (session: Session) => void;
  onDeleteSessions: (sessions: Session[]) => void;
  /** 来自主界面的提示（编辑保存、删除完成等），写入弹框内提示条 */
  externalNotice?: { ok: boolean; text: string; seq: number } | null;
  /** 导入 JSON 配置；返回 null 表示用户取消 */
  onImport: () => Promise<{ ok: boolean; text: string } | null>;
  /** 导出当前配置为 JSON；返回 null 表示用户取消 */
  onExport: () => Promise<{ ok: boolean; text: string } | null>;
  onClose: () => void;
}

/** 超过该像素即视为拖动，避免手抖把单击误判为拖动 */
const DRAG_THRESHOLD = 4;
/** 同一会话两次点击间隔不超过该毫秒数即视为双击连接 */
const DOUBLE_CLICK_MS = 400;

/** 弹框内提示条自动消失的毫秒数；最后 200ms 做淡出 */
const NOTICE_TIMEOUT = 3500;
const NOTICE_FADE = 200;

/** 目录折叠状态仅为本机 UI 偏好，与会话/分组业务数据分开存放，不参与 WebDAV 同步 */
const COLLAPSED_KEY = 'ironssh.pickerCollapsed';
/** 「连接后关闭窗口」同样为本机 UI 偏好，默认勾选，不参与 WebDAV 同步 */
const CLOSE_ON_CONNECT_KEY = 'ironssh.pickerCloseOnConnect';

function loadCloseOnConnect(): boolean {
  try {
    return localStorage.getItem(CLOSE_ON_CONNECT_KEY) !== '0';
  } catch {
    return true;
  }
}

function loadCollapsed(): Record<string, boolean> {
  try {
    const raw = localStorage.getItem(COLLAPSED_KEY);
    if (!raw) return {};
    const obj: unknown = JSON.parse(raw);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
    const out: Record<string, boolean> = {};
    for (const [id, v] of Object.entries(obj)) if (v === true) out[id] = true;
    return out;
  } catch {
    return {};
  }
}

/** 只落盘「已折叠」的目录 id；false / 未记录均表示展开 */
function persistCollapsed(map: Record<string, boolean>) {
  const saved: Record<string, boolean> = {};
  for (const [id, v] of Object.entries(map)) if (v) saved[id] = true;
  try {
    localStorage.setItem(COLLAPSED_KEY, JSON.stringify(saved));
  } catch {
    /* 存储不可用时仅保留内存态 */
  }
}

type DropTarget =
  | { kind: 'session'; sessionId: string; folderId: string | null; position: 'before' | 'after' }
  | { kind: 'end'; folderId: string | null };

type DragState =
  | { kind: 'session'; session: Session; x: number; y: number; drop: DropTarget | null }
  | { kind: 'folder'; folder: Folder; x: number; y: number; drop: FolderMove | null };

type Renaming =
  | { kind: 'session'; id: string; value: string }
  | { kind: 'folder'; id: string; value: string };

type MenuState =
  | { kind: 'sessions'; x: number; y: number; sessions: Session[]; target: Session }
  | { kind: 'folder'; x: number; y: number; folder: Folder };

/** 点击标签栏 + 后弹出的终端选择框：按文件夹展示终端，支持多选 / 批量移动复制删除 / 拖动归类 / 搜索 / 导入导出 / 右键菜单。 */
export function SessionPicker({
  sessions,
  folders,
  onPick,
  onNewTerminal,
  onCreateFolder,
  onDeleteFolder,
  onRenameFolder,
  onMoveSessions,
  onReorderSessions,
  onReorderFolders,
  onRenameSession,
  onDuplicateSessions,
  onEditSession,
  onDeleteSessions,
  externalNotice,
  onImport,
  onExport,
  onClose,
}: Props) {
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>(loadCollapsed);
  const [closeOnConnect, setCloseOnConnect] = useState<boolean>(loadCloseOnConnect);
  const toggleCloseOnConnect = (next: boolean) => {
    setCloseOnConnect(next);
    try {
      localStorage.setItem(CLOSE_ON_CONNECT_KEY, next ? '1' : '0');
    } catch {
      /* 存储不可用时仅保留内存态 */
    }
  };
  /** 连接目标终端：始终关闭右键菜单，仅勾选时关闭「选择终端」弹窗 */
  const handlePick = (s: Session) => {
    setMenu(null);
    onPick(s);
    if (closeOnConnect) onClose();
  };
  /** 统一更新折叠态并落盘，避免 openDraft / commitDraft / 折叠按钮漏持久化 */
  const updateCollapsed = (updater: (prev: Record<string, boolean>) => Record<string, boolean>) => {
    setCollapsed((prev) => {
      const next = updater(prev);
      persistCollapsed(next);
      return next;
    });
  };
  const [selectedFolder, setSelectedFolder] = useState<string | null>(null);
  /** 正在编辑的新文件夹草稿名称；null 表示没有草稿行 */
  const [draft, setDraft] = useState<string | null>(null);
  /** 新建目录所属的父目录；null 表示根目录 */
  const [draftParent, setDraftParent] = useState<string | null>(null);
  const draftDoneRef = useRef(false);
  const draftInputRef = useRef<HTMLInputElement>(null);
  /** 右键「重命名」时的行内编辑态 */
  const [renaming, setRenaming] = useState<Renaming | null>(null);
  const renameDoneRef = useRef(false);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const [folderError, setFolderError] = useState('');
  const [query, setQuery] = useState('');
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);
  /** 提示条进入淡出阶段（不占布局的浮层，淡出后再卸载） */
  const [noticeLeaving, setNoticeLeaving] = useState(false);
  /** 已选中的 SSH 配置（数组末项为当前主选中项；支持 Cmd/Ctrl 点选与 Shift 连选） */
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const selectedSession = selectedIds[selectedIds.length - 1] ?? null;
  /** Shift 连选锚点 */
  const anchorRef = useRef<string | null>(null);
  const lastClickRef = useRef<{ id: string; at: number } | null>(null);
  /** 上次完成文件夹拖动的时间，用于抑制拖动收尾时误触发展开/收起 */
  const lastFolderDragAtRef = useRef(0);
  /** 当前可见行的顺序，供 Shift 连选使用（按渲染顺序，忽略折叠目录内行） */
  const visibleOrderRef = useRef<string[]>([]);
  /** 弹框内剪贴板：复制=粘贴出新配置，剪切=粘贴时移动到目标目录 */
  const [clip, setClip] = useState<{ mode: 'copy' | 'cut'; sessions: Session[] } | null>(null);
  const [menu, setMenu] = useState<MenuState | null>(null);

  const [drag, setDrag] = useState<DragState | null>(null);
  const dragRef = useRef(drag);
  dragRef.current = drag;

  const pressRef = useRef<
    | {
      kind: 'session';
      session: Session;
      startX: number;
      startY: number;
      /** Cmd/Ctrl 点选切换多选，Shift 点选连选 */
      mod: boolean;
      shift: boolean;
    }
    | { kind: 'folder'; folder: Folder; startX: number; startY: number }
    | null
  >(null);
  const selectedIdsRef = useRef(selectedIds);
  selectedIdsRef.current = selectedIds;
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const foldersRef = useRef(folders);
  foldersRef.current = folders;

  // 草稿行出现后自动聚焦并全选默认名称，直接输入即可替换
  const drafting = draft !== null;
  useEffect(() => {
    if (!drafting) return;
    const id = requestAnimationFrame(() => {
      draftInputRef.current?.focus();
      draftInputRef.current?.select();
    });
    return () => cancelAnimationFrame(id);
  }, [drafting]);

  // 重命名行出现后自动聚焦并全选原名称，直接输入即可覆盖
  const renamingKey = renaming ? `${renaming.kind}:${renaming.id}` : '';
  useEffect(() => {
    if (!renaming) return;
    const id = requestAnimationFrame(() => {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    });
    return () => cancelAnimationFrame(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [renamingKey]);

  // 来自主界面的提示（如编辑保存成功、删除完成）写入弹框内提示条
  useEffect(() => {
    if (externalNotice) setNotice({ ok: externalNotice.ok, text: externalNotice.text });
  }, [externalNotice]);

  // 提示条自动消失：以浮层形式盖在列表底部，不挤占布局；每条新提示重新计时，先淡出再卸载
  useEffect(() => {
    setNoticeLeaving(false);
    if (!notice) return;
    const fade = window.setTimeout(() => setNoticeLeaving(true), NOTICE_TIMEOUT - NOTICE_FADE);
    const done = window.setTimeout(() => setNotice(null), NOTICE_TIMEOUT);
    return () => {
      window.clearTimeout(fade);
      window.clearTimeout(done);
    };
  }, [notice]);

  // 文件夹被删除后，选中态回退到根目录
  useEffect(() => {
    if (selectedFolder && !folders.some((f) => f.id === selectedFolder)) {
      setSelectedFolder(null);
    }
  }, [folders, selectedFolder]);

  // 清理已删除目录遗留的折叠记录，避免本地存储随使用不断膨胀
  useEffect(() => {
    if (folders.length === 0) return;
    const valid = new Set(folders.map((f) => f.id));
    setCollapsed((prev) => {
      const kept: Record<string, boolean> = {};
      for (const [id, v] of Object.entries(prev)) if (v && valid.has(id)) kept[id] = true;
      if (Object.keys(kept).length === Object.keys(prev).length) return prev;
      persistCollapsed(kept);
      return kept;
    });
  }, [folders]);

  // 选中的会话被删除后，同步清理选中态与 Shift 锚点
  useEffect(() => {
    setSelectedIds((ids) => {
      const next = ids.filter((id) => sessions.some((s) => s.id === id));
      return next.length === ids.length ? ids : next;
    });
    if (anchorRef.current && !sessions.some((s) => s.id === anchorRef.current)) {
      anchorRef.current = null;
    }
  }, [sessions]);

  // 右键菜单指向的目录/会话被删除后，自动关闭过期菜单（避免残留可点的幽灵菜单项）
  useEffect(() => {
    if (!menu) return;
    if (menu.kind === 'folder' && !folders.some((f) => f.id === menu.folder.id)) {
      setMenu(null);
    } else if (
      menu.kind === 'sessions' &&
      !menu.sessions.some((s) => sessions.some((cur) => cur.id === s.id))
    ) {
      setMenu(null);
    }
  }, [folders, sessions, menu]);

  // 右键菜单：点击别处 / Esc / 窗口尺寸变化时关闭
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenu(null);
    };
    window.addEventListener('click', close);
    window.addEventListener('keydown', onKey);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', close);
    };
  }, [menu]);

  /** 解析会话拖放落点：优先命中会话行（可精确插到某行前/后），否则落在文件夹标题或空白根目录 */
  const resolveSessionDrop = (x: number, y: number, movingIds: Set<string>): DropTarget | null => {
    const el = document.elementFromPoint(x, y) as HTMLElement | null;
    const row = el?.closest('[data-picker-session]') as HTMLElement | null;
    if (row) {
      const sid = row.dataset.pickerSession;
      const target = sessionsRef.current.find((s) => s.id === sid);
      if (!target || movingIds.has(target.id)) return null;
      const fid = target.folderId && foldersRef.current.some((f) => f.id === target.folderId)
        ? target.folderId
        : null;
      const rect = row.getBoundingClientRect();
      return {
        kind: 'session',
        sessionId: target.id,
        folderId: fid,
        position: y < rect.top + rect.height / 2 ? 'before' : 'after',
      };
    }
    const container = el?.closest('[data-folder-drop]') as HTMLElement | null;
    if (!container) return null;
    return { kind: 'end', folderId: container.dataset.folderDrop ? container.dataset.folderDrop : null };
  };

  /** 解析文件夹拖动落点：标题行上下缘=同级排序，中部=成为其子目录，目录内容区/根空白=加入该目录 */
  const resolveFolderDrop = (x: number, y: number, movingId: string): FolderMove | null => {
    const el = document.elementFromPoint(x, y) as HTMLElement | null;
    const forbidden = descendantIds(foldersRef.current, movingId);
    const row = el?.closest('[data-picker-folder-row]') as HTMLElement | null;
    if (row) {
      const fid = row.dataset.pickerFolderRow;
      if (!fid || forbidden.has(fid)) return null;
      const rect = row.getBoundingClientRect();
      const ratio = (y - rect.top) / Math.max(rect.height, 1);
      if (ratio < 0.28) return { kind: 'before', folderId: fid };
      if (ratio > 0.72) return { kind: 'after', folderId: fid };
      return { kind: 'inside', folderId: fid };
    }
    const container = el?.closest('[data-folder-drop]') as HTMLElement | null;
    if (!container) return null;
    const fid = container.dataset.folderDrop ? container.dataset.folderDrop : null;
    if (fid && forbidden.has(fid)) return null;
    return { kind: 'inside', folderId: fid };
  };

  /** 重建扁平会话数组：同目录相对顺序即渲染顺序，嵌套目录天然适用 */
  const buildReorderedSessions = (movingIds: Set<string>, drop: DropTarget): Session[] => {
    const all = sessionsRef.current;
    const validFolders = new Set(foldersRef.current.map((f) => f.id));
    const rest = all.filter((s) => !movingIds.has(s.id));
    const folderId = drop.folderId && validFolders.has(drop.folderId) ? drop.folderId : undefined;
    const moving = all
      .filter((s) => movingIds.has(s.id))
      .map((s) => ({ ...s, folderId }));
    if (drop.kind === 'session') {
      const idx = rest.findIndex((s) => s.id === drop.sessionId);
      if (idx >= 0) {
        rest.splice(drop.position === 'before' ? idx : idx + 1, 0, ...moving);
        return rest;
      }
    }
    // 落在目录末尾：插到该目录最后一个已有会话之后
    let last = -1;
    for (let i = 0; i < rest.length; i += 1) {
      const fid = rest[i].folderId && validFolders.has(rest[i].folderId!) ? rest[i].folderId : null;
      if (fid === (folderId ?? null)) last = i;
    }
    rest.splice(last + 1, 0, ...moving);
    return rest;
  };

  // 拖动排序 / 归类：按下后直接拖动（不用长按），超过阈值即进入拖动态，抬起时落盘；未拖动则视为点击
  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      const p = pressRef.current;
      if (!p) return;
      const d = dragRef.current;
      if (!d) {
        if (Math.hypot(e.clientX - p.startX, e.clientY - p.startY) <= DRAG_THRESHOLD) return;
        e.preventDefault();
        document.body.style.cursor = 'grabbing';
        if (p.kind === 'session') {
          const ids = selectedIdsRef.current.includes(p.session.id)
            ? selectedIdsRef.current
            : [p.session.id];
          setDrag({
            kind: 'session', session: p.session, x: e.clientX, y: e.clientY,
            drop: resolveSessionDrop(e.clientX, e.clientY, new Set(ids)),
          });
        } else {
          setDrag({
            kind: 'folder', folder: p.folder, x: e.clientX, y: e.clientY,
            drop: resolveFolderDrop(e.clientX, e.clientY, p.folder.id),
          });
        }
        return;
      }
      e.preventDefault();
      if (d.kind === 'session') {
        const ids = selectedIdsRef.current.includes(d.session.id)
          ? selectedIdsRef.current
          : [d.session.id];
        setDrag({
          ...d, x: e.clientX, y: e.clientY,
          drop: resolveSessionDrop(e.clientX, e.clientY, new Set(ids)),
        });
      } else {
        setDrag({
          ...d, x: e.clientX, y: e.clientY,
          drop: resolveFolderDrop(e.clientX, e.clientY, d.folder.id),
        });
      }
    };
    const finish = () => {
      const p = pressRef.current;
      const d = dragRef.current;
      document.body.style.cursor = '';
      pressRef.current = null;
      dragRef.current = null;
      setDrag(null);
      if (d) {
        lastClickRef.current = null;
        if (d.kind === 'folder') lastFolderDragAtRef.current = Date.now();
        if (d.kind === 'session') {
          if (d.drop) {
            const ids = selectedIdsRef.current.includes(d.session.id)
              ? selectedIdsRef.current
              : [d.session.id];
            onReorderSessions(buildReorderedSessions(new Set(ids), d.drop)).then((res) => {
              if (res && !res.ok) setNotice(res);
            });
          }
        } else if (d.drop) {
          const next = moveFolder(foldersRef.current, d.folder.id, d.drop);
          if (next !== foldersRef.current) {
            onReorderFolders(next).then((res) => {
              if (res && !res.ok) setNotice(res);
            });
          }
        }
      } else if (p?.kind === 'session') {
        const s = p.session;
        if (p.mod) {
          // Cmd/Ctrl 点选：切换该行的选中态，不触发双击连接
          setSelectedIds((ids) =>
            ids.includes(s.id) ? ids.filter((id) => id !== s.id) : [...ids, s.id],
          );
          anchorRef.current = s.id;
          lastClickRef.current = null;
        } else if (p.shift) {
          // Shift 点选：按可见行顺序选中锚点与当前行之间的全部终端
          const order = visibleOrderRef.current;
          const anchor = anchorRef.current
            ?? selectedIdsRef.current[selectedIdsRef.current.length - 1]
            ?? s.id;
          const a = order.indexOf(anchor);
          const b = order.indexOf(s.id);
          if (a >= 0 && b >= 0) {
            const [lo, hi] = a <= b ? [a, b] : [b, a];
            setSelectedIds(order.slice(lo, hi + 1));
          } else {
            setSelectedIds([s.id]);
          }
          if (!anchorRef.current) anchorRef.current = s.id;
          lastClickRef.current = null;
        } else {
          // 普通单击仅选中，双击才连接
          setSelectedIds([s.id]);
          anchorRef.current = s.id;
          const last = lastClickRef.current;
          const now = Date.now();
          if (last && last.id === s.id && now - last.at <= DOUBLE_CLICK_MS) {
            lastClickRef.current = null;
            handlePick(s);
          } else {
            lastClickRef.current = { id: s.id, at: now };
          }
        }
      }
    };
    const onCancel = () => {
      document.body.style.cursor = '';
      pressRef.current = null;
      dragRef.current = null;
      setDrag(null);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', onCancel);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', onCancel);
    };
  }, [onPick, onReorderSessions, onReorderFolders]);

  const beginPress = (e: React.PointerEvent, s: Session) => {
    if (e.button !== 0) return;
    e.preventDefault();
    // 正在编辑名称/新建文件夹时，先让输入框失焦提交，再开始可能的拖动
    if (draft !== null) draftInputRef.current?.blur();
    if (renaming !== null) renameInputRef.current?.blur();
    // 让搜索框等输入框失焦，使随后的 Ctrl+C / Ctrl+V 作用于选中的会话而非输入框文本
    const active = document.activeElement as HTMLElement | null;
    if (active && active !== document.body && active.blur) active.blur();
    pressRef.current = {
      kind: 'session',
      session: s,
      startX: e.clientX,
      startY: e.clientY,
      mod: e.metaKey || e.ctrlKey,
      shift: e.shiftKey,
    };
  };

  const beginFolderPress = (e: React.PointerEvent, folder: Folder) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest('button, input')) return;
    if (draft !== null) draftInputRef.current?.blur();
    if (renaming !== null) renameInputRef.current?.blur();
    pressRef.current = { kind: 'folder', folder, startX: e.clientX, startY: e.clientY };
  };

  const openDraft = (parentId?: string | null) => {
    if (draft !== null) {
      draftInputRef.current?.focus();
      draftInputRef.current?.select();
      return;
    }
    setMenu(null);
    setNotice(null);
    setFolderError('');
    // 焦点从原选中目录/会话转移到新建文件夹草稿行
    setSelectedFolder(null);
    setSelectedIds([]);
    anchorRef.current = null;
    draftDoneRef.current = false;
    // 传入的 parentId 就是新建文件夹的归属目录（未传时用当前选中目录）；不再向上取父级
    const requested = parentId === undefined ? selectedFolder : parentId;
    const parent = requested && folders.some((f) => f.id === requested) ? requested : null;
    setDraftParent(parent);
    // 展开目标父目录及其祖先，确保草稿行可见
    if (parent) {
      updateCollapsed((c) => {
        const next = { ...c };
        let cur: string | null = parent;
        const seen = new Set<string>();
        while (cur && !seen.has(cur)) {
          seen.add(cur);
          next[cur] = false;
          cur = parentOf(folders, cur);
        }
        return next;
      });
    }
    setDraft('File');
  };

  /** 编辑完成 / 点击别处 / 回车：在当前选中（或指定）目录内创建文件夹，重名自动加序号 */
  const commitDraft = (value: string) => {
    if (draftDoneRef.current) return;
    draftDoneRef.current = true;
    const parentId = draftParent && folders.some((f) => f.id === draftParent) ? draftParent : null;
    const siblings = folders.filter((f) => parentOf(folders, f.id) === parentId);
    let name = clampName(value) || 'File';
    if (siblings.some((f) => f.name === name)) {
      let i = 2;
      while (siblings.some((f) => f.name === withSuffix(name, ` ${i}`))) i += 1;
      name = withSuffix(name, ` ${i}`);
    }
    const res = onCreateFolder(name, parentId);
    setDraft(null);
    if ('error' in res) {
      setFolderError(res.error);
      setSelectedFolder(parentId);
      return;
    }
    setFolderError('');
    setSelectedFolder(res.folder.id);
    updateCollapsed((c) => ({
      ...c,
      [res.folder.id]: false,
      ...(parentId ? { [parentId]: false } : {}),
    }));
  };

  /** 右键「重命名」：行内编辑，回车/失焦提交，Esc 取消 */
  const startRename = (target: Renaming) => {
    setMenu(null);
    setNotice(null);
    renameDoneRef.current = false;
    setRenaming(target);
  };

  const commitRename = async (value: string) => {
    const r = renaming;
    if (!r || renameDoneRef.current) return;
    renameDoneRef.current = true;
    setRenaming(null);
    let res: { ok: boolean; text: string } | null = null;
    if (r.kind === 'session') {
      const s = sessions.find((x) => x.id === r.id);
      if (s) res = await onRenameSession(s, value);
    } else {
      const f = folders.find((x) => x.id === r.id);
      if (f) res = await onRenameFolder(f, value);
    }
    if (res && res.text) setNotice(res);
  };

  const handleImport = async () => {
    setNotice(null);
    if (draft !== null) draftInputRef.current?.blur();
    const res = await onImport();
    if (res) setNotice(res);
  };

  const handleExport = async () => {
    setNotice(null);
    if (draft !== null) draftInputRef.current?.blur();
    const res = await onExport();
    if (res) setNotice(res);
  };

  const folderIds = new Set(folders.map((f) => f.id));
  const hasFolders = folders.length > 0;
  const q = query.trim().toLowerCase();
  const matchSession = (s: Session) =>
    !q ||
    (s.name ?? '').trim().toLowerCase().includes(q) ||
    s.ip.toLowerCase().includes(q);
  const folderOf = (s: Session): string | null => (s.folderId && folderIds.has(s.folderId) ? s.folderId : null);
  const selectedSet = new Set(selectedIds);
  const selectedList = sessions.filter((s) => selectedSet.has(s.id));
  const clipValid = clip != null
    && (clip.mode === 'copy' || clip.sessions.every((c) => sessions.some((s) => s.id === c.id)));

  /** 直接属于某目录的会话（保持 sessions 数组顺序） */
  const directSessions = (folderId: string | null) =>
    sessions.filter((s) => folderOf(s) === folderId);

  /** 目录及其所有后代目录中的会话总数（用于删除提示） */
  const subtreeSessionCount = (folderId: string): number => {
    const ids = descendantIds(folders, folderId);
    return sessions.filter((s) => s.folderId && ids.has(s.folderId)).length;
  };

  /** 搜索时该目录分支是否需要显示：自身名命中，或自身/后代有命中会话 */
  const branchVisible = (f: Folder): boolean => {
    if (!q) return true;
    if (f.name.toLowerCase().includes(q)) return true;
    if (directSessions(f.id).some(matchSession)) return true;
    return childrenOf(folders, f.id).some(branchVisible);
  };

  const rootSessions = directSessions(null).filter(matchSession);
  const rootFolders = childrenOf(folders, null).filter(branchVisible);
  const noSearchHit = Boolean(q) && rootSessions.length === 0 && rootFolders.length === 0;

  // Shift 连选使用当前实际渲染出的行顺序（折叠目录的子项不参与）
  const collectVisibleOrder = (parentId: string | null): string[] => {
    const out: string[] = [];
    for (const f of childrenOf(folders, parentId)) {
      if (!q || branchVisible(f)) {
        if (q || !collapsed[f.id]) out.push(...collectVisibleOrder(f.id));
      }
    }
    out.push(...directSessions(parentId).filter(matchSession).map((s) => s.id));
    return out;
  };
  visibleOrderRef.current = collectVisibleOrder(null);

  /** 右键菜单 / 快捷键动作：复制 / 剪切 / 粘贴 / 删除 / 复制地址（均支持多选） */
  const doCopy = async (list: Session[]) => {
    if (list.length === 0) return;
    setMenu(null);
    setClip({ mode: 'copy', sessions: list });
    let withPassword = false;
    // 单条时同时写入系统剪贴板：有已保存密码时生成可直接执行的 sshpass 命令
    if (list.length === 1) {
      const s = list[0];
      let text = `ssh ${s.user}@${s.ip} -p ${s.port}`;
      if (s.passwordSaved) {
        try {
          const password = await getCredential(s.id, 'password');
          if (password) {
            const escaped = password.replace(/[\r\n]+/g, ' ').replace(/'/g, "'\\''");
            text = `sshpass -p '${escaped}' ${text}`;
            withPassword = true;
          }
        } catch {
          // 凭据读取失败时退化为纯 ssh 命令
        }
      }
      await writeClipboardText(text);
    }
    const label = list.length === 1 ? `「${list[0].name?.trim() || list[0].ip}」` : `${list.length} 个终端`;
    setNotice({ ok: true, text: `已复制${label}${withPassword ? '（含密码）' : ''}，按 Ctrl+V 或右键粘贴` });
  };
  const doCut = (list: Session[]) => {
    if (list.length === 0) return;
    setMenu(null);
    setClip({ mode: 'cut', sessions: list });
    const label = list.length === 1 ? `「${list[0].name?.trim() || list[0].ip}」` : `${list.length} 个终端`;
    setNotice({ ok: true, text: `已剪切${label}，按 Ctrl+V 或右键粘贴` });
  };
  const pasteInto = (folderId: string | null) => {
    setMenu(null);
    if (!clip) return;
    if (clip.mode === 'copy') {
      setNotice(null);
      onDuplicateSessions(clip.sessions, folderId).then(setNotice);
      return;
    }
    const srcs = clip.sessions
      .map((c) => sessions.find((s) => s.id === c.id))
      .filter((s): s is Session => Boolean(s));
    if (srcs.length === 0) {
      setClip(null);
      setNotice({ ok: false, text: '要粘贴的配置已不存在' });
      return;
    }
    if (srcs.every((src) => folderOf(src) === folderId)) {
      setClip(null);
      return;
    }
    setNotice(null);
    onMoveSessions(srcs, folderId).then((res) => {
      if (res && !res.ok) setNotice(res);
    });
    setClip(null);
  };
  const doPaste = (target: Session) => pasteInto(folderOf(target));
  const requestDelete = (list: Session[]) => {
    if (list.length === 0) return;
    setMenu(null);
    setNotice(null);
    onDeleteSessions(list);
  };
  const doCopyAddress = (s: Session) => {
    setMenu(null);
    navigator.clipboard?.writeText(s.ip).catch(() => {});
    setNotice({ ok: true, text: `已复制地址 ${s.ip}` });
  };

  // 弹窗内快捷键：
  // - Ctrl/Cmd+F 聚焦搜索框；Ctrl/Cmd+A 全选可见终端；Enter 连接选中配置；Esc 关闭弹窗
  // - Ctrl/Cmd+C 复制、Ctrl/Cmd+X 剪切、Ctrl/Cmd+V 粘贴（均作用于多选集合）
  // - Delete/Backspace 删除选中终端
  // 焦点在输入框（搜索、重命名、新建文件夹）时保留浏览器原生复制粘贴行为。
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      const el = e.target as HTMLElement | null;
      const inInput = Boolean(
        el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)),
      );
      const key = e.key.toLowerCase();

      if (mod && !e.altKey && key === 'f') {
        e.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
        return;
      }
      // 重命名 / 新建文件夹草稿输入框自己的 onKeyDown 已处理 Esc 取消，这里不重复关闭弹窗
      const inInlineEdit =
        el?.classList.contains('picker-rename-input') ||
        el?.classList.contains('picker-folder-input');
      if (e.key === 'Escape' && !menu && !inInlineEdit) {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key === 'Enter' && !inInput && selectedSession) {
        const target = sessions.find((s) => s.id === selectedSession);
        if (target) {
          e.preventDefault();
          handlePick(target);
        }
        return;
      }
      if (!inInput && (e.key === 'Delete' || e.key === 'Backspace')) {
        const ids = new Set(selectedIdsRef.current);
        const targets = sessions.filter((s) => ids.has(s.id));
        if (targets.length > 0) {
          e.preventDefault();
          requestDelete(targets);
        }
        return;
      }
      if (!mod || e.altKey || inInput) return;
      if (key === 'a') {
        e.preventDefault();
        const order = visibleOrderRef.current;
        setSelectedIds(order);
        anchorRef.current = order[order.length - 1] ?? null;
        return;
      }
      if (key !== 'c' && key !== 'x' && key !== 'v') return;
      e.preventDefault();
      if (menu) setMenu(null);
      if (key === 'v') {
        const sel = sessions.find((s) => s.id === selectedSession);
        pasteInto(sel ? folderOf(sel) : selectedFolder);
        return;
      }
      const ids = new Set(selectedIdsRef.current);
      const targets = sessions.filter((s) => ids.has(s.id));
      if (targets.length === 0) {
        setNotice({ ok: false, text: '请先单击选中一条 SSH 配置' });
        return;
      }
      if (key === 'c') doCopy(targets);
      else doCut(targets);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [sessions, selectedSession, selectedFolder, clip, menu, doCopy, doCut, pasteInto, requestDelete, onPick, onClose]);

  const renameInputProps = (onCommit: (v: string) => void) => ({
    ref: renameInputRef,
    className: 'form-input picker-rename-input',
    defaultValue: renaming?.value ?? '',
    maxLength: NAME_MAX,
    spellCheck: false,
    onChange: () => setFolderError(''),
    onBlur: (e: React.FocusEvent<HTMLInputElement>) => onCommit(e.currentTarget.value),
    onKeyDown: (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        e.currentTarget.blur();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        renameDoneRef.current = true;
        setRenaming(null);
      }
    },
    onClick: (e: React.MouseEvent) => e.stopPropagation(),
    onPointerDown: (e: React.PointerEvent) => e.stopPropagation(),
    onContextMenu: (e: React.MouseEvent) => e.stopPropagation(),
  });

  const renderSession = (s: Session, depth: number) => {
    const label = s.name?.trim() || s.ip;
    const draggingIds = drag?.kind === 'session'
      ? (selectedSet.has(drag.session.id) ? selectedSet : new Set([drag.session.id]))
      : new Set<string>();
    const dragging = Boolean(drag?.kind === 'session' && draggingIds.has(s.id));
    const dropLine = drag?.kind === 'session' && drag.drop?.kind === 'session' && drag.drop.sessionId === s.id
      ? drag.drop.position
      : null;
    const isRenaming = renaming?.kind === 'session' && renaming.id === s.id;
    const isCut = clip?.mode === 'cut' && clip.sessions.some((c) => c.id === s.id);
    const isSelected = selectedSet.has(s.id);
    return (
      <div
        key={s.id}
        role="button"
        tabIndex={-1}
        data-picker-session={s.id}
        style={{ '--indent': `${depth * 18}px` } as React.CSSProperties}
        className={`picker-item picker-session ${depth > 0 ? 'in-folder' : ''} ${
          dragging ? 'dragging' : ''
        } ${isCut ? 'cut' : ''} ${isSelected ? 'selected' : ''} ${
          dropLine ? `drop-${dropLine}` : ''
        }`}
        title={`${s.user}@${s.ip}:${s.port}（双击或 Enter 连接，单击选中，Cmd/Ctrl+点选、Shift+点选多选，拖动排序/归类，Ctrl+C/X/V 复制剪切粘贴，Delete 删除，右键更多操作）`}
        onPointerDown={(e) => beginPress(e, s)}
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
          if (draft !== null) draftInputRef.current?.blur();
          const inSelection = selectedIds.includes(s.id) && selectedIds.length > 1;
          if (!selectedIds.includes(s.id)) {
            setSelectedIds([s.id]);
            anchorRef.current = s.id;
          }
          setMenu({
            kind: 'sessions',
            x: e.clientX,
            y: e.clientY,
            sessions: inSelection ? selectedList : [s],
            target: s,
          });
        }}
      >
        <span className="picker-cell-name">
          <svg className="picker-session-icon" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
            <rect x="1.6" y="2.4" width="12.8" height="8.6" rx="1.2" style={{ fill: 'var(--surface-raised)', stroke: 'var(--muted)' }} strokeWidth="0.9" />
            <path d="M5.4 13.6h5.2M8 11v2.6" style={{ stroke: 'var(--muted)' }} strokeWidth="1.1" strokeLinecap="round" />
            <path d="M4.3 5.6L6.1 7 4.3 8.4M7.4 8.5h2.4" style={{ stroke: 'var(--teal-strong)' }} strokeWidth="1" strokeLinecap="round" strokeLinejoin="round" fill="none" />
          </svg>
          {isRenaming ? (
            <input key={`rename-${s.id}`} {...renameInputProps((v) => void commitRename(v))} placeholder="连接名称" />
          ) : (
            <span className="picker-name" title={label}>{label}</span>
          )}
        </span>
        <span className="picker-ip">{s.ip}</span>
        <span className="picker-port">{s.port}</span>
        <span className="picker-user">{s.user || '-'}</span>
      </div>
    );
  };

  /** 目录树递归渲染：支持任意层级、折叠、在选中目录内新建子目录、拖动嵌套与同级排序 */
  const renderFolderNode = (f: Folder, depth: number): React.ReactNode => {
    const isCollapsed = !q && Boolean(collapsed[f.id]);
    const total = subtreeSessionCount(f.id);
    const isRenamingFolder = renaming?.kind === 'folder' && renaming.id === f.id;
    const sessionDropOnHeader =
      drag?.kind === 'session' && drag.drop?.kind === 'end' && drag.drop.folderId === f.id;
    const folderDrop = drag?.kind === 'folder' ? drag.drop : null;
    const dropInside = folderDrop?.kind === 'inside' && folderDrop.folderId === f.id;
    const folderDropLine =
      folderDrop && folderDrop.kind !== 'inside' && folderDrop.folderId === f.id
        ? folderDrop.kind
        : null;
    const subFolders = childrenOf(folders, f.id).filter((child) => !q || branchVisible(child));
    const children = directSessions(f.id).filter(matchSession);
    const hasChildren = isCollapsed
      ? false
      : children.length > 0 || subFolders.length > 0 || (draft !== null && draftParent === f.id);
    return (
      <div key={f.id} className="picker-folder-node">
        <div
          className={`picker-folder ${selectedFolder === f.id ? 'selected' : ''} ${
            sessionDropOnHeader ? 'drop-over' : ''
          } ${dropInside ? 'drop-inside' : ''} ${folderDropLine ? `drop-${folderDropLine}` : ''} ${
            drag?.kind === 'folder' && drag.folder.id === f.id ? 'dragging' : ''
          }`}
          style={{ paddingLeft: `${12 + depth * 18}px` }}
          data-folder-drop={f.id}
          data-picker-folder-row={f.id}
          onPointerDown={(e) => beginFolderPress(e, f)}
          onClick={() => {
            setSelectedFolder(f.id);
            setSelectedIds([]);
            anchorRef.current = null;
            // 单击目录行即展开 / 收起（搜索态强制全展开，拖动收尾不误触发）
            if (!q && Date.now() - lastFolderDragAtRef.current > 150) {
              updateCollapsed((c) => ({ ...c, [f.id]: !c[f.id] }));
            }
          }}
          onContextMenu={(e) => {
            e.preventDefault();
            e.stopPropagation();
            if (draft !== null) draftInputRef.current?.blur();
            setMenu({ kind: 'folder', x: e.clientX, y: e.clientY, folder: f });
          }}
          title="点击目录行展开 / 收起并选中；拖到目录中部成为子目录、上下缘同级排序；右键新建子目录 / 重命名 / 删除"
        >
          <button
            className="picker-folder-arrow"
            title={isCollapsed ? '展开' : '收起'}
            onClick={(e) => {
              e.stopPropagation();
              updateCollapsed((c) => ({ ...c, [f.id]: !c[f.id] }));
            }}
          >
            <svg width="12" height="12" viewBox="0 0 10 10" aria-hidden="true">
              <path
                d={isCollapsed ? 'M3.5 1.5 L7.5 5 L3.5 8.5' : 'M1.5 3.5 L5 7.5 L8.5 3.5'}
                fill="none"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
          <FolderIcon className="picker-folder-icon" />
          {isRenamingFolder ? (
            <input key={`rename-${f.id}`} {...renameInputProps((v) => void commitRename(v))} placeholder="文件夹名称" />
          ) : (
            <span className="picker-folder-name">{f.name}</span>
          )}
          <button
            className="picker-folder-add"
            title="在此目录内新建子目录"
            onClick={(e) => {
              e.stopPropagation();
              openDraft(f.id);
            }}
          >
            <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
              <path d="M8 3.2v9.6M3.2 8h9.6" />
            </svg>
          </button>
          <button
            className="picker-folder-del"
            title={total > 0 ? `目录及其子目录内共有 ${total} 个 SSH 配置，无法删除` : '删除文件夹'}
            onClick={(e) => {
              e.stopPropagation();
              setNotice(null);
              onDeleteFolder(f).then(setNotice);
            }}
          >
            <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
            </svg>
          </button>
        </div>
        {hasChildren && (
          <div className="picker-folder-children" data-folder-drop={f.id}>
            {subFolders.map((child) => renderFolderNode(child, depth + 1))}
            {draft !== null && draftParent === f.id && renderDraftRow(depth + 1)}
            {children.map((s) => renderSession(s, depth + 1))}
          </div>
        )}
      </div>
    );
  };

  /** 新建文件夹草稿行：跟随目标父目录缩进 */
  const renderDraftRow = (depth: number) => (
    <div
      className="picker-folder editing selected"
      style={{ paddingLeft: `${12 + depth * 18}px` }}
      data-folder-drop=""
    >
      <span className="picker-folder-arrow" aria-hidden="true">
        <svg width="12" height="12" viewBox="0 0 10 10">
          <path
            d="M1.5 3.5 L5 7.5 L8.5 3.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </span>
      <FolderIcon className="picker-folder-icon" />
      <input
        ref={draftInputRef}
        className="form-input picker-folder-input"
        defaultValue={draft ?? ''}
        maxLength={NAME_MAX}
        placeholder="文件夹名称"
        spellCheck={false}
        onChange={() => setFolderError('')}
        onBlur={(e) => commitDraft(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            e.currentTarget.blur();
          } else if (e.key === 'Escape') {
            e.preventDefault();
            draftDoneRef.current = true;
            setDraft(null);
            setSelectedFolder(draftParent);
          }
        }}
        onClick={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
      />
    </div>
  );

  const draftDepth = (() => {
    let d = 0;
    let cur: string | null = draftParent;
    const seen = new Set<string>();
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      d += 1;
      cur = parentOf(folders, cur);
    }
    return d;
  })();

  return (
    <div className="modal-mask">
      <div className="modal picker">
        <div className="modal-head picker-head">
          <span className="picker-title">选择终端</span>
          <button className="modal-close" title="关闭" onClick={onClose}>
            <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" /></svg>
          </button>
        </div>

        <div className="picker-toolbar">
          <button
            className="picker-tool-btn"
            title="新建终端"
            onClick={() => onNewTerminal(selectedFolder)}
          >
            <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
              <rect x="1.4" y="2" width="10.6" height="7.8" rx="1.1" fill="none" stroke="currentColor" strokeWidth="1.1" />
              <path d="M4.4 13.4h4.4M6.6 9.9v3.5" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" />
              <path d="M12.4 9.2v4.2M10.3 11.3h4.2" style={{ stroke: 'var(--teal-strong)' }} strokeWidth="1.5" strokeLinecap="round" />
            </svg>
          </button>
          <button
            className="picker-tool-btn"
            title="新建文件夹（在当前选中目录内创建子目录）"
            onClick={() => openDraft(selectedFolder)}
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" aria-hidden="true">
              <path d="M1.5 4.2A1.2 1.2 0 0 1 2.7 3h3.4l1.3 1.5h5.9A1.2 1.2 0 0 1 14.5 5.7v6.6a1.2 1.2 0 0 1-1.2 1.2H2.7a1.2 1.2 0 0 1-1.2-1.2z" />
              <path d="M8 6.6v4M6 8.6h4" strokeLinecap="round" />
            </svg>
          </button>
          <button className="picker-tool-btn" title="导入 JSON 配置" onClick={handleImport}>
            <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M8 9.6V2.4M5.2 5.2L8 2.4l2.8 2.8" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
              <path d="M2.6 10.6v1.9c0 .5.4.9.9.9h9c.5 0 .9-.4.9-.9v-1.9" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
            </svg>
          </button>
          <button className="picker-tool-btn" title="导出配置为 JSON" onClick={handleExport}>
            <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M8 2.4v7.2M5.2 6.8L8 9.6l2.8-2.8" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
              <path d="M2.6 10.6v1.9c0 .5.4.9.9.9h9c.5 0 .9-.4.9-.9v-1.9" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
            </svg>
          </button>
          <div className="picker-search-wrap">
            <svg
              className="picker-search-icon"
              width="16"
              height="16"
              viewBox="0 0 16 16"
              aria-hidden="true"
            >
              <circle cx="7" cy="7" r="4.2" fill="none" stroke="currentColor" strokeWidth="1.3" />
              <path d="M10.2 10.2L13.6 13.6" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
            </svg>
            <input
              ref={searchInputRef}
              className="form-input picker-search"
              value={query}
              spellCheck={false}
              placeholder="搜索 IP / 名称 (Ctrl+F)"
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
        </div>
        {notice && (
          <div
            className={`picker-notice ${notice.ok ? '' : 'error'} ${noticeLeaving ? 'leaving' : ''}`}
            role="status"
            title={notice.text}
          >
            {notice.text}
          </div>
        )}
        {folderError && <div className="picker-error">{folderError}</div>}

        <div
          className={`picker-body ${
            drag?.kind === 'session' && drag.drop?.kind === 'end' && drag.drop.folderId === null
              ? 'drop-over-root'
              : ''
          }`}
          data-folder-drop=""
        >
          {sessions.length === 0 && !hasFolders && draft === null ? (
            <div className="picker-empty">还没有配置 SSH 终端，点击左上角「新建终端」按钮开始。</div>
          ) : (
            <>
              {noSearchHit && <div className="picker-empty">没有匹配「{query.trim()}」的终端或文件夹</div>}

              {rootFolders.map((f) => renderFolderNode(f, 0))}
              {draft !== null && draftParent === null && renderDraftRow(draftDepth)}
              {rootSessions.map((s) => renderSession(s, 0))}
            </>
          )}
        </div>

        <div className={`picker-foot ${closeOnConnect ? '' : 'off'}`}>
          <label>
            <input
              type="checkbox"
              checked={closeOnConnect}
              onChange={(e) => toggleCloseOnConnect(e.target.checked)}
            />
            连接后关闭窗口
          </label>
        </div>

        {menu && (
          <div
            className="context-menu picker-menu"
            style={{
              left: Math.min(menu.x, window.innerWidth - 180),
              top: Math.min(menu.y, window.innerHeight - 360),
            }}
            onClick={(e) => e.stopPropagation()}
            onContextMenu={(e) => e.preventDefault()}
          >
            {(() => {
              const list = menu.kind === 'sessions' ? menu.sessions : null;
              const s = list && list.length === 1 ? list[0] : null;
              const pasteTarget = menu.kind === 'sessions' ? menu.target : null;
              const f = menu.kind === 'folder' ? menu.folder : null;
              const countSuffix = list && list.length > 1 ? `（${list.length} 个）` : '';
              return (
                <>
                  <button disabled={!s} onClick={() => s && handlePick(s)}>连接</button>
                  <button disabled={!s} onClick={() => { if (s) { setMenu(null); onEditSession(s); } }}>编辑</button>
                  <button
                    disabled={!s && !f}
                    onClick={() => {
                      if (s) startRename({ kind: 'session', id: s.id, value: clampName(s.name?.trim() || s.ip) });
                      else if (f) startRename({ kind: 'folder', id: f.id, value: clampName(f.name) });
                    }}
                  >
                    重命名
                  </button>
                  <button disabled={!f} onClick={() => { if (f) openDraft(f.id); }}>新建子目录</button>
                  <div className="sep" />
                  <button disabled={!list} onClick={() => list && doCopy(list)}>复制{countSuffix}</button>
                  <button disabled={!list} onClick={() => list && doCut(list)}>剪切{countSuffix}</button>
                  <button disabled={!pasteTarget || !clipValid} onClick={() => pasteTarget && doPaste(pasteTarget)}>粘贴</button>
                  <div className="sep" />
                  <button
                    disabled={!list && !f}
                    onClick={() => {
                      if (list) requestDelete(list);
                      else if (f) {
                        setMenu(null);
                        setNotice(null);
                        onDeleteFolder(f).then(setNotice);
                      }
                    }}
                  >
                    删除{countSuffix}
                  </button>
                  <div className="sep" />
                  <button disabled={!s} onClick={() => s && doCopyAddress(s)}>复制地址</button>
                </>
              );
            })()}
          </div>
        )}

        {drag && (
          <div className="picker-ghost" style={{ left: drag.x + 10, top: drag.y + 12 }}>
            {drag.kind === 'folder'
              ? drag.folder.name
              : (() => {
                const ids = selectedSet.has(drag.session.id) ? selectedIds : [drag.session.id];
                return ids.length > 1 ? `${ids.length} 个终端` : (drag.session.name?.trim() || drag.session.ip);
              })()}
          </div>
        )}
      </div>
    </div>
  );
}
