import { useCallback, useEffect, useRef, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { copyCredential, deleteCredential, getCloudSyncStatus, getMetrics, getUnsavedEditors, initCloudSyncStatus, isTauri, loadFolders, loadServerSettings, loadSessions, loadSftpBookmarks, resolveCloudConflicts, saveFolders, saveSessions, saveServerSettings, saveSftpBookmarks, setConflictResolver, setDirConflictResolver, setSyncApplyHandler, subscribeCloudSync, subscribeUnsavedEditors, triggerAutoSyncOnce, webdavGetPendingConflicts, webdavLoadConfig, type CloudSyncStatus, type ConflictChoice, type UnsavedEditor } from './api';
import type { AppTab, Folder, ProcessTarget, ServerSettings, Session, SftpBookmark, SftpBookmarks, SyncConflict, SyncConflictChoice, SystemMetrics } from './types';
import { applyUiTheme, DEFAULT_SERVER_SETTINGS, loadAppearance, saveAppearance, type AppearanceSettings } from './settings';
import { Sidebar } from './components/Sidebar';
import { SessionDialog } from './components/SessionDialog';
import { SessionPicker } from './components/SessionPicker';
import { TabBar } from './components/TabBar';
import { TerminalPane } from './components/TerminalPane';
import { SftpPane } from './components/SftpPane';
import { TransferPanel } from './components/TransferPanel';
import { CloudSyncButton } from './components/CloudSyncButton';
import { CloudConflictDialog } from './components/CloudConflictDialog';
import { SystemInfoPane } from './components/SystemInfoPane';
import { ProcessNetworkPane } from './components/ProcessNetworkPane';
import { HostKeyDialog } from './components/HostKeyDialog';
import { SettingsDialog } from './components/SettingsDialog';
import { LoginPasswordDialog } from './components/LoginPasswordDialog';
import { clampName, withSuffix } from './limits';
import { appendFolder, descendantIds, folderPath, parentOf } from './folderTree';
import { errText } from './errors';
import { exportConfigJson, importConfigJson } from './configTransfer';
import { sessionLabel } from './format';
import { useHostKeyApproval } from './useHostKeyApproval';
import { useAppUpdate } from './updater';
import { TitleBar } from './components/TitleBar';
import { UpdateDialog } from './components/UpdateDialog';

const SIDEBAR_KEY = 'ironssh.sidebarWidth';
const SFTP_KEY = 'ironssh.sftpHeight';
const SFTP_COLLAPSED_KEY = 'ironssh.sftpCollapsed';

/** 标签标题：终端显示连接名，系统信息与进程与网络追加后缀 */
function tabTitleFor(kind: AppTab['kind'], label: string): string {
  if (kind === 'terminal') return label;
  return `${label} · ${kind === 'sysinfo' ? '系统信息' : '进程与网络'}`;
}

/** 标签上显示的名称：优先用连接名称，没有则回退 IP */
export default function App() {
  const [sessions, setSessions] = useState<Session[]>([]);
  const [folders, setFolders] = useState<Folder[]>([]);
  /** SFTP 路径收藏：按主机 ip:port@user 隔离，仅本地保存，不参与云同步 */
  const [bookmarks, setBookmarks] = useState<SftpBookmarks>({});
  const bookmarksRef = useRef<SftpBookmarks>({});
  const [tabs, setTabs] = useState<AppTab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [metrics, setMetrics] = useState<SystemMetrics | null>(null);
  const [connStates, setConnStates] = useState<Record<string, boolean>>({});
  /** 每个会话的重连序号；右键标签时递增，下发给对应 TerminalPane 触发重连 */
  const [reconnectSeqs, setReconnectSeqs] = useState<Record<string, number>>({});
  const [toast, setToast] = useState('');
  const [sidebarWidth, setSidebarWidth] = useState(() => Number(localStorage.getItem(SIDEBAR_KEY)) || 220);
  const [sftpHeight, setSftpHeight] = useState(() => Number(localStorage.getItem(SFTP_KEY)) || 240);
  const [sftpCollapsed, setSftpCollapsed] = useState(() => localStorage.getItem(SFTP_COLLAPSED_KEY) === '1');
  const [dialog, setDialog] = useState<{ mode: 'new' | 'edit'; session?: Session; folderId?: string | null } | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerNotice, setPickerNotice] = useState<{ ok: boolean; text: string; seq: number } | null>(null);
  /** 打开选择框：每次进入都从干净状态开始，不带上次残留的提示 */
  const openPicker = () => {
    setPickerNotice(null);
    setPickerOpen(true);
  };
  /** 关闭选择框：同时清掉提示，避免下次打开还显示旧内容 */
  const closePicker = () => {
    setPickerOpen(false);
    setPickerNotice(null);
  };
  /** 待确认删除的 SSH 配置（支持单条与多选批量删除） */
  const [confirmDelete, setConfirmDelete] = useState<Session[] | null>(null);
  /** 点击窗口关闭按钮时的二次确认弹窗 */
  const [closeConfirmOpen, setCloseConfirmOpen] = useState(false);
  /** 在线编辑器中尚未写回远端的文件清单，退出确认弹窗需要感知 */
  const [unsavedOnExit, setUnsavedOnExit] = useState<UnsavedEditor[]>([]);
  /** 设置面板与生效中的配置 */
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsInitialGroup, setSettingsInitialGroup] = useState<'appearance' | 'sync'>('appearance');
  const [serverSettings, setServerSettings] = useState<ServerSettings>({ ...DEFAULT_SERVER_SETTINGS });
  const [appearance, setAppearance] = useState<AppearanceSettings>(() => loadAppearance());
  /** 界面主题（含即时预览与关闭回滚）统一由 appearance.uiTheme 驱动 */
  useEffect(() => applyUiTheme(appearance.uiTheme), [appearance.uiTheme]);
  /** 终端容器兜底色跟随当前终端背景，避免配色与外壳不同时边缘露出白边 */
  useEffect(() => {
    document.documentElement.style.setProperty('--terminal-bg', appearance.colors.background);
  }, [appearance.colors.background]);
  const [sftpRefreshSeq, setSftpRefreshSeq] = useState(0);
  /** 应用内自动更新状态（启动 5s 首检 + 每 30 分钟静默检查，提示入口在标题栏版本号） */
  const update = useAppUpdate();
  /** 标题栏版本号点击后打开更新确认弹窗 */
  const [updateDialogOpen, setUpdateDialogOpen] = useState(false);
  const dismissUpdate = () => {
    update.ignore();
    setUpdateDialogOpen(false);
  };
  /** 从侧栏 Top5 点入时的自动选中目标：按会话保存，seq 递增用于重复点击也重新选中 */
  const [processTargets, setProcessTargets] = useState<Record<string, ProcessTarget | null>>({});
  const processSeqRef = useRef(0);
  /** 同名冲突询问弹窗（ask 策略） */
  const [conflictPrompt, setConflictPrompt] = useState<{
    name: string;
    direction: 'upload' | 'download';
    target: string;
    resolve: (choice: ConflictChoice) => void;
  } | null>(null);
  /** 目录递归传输冲突弹窗（目录级一次询问，策略应用全体子文件） */
  const [dirConflictPrompt, setDirConflictPrompt] = useState<{
    name: string;
    direction: 'upload' | 'download';
    target: string;
    resolve: (choice: ConflictChoice) => void;
  } | null>(null);
  /** 密码认证失败时的输入弹窗；retry 返回「是否勾选记住密码且建连成功」 */
  const [passwordPrompt, setPasswordPrompt] = useState<{
    sessionId: string;
    label: string;
    message: string;
    retry: (password: string, remember: boolean) => Promise<boolean>;
  } | null>(null);
  const passwordPromptRef = useRef(passwordPrompt);
  passwordPromptRef.current = passwordPrompt;
  const dragRef = useRef<{
    kind: 'v' | 'h';
    start: number;
    base: number;
    /** 仅 h 拖动使用：最近一次指针 Y、当前高度、待执行的 rAF id */
    last: number;
    current: number;
    raf: number;
  } | null>(null);
  /** 终端区外层（裁剪容器）与内层（拖动 SFTP 时锁定高度，避免每帧重排 xterm） */
  const paneTopRef = useRef<HTMLDivElement>(null);
  const paneInnerRef = useRef<HTMLDivElement>(null);
  const sftpWrapRef = useRef<HTMLDivElement>(null);

  // 每次渲染后同步一次拖动相关的瞬态 DOM：
  // 拖动的瞬态状态（split-dragging 类、body 光标、终端区锁定高度 --pin-h、SFTP 面板的直写高度）
  // 只应在拖动期间存在。若上次拖动被异常中断（比如开发时保存文件触发热更新正好打断拖动，
  // 组件重渲染但内联样式/类名留在旧 DOM 上），终端区会被钉在旧高度，下方留出一条选不中的
  // 空白带、光标一直是上下调整样式。这里在未处于拖动中时统一清干净并对齐面板高度。
  useEffect(() => {
    if (dragRef.current) return;
    if (document.documentElement.classList.contains('split-dragging')) {
      document.documentElement.classList.remove('split-dragging');
    }
    if (document.body.style.cursor) document.body.style.cursor = '';
    paneTopRef.current?.style.removeProperty('--pin-h');
    const wrap = sftpWrapRef.current;
    const effectiveHeight = tabs.find((t) => t.id === activeTabId)?.kind === 'terminal' ? sftpHeight : 0;
    if (wrap && wrap.style.height !== `${effectiveHeight}px`) {
      wrap.style.height = `${effectiveHeight}px`;
    }
  });

  /** 云同步冲突人工裁决 */
  const [syncConflicts, setSyncConflicts] = useState<SyncConflict[] | null>(null);
  const [syncConflictBusy, setSyncConflictBusy] = useState(false);
  const [syncConflictError, setSyncConflictError] = useState('');
  const syncConflictsRef = useRef<SyncConflict[] | null>(null);
  syncConflictsRef.current = syncConflicts;
  const syncConflictBusyRef = useRef(false);
  const lastCloudStateRef = useRef<CloudSyncStatus['state']>(getCloudSyncStatus().state);

  /** 进入冲突态时弹出裁决窗；裁决提交期间保持弹窗，避免云端变化重开时闪烁 */
  useEffect(() => subscribeCloudSync(() => {
    const s = getCloudSyncStatus();
    const prev = lastCloudStateRef.current;
    lastCloudStateRef.current = s.state;
    if (s.state !== 'conflict') {
      if (!syncConflictBusyRef.current) setSyncConflicts(null);
      return;
    }
    if (prev !== 'conflict' && !syncConflictsRef.current) {
      void webdavGetPendingConflicts().then((list) => {
        if (list.length) {
          setSyncConflictError('');
          setSyncConflicts(list);
        }
      }).catch(() => {});
    }
  }), []);

  // 启动加载会话与云同步
  useEffect(() => {
    loadFolders().then(setFolders);
    loadSftpBookmarks().then((list) => {
      bookmarksRef.current = list;
      setBookmarks(list);
    }).catch(() => {});
    // 启动只加载会话列表，不自动打开任何终端标签：
    // 终端标签挂载即建连，自动开第一个会话会导致每次启动都静默连上 SSH。
    loadSessions().then(setSessions);
    loadServerSettings().then(setServerSettings).catch(() => {});
    void initCloudSyncStatus();
    // 同名冲突「每次询问」策略由设置面板弹窗承接
    setConflictResolver((name, direction, target) =>
      new Promise<ConflictChoice>((resolve) => setConflictPrompt({ name, direction, target, resolve })),
    );
    setDirConflictResolver((name, direction, target) =>
      new Promise<ConflictChoice>((resolve) => setDirConflictPrompt({ name, direction, target, resolve })),
    );
    return () => {
      setConflictResolver(null);
      setDirConflictResolver(null);
    };
  }, []);

  /** 更新指定主机的收藏列表并立即落盘；同一主机多标签共享 */
  const updateBookmarksForHost = useCallback((hostKey: string, list: SftpBookmark[]) => {
    const next = { ...bookmarksRef.current, [hostKey]: list };
    bookmarksRef.current = next;
    setBookmarks(next);
    void saveSftpBookmarks(next).catch(() => {});
  }, []);

  /** 订阅在线编辑器未保存清单，退出确认弹窗实时感知 */
  useEffect(() => subscribeUnsavedEditors(() => setUnsavedOnExit(getUnsavedEditors())), []);

  /** 窗口关闭请求（点叉 / Alt+F4）：后端已阻止直接关闭，这里弹出二次确认 */
  useEffect(() => {
    if (!isTauri) return;
    let alive = true;
    let unlisten: (() => void) | undefined;
    listen('ironssh://close-requested', () => {
      if (!alive) return;
      setUnsavedOnExit(getUnsavedEditors());
      setCloseConfirmOpen(true);
    }).then((fn) => {
      if (alive) unlisten = fn;
      else fn();
    });
    return () => {
      alive = false;
      unlisten?.();
    };
  }, []);

  /** 退出确认弹窗打开时按 Esc 取消 */
  useEffect(() => {
    if (!closeConfirmOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setCloseConfirmOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [closeConfirmOpen]);

  /** 用户确认退出：destroy 直接关闭窗口，不再触发 CloseRequested */
  const handleConfirmExit = async () => {
    try {
      await getCurrentWindow().destroy();
    } catch {
      // 销毁失败时保留界面，用户可再次尝试
    }
  };

  /** WebDAV 云端覆盖本地时，同步刷新会话/分组列表与已打开标签标题 */
  useEffect(() => {
    const applyRemote = (list: Session[], folderList: Folder[]) => {
      setSessions(list);
      setFolders(folderList);
      setTabs((prev) =>
        prev.map((t) => {
          const s = list.find((x) => x.id === t.sessionId);
          if (!s) return t;
          const label = sessionLabel(s);
          return { ...t, title: tabTitleFor(t.kind, label) };
        }),
      );
    };
    setSyncApplyHandler(applyRemote);
    return () => setSyncApplyHandler(null);
  }, []);

  /** 自动双向同步：启动时先同步一次，之后按配置的间隔轮询（配置变化在下一个周期生效） */
  useEffect(() => {
    let alive = true;
    let timer: number | undefined;
    const schedule = async () => {
      let intervalSecs = 60;
      try {
        const cfg = await webdavLoadConfig();
        intervalSecs = Math.max(10, cfg.intervalSecs || 60);
        if (cfg.enabled && cfg.autoSync) await triggerAutoSyncOnce();
      } catch {
        /* 读取配置失败时按默认间隔继续 */
      }
      if (!alive) return;
      timer = window.setTimeout(() => void schedule(), intervalSecs * 1000);
    };
    void schedule();
    return () => {
      alive = false;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, []);

  /** 打开设置前的外观快照：用于「未保存直接关闭」时回滚即时预览的改动 */
  const appearanceSnapshotRef = useRef<AppearanceSettings | null>(null);
  const openSettings = (initialGroup: 'appearance' | 'sync' = 'appearance') => {
    appearanceSnapshotRef.current = appearance;
    setSettingsInitialGroup(initialGroup);
    setSettingsOpen(true);
  };
  /** 关闭设置（未保存）：回滚到打开前的外观，功能设置本就未改动 */
  const closeSettings = () => {
    if (appearanceSnapshotRef.current) {
      setAppearance(appearanceSnapshotRef.current);
      appearanceSnapshotRef.current = null;
    }
    setSettingsOpen(false);
  };
  /** 保存设置：功能设置落盘，外观即时生效并持久化，弹窗保持打开便于继续调整 */
  const handleSaveSettings = async (server: ServerSettings, nextAppearance: AppearanceSettings) => {
    const hiddenChanged = server.showHidden !== serverSettings.showHidden;
    // 保存后同步快照：之后点关闭不会回滚这次已保存的设置
    appearanceSnapshotRef.current = nextAppearance;
    setServerSettings(server);
    setAppearance(nextAppearance);
    saveAppearance(nextAppearance);
    if (hiddenChanged) setSftpRefreshSeq((n) => n + 1);
    try {
      await saveServerSettings(server);
    } catch (e) {
      flash(`保存设置失败：${errText(e)}`);
    }
  };

  /** 断线自动重连：仅当设置开启、且会话确实从在线变为离线时触发 */
  const prevConnStatesRef = useRef<Record<string, boolean>>({});
  useEffect(() => {
    if (!serverSettings.autoReconnect) {
      prevConnStatesRef.current = connStates;
      return;
    }
    const prev = prevConnStatesRef.current;
    for (const [sid, online] of Object.entries(connStates)) {
      // 正在等待用户输入登录密码时暂停自动重连，避免反复失败刷屏
      if (prev[sid] === true && online === false && passwordPromptRef.current?.sessionId !== sid) {
        reconnectSession(sid);
      }
    }
    prevConnStatesRef.current = connStates;
  }, [connStates, serverSettings.autoReconnect]);

  const openNewSession = (folderId: string | null = null) => setDialog({ mode: 'new', folderId });

  const handleCreateFolder = (
    raw: string,
    parentId: string | null = null,
  ): { folder: Folder } | { error: string } => {
    const name = clampName(raw);
    if (!name) return { error: '请输入文件夹名称' };
    // parentId 已经是目标父目录，不能再向上取一层
    const effectiveParent = parentId && folders.some((f) => f.id === parentId) ? parentId : null;
    const siblings = folders.filter((f) => parentOf(folders, f.id) === effectiveParent);
    if (siblings.some((f) => f.name === name)) {
      return { error: `当前目录下已存在文件夹「${name}」` };
    }
    const folder: Folder = {
      id: `f-${Date.now().toString(36)}${Math.floor(Math.random() * 1000)}`,
      name,
      parentId: effectiveParent ?? undefined,
    };
    const next = appendFolder(folders, folder, effectiveParent);
    setFolders(next);
    saveFolders(next).catch((e) => flash(errText(e)));
    return { folder };
  };

  /** 删除文件夹（连同子目录）：结果返回给选择终端框，在其内部提示条展示（不再弹主界面底部 toast） */
  const handleDeleteFolder = async (folder: Folder): Promise<{ ok: boolean; text: string }> => {
    const subtree = descendantIds(folders, folder.id);
    const count = sessions.filter((s) => s.folderId && subtree.has(s.folderId)).length;
    if (count > 0) {
      return {
        ok: false,
        text: `文件夹「${folder.name}」及其子目录内还有 ${count} 个 SSH 配置，无法删除`,
      };
    }
    const prev = folders;
    const next = folders.filter((f) => !subtree.has(f.id));
    setFolders(next);
    try {
      await saveFolders(next);
    } catch (e) {
      setFolders(prev);
      return { ok: false, text: errText(e) };
    }
    const extra = subtree.size > 1 ? `及 ${subtree.size - 1} 个子目录` : '';
    return { ok: true, text: `已删除文件夹「${folder.name}」${extra}` };
  };

  /** 批量移动 SSH 配置到指定目录（一次落盘，返回提示文案；无实际变更时返回 null） */
  const handleMoveSessions = async (
    targets: Session[],
    folderId: string | null,
  ): Promise<{ ok: boolean; text: string } | null> => {
    const ids = new Set(targets.map((s) => s.id));
    const movable = sessions.filter((s) => ids.has(s.id));
    if (movable.length === 0) return null;
    if (movable.every((s) => (s.folderId && folders.some((f) => f.id === s.folderId) ? s.folderId : null) === folderId)) {
      return null;
    }
    const next = sessions.map((s) =>
      ids.has(s.id) ? { ...s, folderId: folderId ?? undefined } : s,
    );
    try {
      await saveSessions(next);
      setSessions(next);
      const label = movable.length === 1 ? `「${sessionLabel(movable[0])}」` : `${movable.length} 个终端`;
      if (!folderId) return { ok: true, text: `已将${label}移回根目录` };
      const target = folders.find((f) => f.id === folderId)?.name ?? '';
      return { ok: true, text: target ? `已将${label}移动到「${target}」` : `已移动${label}` };
    } catch (e) {
      return { ok: false, text: errText(e) };
    }
  };

  /** 拖拽调整 SSH 会话顺序 / 归类：一次落盘，数组顺序即展示顺序 */
  const handleReorderSessions = async (
    ordered: Session[],
  ): Promise<{ ok: boolean; text: string } | null> => {
    const changed = ordered.length !== sessions.length
      || ordered.some((s, i) =>
        s.id !== sessions[i].id || (s.folderId ?? null) !== (sessions[i].folderId ?? null));
    if (!changed) return null;
    const prev = sessions;
    setSessions(ordered);
    try {
      await saveSessions(ordered);
      return { ok: true, text: '已调整终端顺序' };
    } catch (e) {
      setSessions(prev);
      return { ok: false, text: errText(e) };
    }
  };

  /** 拖拽调整文件夹顺序 / 层级（parentId 随新树一起落盘） */
  const handleReorderFolders = async (
    ordered: Folder[],
  ): Promise<{ ok: boolean; text: string } | null> => {
    const changed = ordered.length !== folders.length
      || ordered.some((f, i) => f.id !== folders[i].id || (f.parentId ?? null) !== (folders[i].parentId ?? null));
    if (!changed) return null;
    const moved = ordered.find((f) => {
      const old = folders.find((x) => x.id === f.id);
      return old && (old.parentId ?? null) !== (f.parentId ?? null);
    });
    const prev = folders;
    setFolders(ordered);
    try {
      await saveFolders(ordered);
      if (moved) {
        const target = moved.parentId ?? null;
        return {
          ok: true,
          text: target
            ? `已将「${moved.name}」移动到「${folderPath(ordered, target)}」`
            : `已将「${moved.name}」移回根目录`,
        };
      }
      return { ok: true, text: '已调整文件夹顺序' };
    } catch (e) {
      setFolders(prev);
      return { ok: false, text: errText(e) };
    }
  };

  /** 重命名 SSH 配置（选择终端框内右键「重命名」）：同步更新已打开标签的标题 */
  const handleRenameSession = async (session: Session, raw: string): Promise<{ ok: boolean; text: string }> => {
    const label = clampName(raw) || session.ip;
    if (label === sessionLabel(session)) return { ok: true, text: '' };
    const prev = sessions;
    const next = sessions.map((s) => (s.id === session.id ? { ...s, name: label } : s));
    setSessions(next);
    try {
      await saveSessions(next);
    } catch (e) {
      setSessions(prev);
      return { ok: false, text: errText(e) };
    }
    setTabs((list) =>
      list.map((t) =>
        t.sessionId === session.id
          ? { ...t, title: tabTitleFor(t.kind, label) }
          : t,
      ),
    );
    return { ok: true, text: `已重命名为「${label}」` };
  };

  /** 重命名文件夹（选择终端框内右键「重命名」） */
  const handleRenameFolder = async (folder: Folder, raw: string): Promise<{ ok: boolean; text: string }> => {
    const name = clampName(raw);
    if (!name) return { ok: false, text: '文件夹名称不能为空' };
    const parent = parentOf(folders, folder.id);
    if (folders.some((f) => f.id !== folder.id && parentOf(folders, f.id) === parent && f.name === name)) {
      return { ok: false, text: `当前目录下已存在文件夹「${name}」` };
    }
    if (name === folder.name) return { ok: true, text: '' };
    const prev = folders;
    const next = folders.map((f) => (f.id === folder.id ? { ...f, name } : f));
    setFolders(next);
    try {
      await saveFolders(next);
    } catch (e) {
      setFolders(prev);
      return { ok: false, text: errText(e) };
    }
    return { ok: true, text: `已重命名为「${name}」` };
  };

  /** 粘贴（复制模式）：生成相同配置的 SSH 副本，名称追加「副本」序号，已保存凭据一并复制 */
  const handleDuplicateSessions = async (
    targets: Session[],
    folderId: string | null,
  ): Promise<{ ok: boolean; text: string }> => {
    if (targets.length === 0) return { ok: false, text: '没有可粘贴的配置' };
    const usedNames = new Set(sessions.map(sessionLabel));
    const stamp = Date.now().toString(36);
    const copies: Session[] = targets.map((source, i) => {
      const copyBase = sessionLabel(source);
      let name = withSuffix(copyBase, ' 副本');
      let k = 2;
      while (usedNames.has(name)) {
        name = withSuffix(copyBase, ` 副本 ${k}`);
        k += 1;
      }
      usedNames.add(name);
      return {
        ...source,
        id: `s-${stamp}${i}${Math.floor(Math.random() * 1000)}`,
        name,
        folderId: folderId ?? undefined,
      };
    });
    try {
      for (let i = 0; i < copies.length; i += 1) {
        const source = targets[i];
        const copy = copies[i];
        if (copy.passwordSaved) {
          try {
            await copyCredential(source.id, copy.id, 'password');
          } catch {
            copy.passwordSaved = false;
          }
        }
        if (copy.passphraseSaved) {
          try {
            await copyCredential(source.id, copy.id, 'passphrase');
          } catch {
            copy.passphraseSaved = false;
          }
        }
      }
      const next = [...sessions, ...copies];
      await saveSessions(next);
      setSessions(next);
    } catch (e) {
      return { ok: false, text: errText(e) };
    }
    return {
      ok: true,
      text: copies.length === 1 ? `已粘贴「${copies[0].name}」` : `已粘贴 ${copies.length} 个终端`,
    };
  };

  /** 选择终端框「导入」/「导出」：具体合并与落盘逻辑见 configTransfer.ts */
  const handleImportConfig = () =>
    importConfigJson(sessions, folders, (nextSessions, nextFolders) => {
      setFolders(nextFolders);
      setSessions(nextSessions);
    });

  const handleExportConfig = () => exportConfigJson(sessions, folders);

  const activeTab = tabs.find((t) => t.id === activeTabId) ?? null;
  const activeSession = sessions.find((s) => s.id === activeTab?.sessionId) ?? null;
  const terminalTabs = tabs.filter((t) => t.kind === 'terminal');
  const sysinfoTabs = tabs.filter((t) => t.kind === 'sysinfo');
  const processTabs = tabs.filter((t) => t.kind === 'process');
  const activeConnHint = activeTab && connStates[activeTab.sessionId]
    ? '已连接'
    : '未连接';

  useEffect(() => {
    // 所有标签都关闭后清空左侧系统监控数据，避免残留上一个会话的监控
    if (!activeTab) {
      setMetrics(null);
      return;
    }
    let alive = true;
    const pull = () => {
      getMetrics(activeTab.sessionId)
        .then((m) => {
          if (alive) setMetrics(m);
        })
        .catch(() => {});
    };
    pull();
    const timer = window.setInterval(pull, 2000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [activeTab?.sessionId]);

  useEffect(() => {
    // 拖动 SFTP 分割条：同一帧内只把新高度写一次 DOM（rAF 合帧），不经过 React 状态，
    // 拖动期间整棵树不重渲染；松手时才提交状态并写入 localStorage。
    const applyHeight = () => {
      const d = dragRef.current;
      if (!d || d.kind !== 'h') return;
      d.raf = 0;
      const wrap = sftpWrapRef.current;
      if (wrap) wrap.style.height = `${d.current}px`;
    };
    const finishDrag = () => {
      const d = dragRef.current;
      if (!d) return;
      dragRef.current = null;
      document.body.style.cursor = '';
      if (d.kind !== 'h') return;
      if (d.raf) {
        cancelAnimationFrame(d.raf);
        d.raf = 0;
      }
      document.documentElement.classList.remove('split-dragging');
      const wrap = sftpWrapRef.current;
      if (wrap) wrap.style.height = `${d.current}px`;
      // 终端区锁定只由 html.split-dragging 驱动，摘掉类名后高度自动恢复；
      // 这里顺手清掉自定义属性，避免残留
      paneTopRef.current?.style.removeProperty('--pin-h');
      setSftpHeight(d.current);
      localStorage.setItem(SFTP_KEY, String(d.current));
    };
    const onMove = (e: PointerEvent) => {
      const d = dragRef.current;
      if (!d) return;
      // 兜底：鼠标按键已经松开却没收到 pointerup（例如在窗口外松手 / 事件丢失）时，
      // 立即结束拖动，否则会一直停留在「拖动中」——光标变成上下调整、面板跟着鼠标跑
      if (e.pointerType === 'mouse' && e.buttons === 0) {
        finishDrag();
        return;
      }
      if (d.kind === 'v') {
        const w = Math.min(380, Math.max(180, d.base + (e.clientX - d.start)));
        setSidebarWidth(w);
        localStorage.setItem(SIDEBAR_KEY, String(w));
        return;
      }
      d.last = e.clientY;
      d.current = Math.min(600, Math.max(120, d.base + (d.start - e.clientY)));
      if (!d.raf) d.raf = requestAnimationFrame(applyHeight);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', finishDrag);
    window.addEventListener('pointercancel', finishDrag);
    window.addEventListener('blur', finishDrag);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', finishDrag);
      window.removeEventListener('pointercancel', finishDrag);
      window.removeEventListener('blur', finishDrag);
    };
  }, []);

  const flash = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(''), 1500);
  };

  /** 提交云同步冲突裁决；若等待期间云端又变化，则重新展示新的冲突清单 */
  const handleSyncConflictSubmit = async (decisions: Record<string, SyncConflictChoice>) => {
    setSyncConflictBusy(true);
    syncConflictBusyRef.current = true;
    setSyncConflictError('');
    try {
      const res = await resolveCloudConflicts(decisions);
      if (res.status === 'conflict') {
        setSyncConflictError('等待裁决期间云端有新变化，请重新确认以下冲突');
        setSyncConflicts(res.conflicts);
      } else {
        setSyncConflicts(null);
        flash(res.message);
      }
    } catch (e) {
      setSyncConflictError(errText(e));
    } finally {
      syncConflictBusyRef.current = false;
      setSyncConflictBusy(false);
    }
  };

  const openSyncConflicts = () => {
    void webdavGetPendingConflicts().then((list) => {
      if (list.length) {
        setSyncConflictError('');
        setSyncConflicts(list);
      }
    }).catch(() => {});
  };

  const {
    prompt: hostKeyPrompt,
    decide: decideHostKey,
    authorize: authorizeHostKey,
  } = useHostKeyApproval({ sessions, flash });

  /** 标签拖拽重排：只调整 tabs 顺序，不影响连接与激活态 */
  const reorderTabs = useCallback((next: AppTab[]) => {
    setTabs(next);
  }, []);

  const openTab = useCallback(
    (session: Session, kind: AppTab['kind'], target?: { pid: number; name: string }) => {
      const id = `${kind}-${session.id}`;
      const label = sessionLabel(session);
      setTabs((prev) => (prev.some((t) => t.id === id) ? prev : [...prev, {
        id,
        sessionId: session.id,
        kind,
        title: tabTitleFor(kind, label),
      }]));
      if (kind === 'process' && target) {
        processSeqRef.current += 1;
        setProcessTargets((prev) => ({
          ...prev,
          [session.id]: { ...target, seq: processSeqRef.current },
        }));
      }
      setActiveTabId(id);
    },
    [],
  );

  /** 右键标签重新连接：先置离线（让 SFTP 面板在重连成功后自动刷新），再递增重连序号 */
  const reconnectSession = (sessionId: string) => {
    setConnStates((prev) => (prev[sessionId] ? { ...prev, [sessionId]: false } : prev));
    setReconnectSeqs((prev) => ({ ...prev, [sessionId]: (prev[sessionId] ?? 0) + 1 }));
  };

  /** 密码认证失败：弹出登录密码输入窗，提交后沿原连接代次重试 */
  const handleNeedPassword = useCallback(
    (sessionId: string, message: string, retry: (password: string, remember: boolean) => Promise<boolean>) => {
      const s = sessions.find((item) => item.id === sessionId);
      setPasswordPrompt({
        sessionId,
        label: s ? `${s.user}@${s.ip}:${s.port}` : sessionId,
        message,
        retry,
      });
    },
    [sessions],
  );

  const closeTab = (id: string) => {
    const target = tabs.find((t) => t.id === id);
    setTabs((prev) => {
      const next = prev.filter((t) => t.id !== id);
      if (activeTabId === id) setActiveTabId(next[next.length - 1]?.id ?? null);
      if (target && !next.some((t) => t.sessionId === target.sessionId && t.kind === 'terminal')) {
        setConnStates((prev) => ({ ...prev, [target.sessionId]: false }));
      }
      if (next.length === 0) {
        setMetrics(null);
      }
      return next;
    });
  };

  const toggleSftp = () => {
    setSftpCollapsed((prev) => {
      const next = !prev;
      localStorage.setItem(SFTP_COLLAPSED_KEY, next ? '1' : '0');
      return next;
    });
  };

  /**
   * 全局快捷键体系：统一用 Ctrl+Shift+ / Alt+ / Ctrl+Tab 组合，
   * 避开终端里 shell 常用的 Ctrl+单字母（Ctrl+C/W/R/A/E… 全部透传给远端）。
   * 任意弹窗打开时停用，交由弹窗自身处理。
   */
  useEffect(() => {
    const modalOpen =
      pickerOpen || dialog !== null || settingsOpen || confirmDelete !== null ||
      closeConfirmOpen || hostKeyPrompt !== null || conflictPrompt !== null ||
      dirConflictPrompt !== null || passwordPrompt !== null || updateDialogOpen;
    if (modalOpen) return;
    const onKey = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (!mod && !e.altKey) return;
      // Ctrl+Tab / Ctrl+Shift+Tab：切换下 / 上一个标签（终端不会用到该组合）
      if (mod && e.key === 'Tab') {
        e.preventDefault();
        if (tabs.length > 0) {
          const i = tabs.findIndex((t) => t.id === activeTabId);
          const next = e.shiftKey
            ? (i - 1 + tabs.length) % tabs.length
            : (i + 1) % tabs.length;
          setActiveTabId(tabs[next].id);
        }
        return;
      }
      // Alt+1~9：直达第 N 个标签
      if (e.altKey && !mod && !e.shiftKey && /^[1-9]$/.test(e.key)) {
        const idx = Number(e.key) - 1;
        if (idx < tabs.length) {
          e.preventDefault();
          setActiveTabId(tabs[idx].id);
        }
        return;
      }
      // 其余均为 Ctrl+Shift+字母，避免与终端输入冲突
      if (!mod || !e.shiftKey || e.altKey) return;
      switch (e.key.toLowerCase()) {
        case 't':
          e.preventDefault();
          openPicker();
          break;
        case 'w':
          e.preventDefault();
          if (activeTabId) closeTab(activeTabId);
          break;
        case 's':
          e.preventDefault();
          openSettings();
          break;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [
    tabs, activeTabId, openPicker, closeTab, openSettings,
    pickerOpen, dialog, settingsOpen, confirmDelete, closeConfirmOpen,
    hostKeyPrompt, conflictPrompt, dirConflictPrompt, passwordPrompt, updateDialogOpen,
  ]);

  const handleSaved = async (saved: Session, notice?: string) => {
    const isNew = dialog?.mode === 'new';
    const fromPicker = pickerOpen;
    setDialog(null);
    const list = await loadSessions();
    setSessions(list);
    setTabs((prev) =>
      prev.map((t) => {
        const s = list.find((x) => x.id === t.sessionId);
        if (!s) return t;
        const label = sessionLabel(s);
        return { ...t, title: tabTitleFor(t.kind, label) };
      }),
    );
    const text = notice ?? '连接配置已保存';
    if (isNew) {
      // 新建保存后只回到「选择终端」界面，不自动打开标签/建立连接；
      // 只有在选择终端里点击该连接（onPick）才 openTab 并连接 SSH。
      // 从侧边栏进入的新建此时选择框未打开，需主动打开。
      if (!pickerOpen) openPicker();
      setPickerNotice({
        ok: true,
        text: notice ? `已新建「${sessionLabel(saved)}」，${notice}` : `已新建「${sessionLabel(saved)}」，点击连接`,
        seq: Date.now(),
      });
    } else if (fromPicker) {
      setPickerNotice({ ok: true, text, seq: Date.now() });
    } else {
      flash(text);
    }
  };

  const handleDelete = async (targets: Session[]) => {
    const ids = new Set(targets.map((t) => t.id));
    try {
      const list = await loadSessions();
      const next = list.filter((x) => !ids.has(x.id));
      await saveSessions(next);
      for (const id of ids) {
        await deleteCredential(id, 'password');
        await deleteCredential(id, 'passphrase');
      }
      setSessions(next);
      const remaining = tabs.filter((t) => !ids.has(t.sessionId));
      setTabs(remaining);
      if (activeTab && ids.has(activeTab.sessionId)) {
        setActiveTabId(remaining[remaining.length - 1]?.id ?? null);
      }
      setConnStates((prev) => {
        const copy = { ...prev };
        for (const id of ids) delete copy[id];
        return copy;
      });
      setConfirmDelete(null);
      const text = targets.length === 1 ? `已删除 ${targets[0].ip}` : `已删除 ${targets.length} 个终端`;
      if (pickerOpen) setPickerNotice({ ok: true, text, seq: Date.now() });
      else flash(text);
    } catch (e) {
      flash(errText(e));
    }
  };

  const showSftp = activeTab?.kind === 'terminal';

  return (
    <div className="app">
      <TitleBar update={update} onOpenUpdate={() => setUpdateDialogOpen(true)} />
      <div className="main">
        <div className="sidebar" style={{ width: sidebarWidth }}>
          <Sidebar
            activeSession={activeSession}
            metrics={metrics}
            onCopyIp={(ip) => {
              navigator.clipboard?.writeText(ip).catch(() => {});
              flash(`已复制 ${ip}`);
            }}
            onConnect={(s) => openTab(s, 'terminal')}
            onOpenSysInfo={(s) => openTab(s, 'sysinfo')}
            onOpenProcess={(s, target) => openTab(s, 'process', target)}
            onNewSession={() => openNewSession(null)}
            onEditSession={(s) => setDialog({ mode: 'edit', session: s })}
            onDeleteSession={(s) => setConfirmDelete([s])}
          />
        </div>
        <div
          className="v-splitter"
          onPointerDown={(e) => {
            dragRef.current = { kind: 'v', start: e.clientX, base: sidebarWidth, last: 0, current: 0, raf: 0 };
            document.body.style.cursor = 'col-resize';
            e.preventDefault();
            // 捕获指针：即使拖到窗口外松手也一定能收到 pointerup，不会卡在拖动状态
            try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* ignore */ }
          }}
        />
        <div className="work">
          <TabBar
            tabs={tabs}
            activeTabId={activeTabId}
            onSelect={setActiveTabId}
            onClose={closeTab}
            onReconnect={reconnectSession}
            onNew={() => openPicker()}
            onReorder={reorderTabs}
            connStates={connStates}
          />
          <div className="pane-top" ref={paneTopRef}>
            {/* 内层在拖动 SFTP 分割条期间会被锁定布局高度，外层只负责裁切，
                这样每帧只重排/重绘 SFTP 自身，终端（xterm）不参与逐帧重排 */}
            <div className="pane-top-inner" ref={paneInnerRef}>
              {/* 所有系统信息标签常驻挂载，切换标签只做显隐，不重复采集、不闪烁 */}
              {sysinfoTabs.map((t) => (
                <SystemInfoPane
                  key={t.id}
                  sessionId={t.sessionId}
                  visible={activeTab?.id === t.id}
                />
              ))}
              {/* 进程与网络标签同样常驻挂载 + 显隐，保留选中行、排序与滚动位置 */}
              {processTabs.map((t) => (
                <ProcessNetworkPane
                  key={t.id}
                  sessionId={t.sessionId}
                  visible={activeTab?.id === t.id}
                  target={processTargets[t.sessionId] ?? null}
                  onNotify={flash}
                />
              ))}
              {/* 所有终端标签常驻挂载，切换标签只做显隐，不卸载、不断开 SSH 连接；
                  onStateChange 用回调回传的 sid 绑定，避免闭包串台 */}
              {terminalTabs.map((t) => (
                <TerminalPane
                  key={t.id}
                  sessionId={t.sessionId}
                  visible={activeTab?.id === t.id}
                  reconnectSeq={reconnectSeqs[t.sessionId] ?? 0}
                  appearance={appearance}
                  scrollback={serverSettings.scrollback}
                  mouseCopyPaste={serverSettings.terminalMouseCopyPaste}
                  onAuthorizeHostKey={authorizeHostKey}
                  onNeedPassword={handleNeedPassword}
                  onStateChange={(s, sid) => {
                    setConnStates((prev) => ({ ...prev, [sid]: s === 'connected' }));
                  }}
                />
              ))}
              {!activeTab && <div className="placeholder">点击上方「+」选择或新建 SSH 终端</div>}
            </div>
          </div>
          {showSftp && activeTab && !sftpCollapsed && (
            <div
              className="h-splitter"
              title="拖动调整 SFTP 高度"
              onPointerDown={(e) => {
                e.preventDefault();
                // 锁定终端区当前的布局高度：拖动中它只被外层裁切，不再逐帧重排 xterm，
                // 避免 WebKit 在连续重排下画面撕裂、留下未重绘的空白块。
                // 高度只通过 --pin-h 变量 + html.split-dragging 类生效，摘掉类名即自动恢复，
                // 不会出现「内联样式残留把终端区钉在旧高度」的情况
                const inner = paneInnerRef.current;
                const top = paneTopRef.current;
                if (inner && top) {
                  top.style.setProperty('--pin-h', `${inner.getBoundingClientRect().height}px`);
                }
                dragRef.current = {
                  kind: 'h',
                  start: e.clientY,
                  base: sftpHeight,
                  last: e.clientY,
                  current: sftpHeight,
                  raf: 0,
                };
                document.documentElement.classList.add('split-dragging');
                document.body.style.cursor = 'row-resize';
                // 捕获指针：拖到窗口外再松手也能收到 pointerup，避免残留在拖动状态
                try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* ignore */ }
              }}
            />
          )}
          {/* SFTP 面板常驻挂载：切换系统信息标签、收起面板时都仅隐藏，不卸载组件，
              保留当前目录、导航历史与目录树展开状态，避免切回终端时重新拉取列表 */}
          {terminalTabs.length > 0 && (
            <div
              className={`sftp-wrap${!showSftp || sftpCollapsed ? ' collapsed' : ''}`}
              ref={sftpWrapRef}
              style={{ height: showSftp ? sftpHeight : 0 }}
            >
              {terminalTabs.map((t) => {
                const s = sessions.find((item) => item.id === t.sessionId);
                const hostKey = s ? `${s.ip}:${s.port}@${s.user}` : '';
                return (
                  <SftpPane
                    key={t.id}
                    sessionId={t.sessionId}
                    connected={Boolean(connStates[t.sessionId])}
                    visible={showSftp && activeTab?.id === t.id && !sftpCollapsed}
                    refreshSeq={sftpRefreshSeq}
                    bookmarks={hostKey ? bookmarks[hostKey] : undefined}
                    onBookmarksChange={hostKey ? (list) => updateBookmarksForHost(hostKey, list) : undefined}
                    onToggleCollapse={toggleSftp}
                  />
                );
              })}
            </div>
          )}
          {showSftp && activeTab && sftpCollapsed && (
            <button className="sftp-expand-bar" onClick={toggleSftp} title="展开 SFTP">
              <span>SFTP ▴ 展开文件管理</span>
            </button>
          )}
        </div>
      </div>
      <div className="statusbar">
        <span>{activeSession ? `${activeSession.user}@${activeSession.ip}:${activeSession.port}` : '未选择会话'}</span>
        <div className="statusbar-right">
          <CloudSyncButton
            onOpenSettings={() => openSettings('sync')}
            onOpenConflicts={openSyncConflicts}
          />
          <TransferPanel statusHint={`${activeConnHint} · 真实 SSH`} />
          <button
            className="settings-entry"
            title="设置 (Ctrl+Shift+S)"
            onClick={() => openSettings()}
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
              <circle cx="12" cy="12" r="3" />
            </svg>
          </button>
        </div>
      </div>
      {toast && (
        <div
          style={{
            position: 'fixed',
            bottom: 30,
            left: sidebarWidth + 14,
            background: 'var(--teal-surface)',
            border: '1px solid var(--teal-border)',
            color: 'var(--teal-text)',
            padding: '4px 10px',
            fontSize: 12,
          }}
        >
          {toast}
        </div>
      )}
      {pickerOpen && (
        <SessionPicker
          sessions={sessions}
          folders={folders}
          onPick={(s) => {
            openTab(s, 'terminal');
          }}
          onNewTerminal={(folderId) => {
            // 保留选择框在弹窗下层，取消新建时只关闭新建弹窗、回到选择框
            openNewSession(folderId);
          }}
          onCreateFolder={handleCreateFolder}
          onDeleteFolder={handleDeleteFolder}
          onRenameFolder={handleRenameFolder}
          onMoveSessions={handleMoveSessions}
          onReorderSessions={handleReorderSessions}
          onReorderFolders={handleReorderFolders}
          onRenameSession={handleRenameSession}
          onDuplicateSessions={handleDuplicateSessions}
          onEditSession={(s) => setDialog({ mode: 'edit', session: s })}
          onDeleteSessions={(list) => setConfirmDelete(list)}
          externalNotice={pickerNotice}
          onImport={handleImportConfig}
          onExport={handleExportConfig}
          onClose={() => closePicker()}
        />
      )}
      {dialog && (
        <SessionDialog
          key={dialog.session?.id ?? 'new'}
          mode={dialog.mode}
          session={dialog.session}
          folderId={dialog.folderId}
          onCancel={() => setDialog(null)}
          onSaved={handleSaved}
        />
      )}
      {hostKeyPrompt && (
        <HostKeyDialog
          key={hostKeyPrompt.seq}
          check={hostKeyPrompt.check}
          label={hostKeyPrompt.label}
          onDecision={(accept) => decideHostKey(accept)}
        />
      )}
      {settingsOpen && (
        <SettingsDialog
          serverSettings={serverSettings}
          appearance={appearance}
          initialGroup={settingsInitialGroup}
          onPreview={setAppearance}
          onSave={(server, nextAppearance) => handleSaveSettings(server, nextAppearance)}
          onSynced={(list, folderList) => {
            setSessions(list);
            setFolders(folderList);
          }}
          onClose={closeSettings}
        />
      )}
      {syncConflicts && (
        <CloudConflictDialog
          conflicts={syncConflicts}
          folders={folders}
          busy={syncConflictBusy}
          error={syncConflictError}
          onCancel={() => setSyncConflicts(null)}
          onSubmit={(decisions) => void handleSyncConflictSubmit(decisions)}
        />
      )}
      {updateDialogOpen && (
        <UpdateDialog update={update} onDismiss={dismissUpdate} />
      )}
      {conflictPrompt && (
        <div className="modal-mask">
          <div className="modal" style={{ width: 400 }}>
            <div className="modal-head">
              <span>文件已存在</span>
              <button
                className="modal-close"
                title="关闭"
                onClick={() => { conflictPrompt.resolve('cancel'); setConflictPrompt(null); }}
              >
                <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                </svg>
              </button>
            </div>
            <div className="modal-body" style={{ fontSize: 13, lineHeight: 1.65 }}>
              <div style={{ marginBottom: 6 }}>
                {conflictPrompt.direction === 'upload' ? '上传目标' : '下载路径'}已存在同名文件：
              </div>
              <div style={{ fontWeight: 600, wordBreak: 'break-all', color: 'var(--teal-text)' }}>{conflictPrompt.name}</div>
              <div style={{ fontSize: 12, color: 'var(--muted)', wordBreak: 'break-all', marginTop: 4 }} title={conflictPrompt.target}>
                {conflictPrompt.target}
              </div>
            </div>
            <div className="modal-foot">
              <button className="btn" onClick={() => { conflictPrompt.resolve('skip'); setConflictPrompt(null); }}>跳过</button>
              <button className="btn" onClick={() => { conflictPrompt.resolve('cancel'); setConflictPrompt(null); }}>取消</button>
              <button className="btn btn-primary" onClick={() => { conflictPrompt.resolve('overwrite'); setConflictPrompt(null); }}>覆盖</button>
            </div>
          </div>
        </div>
      )}
      {dirConflictPrompt && (
        <div className="modal-mask">
          <div className="modal" style={{ width: 420 }}>
            <div className="modal-head">
              <span>文件夹已存在</span>
              <button
                className="modal-close"
                title="关闭"
                onClick={() => { dirConflictPrompt.resolve('cancel'); setDirConflictPrompt(null); }}
              >
                <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                </svg>
              </button>
            </div>
            <div className="modal-body" style={{ fontSize: 13, lineHeight: 1.65 }}>
              <div style={{ marginBottom: 6 }}>
                {dirConflictPrompt.direction === 'upload' ? '上传目标' : '下载路径'}已存在同名文件夹：
              </div>
              <div style={{ fontWeight: 600, wordBreak: 'break-all', color: 'var(--teal-text)' }}>{dirConflictPrompt.name}</div>
              <div style={{ fontSize: 12, color: 'var(--muted)', wordBreak: 'break-all', marginTop: 4 }} title={dirConflictPrompt.target}>
                {dirConflictPrompt.target}
              </div>
              <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 8 }}>
                将按同一策略处理文件夹内所有文件；合并覆盖不会删除目标端多余文件。
              </div>
            </div>
            <div className="modal-foot">
              <button className="btn" onClick={() => { dirConflictPrompt.resolve('skip'); setDirConflictPrompt(null); }}>跳过已存在</button>
              <button className="btn" onClick={() => { dirConflictPrompt.resolve('cancel'); setDirConflictPrompt(null); }}>取消</button>
              <button className="btn btn-primary" onClick={() => { dirConflictPrompt.resolve('overwrite'); setDirConflictPrompt(null); }}>合并覆盖</button>
            </div>
          </div>
        </div>
      )}
      {confirmDelete && (
        <div className="modal-mask" onMouseDown={() => setConfirmDelete(null)}>
          <div className="modal" style={{ width: 340 }} onMouseDown={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <span>删除连接</span>
              <button className="modal-close" title="关闭" onClick={() => setConfirmDelete(null)}>
                <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" /></svg>
              </button>
            </div>
            <div className="modal-body" style={{ fontSize: 13, lineHeight: 1.65 }}>
              {confirmDelete.length === 1 ? (
                <>
                  确定删除连接 <b>{confirmDelete[0].ip}</b> 吗？
                </>
              ) : (
                <>
                  确定删除选中的 <b>{confirmDelete.length}</b> 个连接吗？
                </>
              )}
              <br />
              同时会清除本地加密凭据文件中为这些会话保存的密码与私钥口令。
            </div>
            <div className="modal-foot">
              <button className="btn" onClick={() => setConfirmDelete(null)}>
                取消
              </button>
              <button className="btn btn-danger" onClick={() => void handleDelete(confirmDelete)}>
                删除
              </button>
            </div>
          </div>
        </div>
      )}
      {closeConfirmOpen && (
        <div className="modal-mask" onMouseDown={() => setCloseConfirmOpen(false)}>
          <div className="modal" style={{ width: unsavedOnExit.length ? 400 : 340 }} onMouseDown={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <span>退出 IronSSH</span>
              <button className="modal-close" title="关闭" onClick={() => setCloseConfirmOpen(false)}>
                <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" /></svg>
              </button>
            </div>
            <div className="modal-body" style={{ fontSize: 13, lineHeight: 1.65 }}>
              确定要退出 IronSSH 吗？
              <br />
              当前所有 SSH 连接将会断开。
              {unsavedOnExit.length > 0 && (
                <div className="exit-unsaved">
                  <div className="exit-unsaved-title">
                    有 {unsavedOnExit.length} 个在线编辑器存在未保存改动，退出将丢失这些改动：
                  </div>
                  <ul className="exit-unsaved-list">
                    {unsavedOnExit.slice(0, 6).map((e) => (
                      <li key={e.id} title={e.path}>
                        <span className="exit-unsaved-name">{e.fileName}</span>
                        <span className="exit-unsaved-path">{e.path}</span>
                      </li>
                    ))}
                    {unsavedOnExit.length > 6 && <li>等 {unsavedOnExit.length} 个文件</li>}
                  </ul>
                </div>
              )}
            </div>
            <div className="modal-foot">
              <button className="btn" onClick={() => setCloseConfirmOpen(false)}>
                {unsavedOnExit.length ? '返回继续编辑' : '取消'}
              </button>
              <button className="btn btn-danger" onClick={handleConfirmExit}>
                {unsavedOnExit.length ? '仍要退出' : '退出'}
              </button>
            </div>
          </div>
        </div>
      )}
      {passwordPrompt && (
        <LoginPasswordDialog
          key={`${passwordPrompt.sessionId}-${passwordPrompt.message}`}
          label={passwordPrompt.label}
          message={passwordPrompt.message}
          onCancel={() => setPasswordPrompt(null)}
          onSubmit={(pw, remember) => {
            const { retry } = passwordPrompt;
            setPasswordPrompt(null);
            void retry(pw, remember).then((saved) => {
              if (saved) {
                void loadSessions().then(setSessions);
                void triggerAutoSyncOnce();
              }
            });
          }}
        />
      )}
    </div>
  );
}
