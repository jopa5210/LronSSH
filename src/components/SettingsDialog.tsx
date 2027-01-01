import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  DEFAULT_WEBDAV_CONFIG,
  getDownloadDir,
  listKnownHosts,
  pickDownloadDir,
  removeKnownHost,
  setDownloadDir,
  syncNow,
  webdavLoadConfig,
  webdavSaveConfig,
  webdavTestConnection,
} from '../api';
import {
  COLOR_PRESETS,
  FILE_TYPE_COLOR_KEYS,
  FONT_OPTIONS,
  LINKED_DARK_PRESET_ID,
  LINKED_LIGHT_PRESET_ID,
  SETTINGS_GROUPS,
  nextCustomPresetName,
  resolveUiTheme,
  toXtermTheme,
  type AppearanceSettings,
  type ColorPreset,
  type CustomColorPreset,
  type FileTypeColorKey,
  type SettingsGroupId,
  type TerminalColors,
  type UiThemeMode,
} from '../settings';
import type { KnownHostEntry, ServerSettings, WebdavConfig } from '../types';
import { errText } from '../errors';
import { HintTip } from './HintTip';

/** 单行摘要 + 提示图标，悬停图标展示完整说明 */
function FieldHint({ summary, detail }: { summary: string; detail: string }) {
  return (
    <span className="settings-field-hint">
      <span className="settings-field-hint-text">{summary}</span>
      <HintTip text={detail} />
    </span>
  );
}

interface Props {
  serverSettings: ServerSettings;
  appearance: AppearanceSettings;
  /** 打开时默认选中的分组（如从云同步按钮跳转过来） */
  initialGroup?: SettingsGroupId;
  /** 外观项变化时即时应用到终端（不落盘），关闭而未保存时由上层回滚 */
  onPreview: (appearance: AppearanceSettings) => void;
  onSave: (server: ServerSettings, appearance: AppearanceSettings) => void | Promise<void>;
  /** 手动同步后把云端结果刷新到主界面 */
  onSynced: (sessions: import('../types').Session[], folders: import('../types').Folder[]) => void;
  onClose: () => void;
}

/** 全局快捷键一览（与 App.tsx 的全局监听保持一致；任意弹窗打开时停用） */
const SHORTCUT_GLOBAL: { keys: string[]; desc: string }[] = [
  { keys: ['Ctrl', 'Tab'], desc: '切换到下一个标签' },
  { keys: ['Ctrl', 'Shift', 'Tab'], desc: '切换到上一个标签' },
  { keys: ['Alt', '1~9'], desc: '直达第 1~9 个标签' },
  { keys: ['Ctrl', 'Shift', 'T'], desc: '打开「选择终端」' },
  { keys: ['Ctrl', 'Shift', 'W'], desc: '关闭当前标签' },
  { keys: ['Ctrl', 'Shift', 'S'], desc: '打开设置' },
];

/** SFTP 文件管理快捷键（与 SftpPane.tsx 保持一致） */
const SHORTCUT_SFTP: { keys: string[]; desc: string }[] = [
  { keys: ['Alt', '↑'], desc: 'SFTP 返回历史上一级' },
  { keys: ['Alt', '↓'], desc: 'SFTP 前进历史下一级' },
  { keys: ['Ctrl', '点击'], desc: 'SFTP 列表加选 / 减选（多选）' },
  { keys: ['Shift', '点击'], desc: 'SFTP 列表范围选' },
  { keys: ['Ctrl', 'A'], desc: '全选当前目录文件' },
  { keys: ['F2'], desc: '就地重命名选中文件 / 目录' },
  { keys: ['F5'], desc: '刷新当前目录' },
];

/** 在线文本编辑器快捷键（与 FileEditor.tsx 保持一致） */
const SHORTCUT_EDITOR: { keys: string[]; desc: string }[] = [
  { keys: ['Ctrl', 'F'], desc: '唤出查找栏' },
  { keys: ['Ctrl', 'H'], desc: '唤出查找替换栏' },
  { keys: ['F3'], desc: '跳到下一个匹配' },
  { keys: ['Ctrl', 'S'], desc: '保存并写回远端' },
  { keys: ['Alt', 'Enter'], desc: '最大化 / 还原编辑器' },
  { keys: ['Esc'], desc: '收起查找栏 / 关闭编辑器' },
];

/** 「选择终端」弹窗内快捷键（与 SessionPicker.tsx 保持一致） */
const SHORTCUT_PICKER: { keys: string[]; desc: string }[] = [
  { keys: ['双击'], desc: '连接选中的会话' },
  { keys: ['Enter'], desc: '连接选中的会话' },
  { keys: ['单击'], desc: '仅选中会话' },
  { keys: ['Ctrl', 'F'], desc: '聚焦搜索框' },
  { keys: ['Esc'], desc: '关闭弹窗（编辑中仅取消编辑）' },
  { keys: ['Ctrl', 'C'], desc: '复制选中配置' },
  { keys: ['Ctrl', 'X'], desc: '剪切选中配置' },
  { keys: ['Ctrl', 'V'], desc: '粘贴配置到当前目录' },
];

const CORE_COLOR_FIELDS: { key: keyof TerminalColors; label: string }[] = [
  { key: 'background', label: '背景' },
  { key: 'foreground', label: '前景' },
  { key: 'cursor', label: '光标' },
  { key: 'selectionBackground', label: '选中' },
];

/**
 * 文件类型颜色微调 → 对应 xterm ANSI bright 色板槽位。
 * 客户端注入的 LS_COLORS 用 `01;3x`（粗体 + 普通色），xterm 会把粗体映射到 bright 高亮色：
 *   di=01;34 目录 → brightBlue；ex/*.sh/*.py=01;32 可执行 → brightGreen；
 *   *.tar/*.zip/*.gz...=01;31 压缩包 → brightRed；*.js/*.ts/*.json/*.conf/*.yml...=01;33 配置/代码 → brightYellow；
 *   *.sql/*.png/*.jpg/*.pdf=01;35 图片/文档 → brightMagenta；ln/*.md=01;36 链接 → brightCyan。
 * 普通文件（rs=0）使用前景色；改这些色板槽同时也会影响其他 ANSI 高亮输出。
 */
const FILE_TYPE_COLOR_FIELDS: { key: keyof TerminalColors; label: string }[] = [
  { key: 'brightBlue', label: '文件夹' },
  { key: 'brightGreen', label: '可执行 / 脚本' },
  { key: 'brightRed', label: '压缩包' },
  { key: 'brightYellow', label: '配置 / 代码' },
  { key: 'brightMagenta', label: '图片 / 文档' },
  { key: 'brightCyan', label: '链接 / 标记' },
];

/**
 * 用当前色板渲染一段带 ANSI 效果的终端示例，所见即所得。
 * 覆盖 6 类文件类型，与「文件类型颜色」微调一一对应；颜色取 bright 系列以模拟粗体→高亮映射，
 * 普通文件（rs=0）不着色，与真实终端 ls 输出一致。
 */
function TerminalPreview({ c }: { c: TerminalColors }) {
  const row = (perm: string, color: string | undefined, name: string) => (
    <div>
      <span style={{ color }}>{perm}</span>  root root  <span style={{ color }}>{name}</span>
    </div>
  );
  return (
    <div
      className="settings-term-preview"
      style={{ background: c.background, color: c.foreground }}
    >
      <div>
        <span style={{ color: c.foreground, opacity: 0.65 }}>root@debian:~#</span> ls -la
      </div>
      {row('drwxr-xr-x', c.brightBlue, 'app/')}
      {row('-rwxr-xr-x', c.brightGreen, 'install_host_dependencies.sh')}
      {row('-rw-r--r--', undefined, 'config.yml')}
      {row('-rw-r--r--', c.brightRed, 'data.tar.gz')}
      {row('-rw-r--r--', c.brightYellow, 'src/api.ts')}
      {row('-rw-r--r--', c.brightMagenta, 'logo.png')}
      {row('lrwxrwxrwx', c.brightCyan, 'latest -> app/')}
      <div>
        <span
          style={{
            background: c.selectionBackground,
            color: toXtermTheme(c).selectionForeground ?? c.foreground,
            padding: '0 3px',
          }}
        >
          选中文本示例
        </span>
      </div>
      <div>
        <span className="settings-term-cursor" style={{ background: c.cursor }} />
      </div>
    </div>
  );
}

/** 自绘下拉：弹出层挂到 body，避免被设置弹窗的 overflow 裁切 */
function SettingsSelect({
  value,
  options,
  onChange,
}: {
  value: string;
  options: { value: string; label: string }[];
  onChange: (value: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number; width: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const current = options.find((o) => o.value === value);

  const toggle = () => {
    if (open) {
      setOpen(false);
      return;
    }
    const r = triggerRef.current?.getBoundingClientRect();
    if (!r) return;
    const rowH = 32;
    const menuHeight = options.length * rowH + 8;
    // 按最长选项测量宽度，避免「IP · 网卡名」这类长标签换行；右边缘与触发器对齐
    let widest = 0;
    const ctx = document.createElement('canvas').getContext('2d');
    if (ctx) {
      const cs = getComputedStyle(triggerRef.current!);
      ctx.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
      widest = Math.ceil(Math.max(...options.map((o) => ctx.measureText(o.label).width)));
    }
    if (!widest) widest = Math.max(...options.map((o) => o.label.length)) * 8;
    const width = Math.min(320, Math.max(r.width, widest + 46));
    const left = Math.max(12, Math.min(r.right - width, window.innerWidth - width - 12));
    const dropUp = r.bottom + menuHeight > window.innerHeight - 12 && r.top > menuHeight + 12;
    setPos({
      left,
      top: dropUp ? r.top - menuHeight - 4 : r.bottom + 4,
      width,
    });
    setOpen(true);
  };

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!triggerRef.current?.contains(t) && !menuRef.current?.contains(t)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    const onViewportChange = () => setOpen(false);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', onViewportChange);
    window.addEventListener('scroll', onViewportChange, true);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onViewportChange);
      window.removeEventListener('scroll', onViewportChange, true);
    };
  }, [open]);

  return (
    <div className="settings-select">
      <button
        ref={triggerRef}
        type="button"
        className={`settings-select-trigger ${open ? 'open' : ''}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={toggle}
      >
        <span className="settings-select-value">{current?.label ?? value}</span>
        <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M4 6l4 4 4-4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {open &&
        pos &&
        createPortal(
          <div
            ref={menuRef}
            className="settings-select-menu"
            role="listbox"
            style={{ left: pos.left, top: pos.top, width: pos.width }}
          >
            {options.map((o) => (
              <button
                type="button"
                key={o.value}
                role="option"
                aria-selected={o.value === value}
                className={`settings-select-option ${o.value === value ? 'selected' : ''}`}
                onClick={() => {
                  onChange(o.value);
                  setOpen(false);
                }}
              >
                <span>{o.label}</span>
                {o.value === value && <span className="settings-select-tick">✓</span>}
              </button>
            ))}
          </div>,
          document.body,
        )}
    </div>
  );
}

/** 迷你窗口预览：标题栏 + 侧栏 + 内容示意线，与实际窗口结构一致 */
function ThemeMiniWindow({ mode }: { mode: UiThemeMode }) {
  const pane = (tone: 'light' | 'dark', compact = false) => (
    <div className={`mini-pane mw-${tone}`}>
      <div className="mini-title">
        <i /><i /><i />
      </div>
      <div className="mini-body">
        <div className="mini-side">
          <span className={`mini-bar w${compact ? '80' : '60'} hi`} />
          <span className="mini-bar w80" />
          {!compact && <span className="mini-bar w60" />}
        </div>
        <div className="mini-main">
          <span className="mini-bar w80" />
          <span className="mini-bar w60" />
          {!compact && <span className="mini-bar w80" />}
          <span className="mini-btn" />
        </div>
      </div>
    </div>
  );
  return (
    <div className={`mini-window ${mode === 'system' ? 'system' : `mw-${mode}`}`}>
      {mode === 'system' ? (
        <>
          {pane('light', true)}
          {pane('dark', true)}
        </>
      ) : (
        pane(mode)
      )}
    </div>
  );
}

/** 界面主题三选卡片 */
const UI_THEME_OPTIONS: { id: UiThemeMode; name: string; desc: string }[] = [
  { id: 'light', name: '浅色', desc: '明亮界面' },
  { id: 'dark', name: '深色', desc: '暗色界面' },
  { id: 'system', name: '跟随系统', desc: '随系统自动切换' },
];

export function SettingsDialog({ serverSettings, appearance, initialGroup = 'appearance', onPreview, onSave, onSynced, onClose }: Props) {
  const [group, setGroup] = useState<SettingsGroupId>(initialGroup);
  const [server, setServer] = useState<ServerSettings>({ ...serverSettings });
  const [appear, setAppear] = useState<AppearanceSettings>({
    ...appearance,
    colors: { ...appearance.colors },
  });
  const [downloadDir, setDownloadDirState] = useState('');
  const [knownHosts, setKnownHosts] = useState<KnownHostEntry[]>([]);
  const [hostsLoaded, setHostsLoaded] = useState(false);
  const [webdavCfg, setWebdavCfg] = useState(DEFAULT_WEBDAV_CONFIG);
  const [webdavLoaded, setWebdavLoaded] = useState(false);
  const [webdavBusy, setWebdavBusy] = useState(false);
  const [notice, setNotice] = useState('');
  /** 自定义配色就地改名：正在改名的卡片 id 与输入值 */
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');

  /** 外观项每次调整都即时反映到真实终端；保存由 onSave 负责落盘，未保存由上层回滚 */
  useEffect(() => {
    onPreview(appear);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [appear]);

  useEffect(() => {
    let alive = true;
    getDownloadDir().then((d) => {
      if (alive) setDownloadDirState(d);
    });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (group !== 'security' || hostsLoaded) return;
    let alive = true;
    listKnownHosts().then((list) => {
      if (alive) {
        setKnownHosts(list);
        setHostsLoaded(true);
      }
    });
    return () => {
      alive = false;
    };
  }, [group, hostsLoaded]);

  useEffect(() => {
    if (group !== 'sync' || webdavLoaded) return;
    let alive = true;
    webdavLoadConfig().then((cfg) => {
      if (alive) {
        setWebdavCfg(cfg);
        setWebdavLoaded(true);
      }
    });
    return () => {
      alive = false;
    };
  }, [group, webdavLoaded]);

  const flash = (msg: string) => {
    setNotice(msg);
    setTimeout(() => setNotice((cur) => (cur === msg ? '' : cur)), 4000);
  };

  const patchServer = <K extends keyof ServerSettings>(key: K, value: ServerSettings[K]) => {
    setServer((prev) => ({ ...prev, [key]: value }));
  };

  const patchAppear = <K extends keyof AppearanceSettings>(key: K, value: AppearanceSettings[K]) => {
    setAppear((prev) => ({ ...prev, [key]: value }));
  };

  const customPresets = appear.customPresets ?? [];
  const allPresets: ColorPreset[] = [...COLOR_PRESETS, ...customPresets];

  const applyPreset = (id: string) => {
    const preset = allPresets.find((p) => p.id === id);
    if (!preset) return;
    // 文件类型颜色是独立的用户自定义覆盖，切换预设时保留，不逐项重置
    setAppear((prev) => ({
      ...prev,
      themeId: id,
      baseThemeId: undefined,
      colors: { ...preset.colors, ...(prev.fileColors ?? {}) },
    }));
  };

  const changeUiTheme = (mode: UiThemeMode) => {
    const dark = resolveUiTheme(mode) === 'dark';
    setAppear((prev) => {
      // 终端预设仍是默认浅色青绿 / 深色青绿时随界面主题联动；选了 Cobalt Neon / 自定义 / 微调过则保持
      if (prev.themeId !== LINKED_LIGHT_PRESET_ID && prev.themeId !== LINKED_DARK_PRESET_ID) {
        return { ...prev, uiTheme: mode };
      }
      const themeId = dark ? LINKED_DARK_PRESET_ID : LINKED_LIGHT_PRESET_ID;
      const preset = COLOR_PRESETS.find((p) => p.id === themeId)!;
      return {
        ...prev,
        uiTheme: mode,
        themeId,
        baseThemeId: undefined,
        colors: { ...preset.colors, ...(prev.fileColors ?? {}) },
      };
    });
  };

  const patchColor = (key: keyof TerminalColors, value: string) => {
    const isFileType = (FILE_TYPE_COLOR_KEYS as readonly string[]).includes(key);
    setAppear((prev) => {
      const ownCustom = (prev.customPresets ?? []).find((p) => p.id === prev.themeId);
      if (isFileType) {
        // 文件类型颜色全局共享；若正选中自定义配色，同步写入该配色以保存完整快照
        return {
          ...prev,
          colors: { ...prev.colors, [key]: value },
          fileColors: { ...(prev.fileColors ?? {}), [key as FileTypeColorKey]: value },
          customPresets: ownCustom
            ? (prev.customPresets ?? []).map((p) =>
                p.id === ownCustom.id ? { ...p, colors: { ...p.colors, [key]: value } } : p,
              )
            : prev.customPresets,
        };
      }
      if (ownCustom) {
        // 选中自定义配色：微调直接写入该配色并保存
        return {
          ...prev,
          colors: { ...prev.colors, [key]: value },
          customPresets: (prev.customPresets ?? []).map((p) =>
            p.id === ownCustom.id ? { ...p, colors: { ...p.colors, [key]: value } } : p,
          ),
        };
      }
      // 内置预设（含 Cobalt Neon）：临时微调，不污染预设
      return {
        ...prev,
        themeId: 'custom',
        baseThemeId: prev.themeId === 'custom' ? prev.baseThemeId : prev.themeId,
        colors: { ...prev.colors, [key]: value },
      };
    });
  };

  /** 无弹窗新增：复制当前生效配色、自动选中并进入就地改名 */
  const addCustomPreset = () => {
    const id = `custom-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const name = nextCustomPresetName(customPresets);
    const item: CustomColorPreset = { id, name, colors: { ...appear.colors } };
    setAppear((prev) => ({
      ...prev,
      themeId: id,
      baseThemeId: undefined,
      customPresets: [...(prev.customPresets ?? []), item],
    }));
    setRenamingId(id);
    setRenameValue(name);
  };

  const startRename = (preset: CustomColorPreset) => {
    setRenamingId(preset.id);
    setRenameValue(preset.name);
  };

  const commitRename = (save: boolean) => {
    if (!renamingId) return;
    const id = renamingId;
    const value = renameValue.trim().slice(0, 16);
    const taken = allPresets.some((p) => p.id !== id && p.name === value);
    if (save && value && !taken) {
      setAppear((prev) => ({
        ...prev,
        customPresets: (prev.customPresets ?? []).map((p) => (p.id === id ? { ...p, name: value } : p)),
      }));
    }
    setRenamingId(null);
  };

  const deleteCustomPreset = (id: string) => {
    const preset = customPresets.find((p) => p.id === id);
    if (!preset) return;
    if (!window.confirm(`删除自定义配色「${preset.name}」？`)) return;
    if (renamingId === id) {
      setRenamingId(null);
      setRenameValue('');
    }
    setAppear((prev) => {
      const list = (prev.customPresets ?? []).filter((p) => p.id !== id);
      if (prev.themeId !== id) return { ...prev, customPresets: list };
      // 删掉当前选中配色后回退到与界面主题对应的内置预设
      const linked = resolveUiTheme(prev.uiTheme) === 'dark' ? LINKED_DARK_PRESET_ID : LINKED_LIGHT_PRESET_ID;
      const fallback = COLOR_PRESETS.find((p) => p.id === linked)!;
      return {
        ...prev,
        themeId: linked,
        baseThemeId: undefined,
        colors: { ...fallback.colors, ...(prev.fileColors ?? {}) },
        customPresets: list,
      };
    });
  };

  const changeDownloadDir = async () => {
    const picked = await pickDownloadDir();
    if (!picked) return;
    try {
      await setDownloadDir(picked);
      setDownloadDirState(picked);
      flash('已修改下载目录');
    } catch (e) {
      flash(`修改失败：${errText(e)}`);
    }
  };

  const deleteHost = async (hostKey: string) => {
    try {
      await removeKnownHost(hostKey);
      setKnownHosts((prev) => prev.filter(([k]) => k !== hostKey));
      flash('已删除信任记录');
    } catch (e) {
      flash(`删除失败：${errText(e)}`);
    }
  };

  /** WebDAV 配置即时落盘，让自动同步立刻按新配置运行 */
  const patchWebdav = <K extends keyof typeof webdavCfg>(key: K, value: (typeof webdavCfg)[K]) => {
    const next = { ...webdavCfg, [key]: value };
    setWebdavCfg(next);
    webdavSaveConfig(next).catch((e) => flash(`保存同步配置失败：${errText(e)}`));
  };

  const testWebdav = async () => {
    setWebdavBusy(true);
    try {
      const msg = await webdavTestConnection(webdavCfg);
      flash(msg);
    } catch (e) {
      flash(`测试失败：${errText(e)}`);
    } finally {
      setWebdavBusy(false);
    }
  };

  const syncWebdavNow = async () => {
    setWebdavBusy(true);
    try {
      const res = await syncNow();
      if (!res) return;
      if (res.status !== 'conflict' && res.changed) onSynced(res.sessions, res.folders);
      flash(res.message);
    } catch (e) {
      flash(`同步失败：${errText(e)}`);
    } finally {
      setWebdavBusy(false);
    }
  };

  const activeGroup = SETTINGS_GROUPS.find((g) => g.id === group)!;

  return (
    <div className="modal-mask">
      <div className="modal settings-modal">
        <div className="modal-head">
          <span>设置</span>
          <button
            className="modal-close"
            title="关闭（放弃未保存的更改）"
            onClick={onClose}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
            </svg>
          </button>
        </div>

        <div className="settings-body">
          <nav className="settings-nav">
            {SETTINGS_GROUPS.map((g) => (
              <button
                key={g.id}
                className={`settings-nav-item ${g.id === group ? 'active' : ''}`}
                onClick={() => setGroup(g.id)}
              >
                {g.label}
              </button>
            ))}
          </nav>

          <div className="settings-content">
            <div className="settings-group-head">
              <div className="settings-group-title">{activeGroup.label}</div>
              <div className="settings-group-sub">{activeGroup.subtitle} · {activeGroup.effect}</div>
            </div>

            {group === 'connection' && (
              <div className="settings-fields">
                <label className="settings-field">
                  <div className="settings-field-main">
                    <span className="settings-field-label">保活心跳</span>
                    <span className="settings-field-hint">空闲时发送心跳，防止长时间挂机被网络断开；0 为关闭</span>
                  </div>
                  <div className="settings-field-ctrl">
                    <input
                      type="number"
                      min={0}
                      max={300}
                      value={server.keepalive}
                      onChange={(e) => patchServer('keepalive', Math.max(0, Math.min(300, Number(e.target.value) || 0)))}
                    />
                    <span className="settings-unit">秒</span>
                  </div>
                </label>

                <label className="settings-field">
                  <div className="settings-field-main">
                    <span className="settings-field-label">连接超时</span>
                    <span className="settings-field-hint">超过该时间仍未建立连接则放弃</span>
                  </div>
                  <div className="settings-field-ctrl">
                    <input
                      type="number"
                      min={1}
                      max={120}
                      value={server.connectTimeout}
                      onChange={(e) => patchServer('connectTimeout', Math.max(1, Math.min(120, Number(e.target.value) || 15)))}
                    />
                    <span className="settings-unit">秒</span>
                  </div>
                </label>

                <label className="settings-field">
                  <div className="settings-field-main">
                    <span className="settings-field-label">断线自动重连</span>
                    <span className="settings-field-hint">连接意外断开时自动重连（也可随时右键标签手动重连）</span>
                  </div>
                  <input
                    type="checkbox"
                    checked={server.autoReconnect}
                    onChange={(e) => patchServer('autoReconnect', e.target.checked)}
                  />
                </label>
              </div>
            )}

            {group === 'transfer' && (
              <div className="settings-fields">
                <div className="settings-field">
                  <div className="settings-field-main">
                    <span className="settings-field-label">同名文件冲突</span>
                    <span className="settings-field-hint">上传或下载遇到同名文件时如何处理</span>
                  </div>
                  <SettingsSelect
                    value={server.conflict}
                    options={[
                      { value: 'overwrite', label: '直接覆盖' },
                      { value: 'skip', label: '跳过' },
                      { value: 'ask', label: '每次询问' },
                    ]}
                    onChange={(v) => patchServer('conflict', v as ServerSettings['conflict'])}
                  />
                </div>

                <div className="settings-field">
                  <div className="settings-field-main">
                    <span className="settings-field-label">默认下载目录</span>
                    <span className="settings-field-hint">
                      <span className="settings-field-hint-text">{downloadDir || '系统下载目录'}</span>
                      <HintTip text={downloadDir ? `完整路径：${downloadDir}` : '当前使用系统默认下载目录，可点击右侧「修改」指定目录'} />
                    </span>
                  </div>
                  <button className="btn" onClick={() => void changeDownloadDir()}>修改</button>
                </div>

                <label className="settings-field">
                  <div className="settings-field-main">
                    <span className="settings-field-label">显示隐藏文件</span>
                    <span className="settings-field-hint">SFTP 列表中显示以「.」开头的文件</span>
                  </div>
                  <input
                    type="checkbox"
                    checked={server.showHidden}
                    onChange={(e) => patchServer('showHidden', e.target.checked)}
                  />
                </label>
              </div>
            )}

            {group === 'terminal' && (
              <div className="settings-fields">
                <label className="settings-field">
                  <div className="settings-field-main">
                    <span className="settings-field-label">回滚行数</span>
                    <span className="settings-field-hint">终端保留的历史输出行数，越大越占内存</span>
                  </div>
                  <div className="settings-field-ctrl">
                    <input
                      type="number"
                      min={100}
                      max={50000}
                      step={500}
                      value={server.scrollback}
                      onChange={(e) => patchServer('scrollback', Math.max(100, Math.min(50000, Number(e.target.value) || 5000)))}
                    />
                    <span className="settings-unit">行</span>
                  </div>
                </label>

                <label className="settings-field">
                  <div className="settings-field-main">
                    <span className="settings-field-label">左键选中即复制 / 右键粘贴</span>
                    <FieldHint
                      summary="X11 / PuTTY 风格鼠标复制粘贴"
                      detail="鼠标拖选文字自动复制到剪贴板，在终端点右键直接粘贴（关闭后仍可用 Ctrl+Shift+C / Ctrl+V）"
                    />
                  </div>
                  <input
                    type="checkbox"
                    checked={server.terminalMouseCopyPaste}
                    onChange={(e) => patchServer('terminalMouseCopyPaste', e.target.checked)}
                  />
                </label>
              </div>
            )}

            {group === 'security' && (
              <div className="settings-security">
                <p className="settings-hint-block">
                  已信任的主机密钥保存在本地 known_hosts 中。若某主机密钥变更，连接时会自动告警以防中间人攻击。删除某条记录后，下次连接该主机会重新要求确认指纹。
                </p>
                {knownHosts.length === 0 ? (
                  <div className="settings-empty">暂无已信任的主机密钥</div>
                ) : (
                  <div className="settings-host-list">
                    {knownHosts.map(([hostKey, pubkeyLine]) => {
                      const algo = pubkeyLine.split(' ')[0] || '';
                      return (
                        <div className="settings-host-row" key={hostKey}>
                          <div className="settings-host-info">
                            <span className="settings-host-key" title={hostKey}>{hostKey}</span>
                            <span className="settings-host-algo">{algo}</span>
                          </div>
                          <button
                            className="settings-host-del"
                            title="删除信任记录"
                            onClick={() => void deleteHost(hostKey)}
                          >
                            删除
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {group === 'sync' && (
              <div className="settings-fields">
                <p className="settings-hint-block">
                  通过 WebDAV 在多台设备间自动同步<b>会话列表、分组与加密凭据</b>。密码、私钥口令与 WebDAV 应用密码均以 AES-256-GCM 密文上传，另一台机器同步后直接可用。两端同时修改同一条时暂停同步，由你逐条选择保留哪一方。
                </p>

                <label className="settings-field">
                  <div className="settings-field-main">
                    <span className="settings-field-label">启用云同步</span>
                    <span className="settings-field-hint">开启后本地改动自动推送，并按间隔检查云端更新</span>
                  </div>
                  <input
                    type="checkbox"
                    checked={webdavCfg.enabled}
                    onChange={(e) => patchWebdav('enabled', e.target.checked)}
                  />
                </label>

                <label className="settings-field">
                  <div className="settings-field-main">
                    <span className="settings-field-label">同步文件地址</span>
                    <FieldHint
                      summary="填具体文件 URL，不要填目录根地址"
                      detail="填具体文件 URL，不要填 /dav/ 目录根地址（坚果云示例：https://dav.jianguoyun.com/dav/IronSSH/sync.json）"
                    />
                  </div>
                  <input
                    type="text"
                    className="settings-webdav-url"
                    placeholder="https://dav.example.com/iron-ssh/sync.json"
                    value={webdavCfg.url}
                    onChange={(e) => patchWebdav('url', e.target.value)}
                  />
                </label>

                <label className="settings-field">
                  <div className="settings-field-main">
                    <span className="settings-field-label">用户名</span>
                    <span className="settings-field-hint">留空表示不需要认证；部分网盘需使用应用专用密码</span>
                  </div>
                  <input
                    type="text"
                    value={webdavCfg.username}
                    onChange={(e) => patchWebdav('username', e.target.value)}
                  />
                </label>

                <label className="settings-field">
                  <div className="settings-field-main">
                    <span className="settings-field-label">密码</span>
                    <FieldHint
                      summary="加密保存在本机凭据库"
                      detail="仅保存在本机加密凭据库，不写入明文配置；坚果云需填「应用密码」而非登录密码"
                    />
                  </div>
                  <input
                    type="password"
                    value={webdavCfg.password}
                    onChange={(e) => patchWebdav('password', e.target.value)}
                  />
                </label>

                <label className="settings-field">
                  <div className="settings-field-main">
                    <span className="settings-field-label">自动双向同步</span>
                    <span className="settings-field-hint">关闭时只在点击下方「立即同步」时同步一次</span>
                  </div>
                  <input
                    type="checkbox"
                    checked={webdavCfg.autoSync}
                    onChange={(e) => patchWebdav('autoSync', e.target.checked)}
                  />
                </label>

                <label className="settings-field">
                  <div className="settings-field-main">
                    <span className="settings-field-label">检查间隔</span>
                    <span className="settings-field-hint">自动同步时轮询云端更新的频率</span>
                  </div>
                  <div className="settings-field-ctrl">
                    <input
                      type="number"
                      min={10}
                      max={3600}
                      value={webdavCfg.intervalSecs}
                      onChange={(e) => patchWebdav('intervalSecs', Math.max(10, Math.min(3600, Number(e.target.value) || 60)))}
                    />
                    <span className="settings-unit">秒</span>
                  </div>
                </label>

                <div className="settings-field">
                  <div className="settings-field-main">
                    <span className="settings-field-label">同步冲突</span>
                    <span className="settings-field-hint">两端同时修改同一条会话、分组或凭据时如何处理</span>
                  </div>
                  <SettingsSelect
                    value={webdavCfg.conflictPolicy}
                    options={[
                      { value: 'ask', label: '人工裁决（推荐）' },
                      { value: 'autoCopy', label: '自动保留冲突副本' },
                    ]}
                    onChange={(v) => patchWebdav('conflictPolicy', v as WebdavConfig['conflictPolicy'])}
                  />
                </div>

                <div className="settings-field">
                  <div className="settings-field-main">
                    <span className="settings-field-label">连接与同步</span>
                    <span className="settings-field-hint">先测试连通性，再立即执行一次同步</span>
                  </div>
                  <div className="settings-webdav-actions">
                    <button className="btn" disabled={webdavBusy} onClick={() => void testWebdav()}>测试连接</button>
                    <button className="btn btn-primary" disabled={webdavBusy} onClick={() => void syncWebdavNow()}>立即同步</button>
                  </div>
                </div>
              </div>
            )}

            {group === 'appearance' && (
              <div className="settings-appearance">
                <div className="settings-block-label">界面主题</div>
                <div className="settings-theme-grid">
                  {UI_THEME_OPTIONS.map((opt) => (
                    <button
                      key={opt.id}
                      className={`settings-theme-card ${appear.uiTheme === opt.id ? 'active' : ''}`}
                      onClick={() => changeUiTheme(opt.id)}
                    >
                      <span className="settings-theme-check" aria-hidden="true">✓</span>
                      <ThemeMiniWindow mode={opt.id} />
                      <span className="settings-theme-meta">
                        <span className="settings-theme-name">{opt.name}</span>
                        <span className="settings-theme-desc">{opt.desc}</span>
                      </span>
                    </button>
                  ))}
                </div>
                <div className="settings-block-label">字体与光标</div>
                <div className="settings-fields">
                  <label className="settings-field">
                    <div className="settings-field-main">
                      <span className="settings-field-label">字号</span>
                    </div>
                    <div className="settings-field-ctrl">
                      <input
                        type="number"
                        min={10}
                        max={24}
                        value={appear.fontSize}
                        onChange={(e) => patchAppear('fontSize', Math.max(10, Math.min(24, Number(e.target.value) || 13)))}
                      />
                      <span className="settings-unit">px</span>
                    </div>
                  </label>

                  <div className="settings-field">
                    <div className="settings-field-main">
                      <span className="settings-field-label">字体</span>
                    </div>
                    <SettingsSelect
                      value={appear.fontFamily}
                      options={FONT_OPTIONS}
                      onChange={(v) => patchAppear('fontFamily', v)}
                    />
                  </div>

                  <div className="settings-field">
                    <div className="settings-field-main">
                      <span className="settings-field-label">光标样式</span>
                    </div>
                    <SettingsSelect
                      value={appear.cursorStyle}
                      options={[
                        { value: 'block', label: '方块' },
                        { value: 'bar', label: '竖线' },
                        { value: 'underline', label: '下划线' },
                      ]}
                      onChange={(v) => patchAppear('cursorStyle', v as AppearanceSettings['cursorStyle'])}
                    />
                  </div>

                  <label className="settings-field">
                    <div className="settings-field-main">
                      <span className="settings-field-label">光标闪烁</span>
                    </div>
                    <input
                      type="checkbox"
                      checked={appear.cursorBlink}
                      onChange={(e) => patchAppear('cursorBlink', e.target.checked)}
                    />
                  </label>
                </div>

                <div className="settings-block-label">终端配色</div>
                <div className="settings-preset-grid">
                  {allPresets.map((preset) => {
                    const isCustom = customPresets.some((c) => c.id === preset.id);
                    const active = appear.themeId === 'custom'
                      ? appear.baseThemeId === preset.id
                      : appear.themeId === preset.id;
                    const swatch = active ? appear.colors : { ...preset.colors, ...(appear.fileColors ?? {}) };
                    return (
                      <div
                        key={preset.id}
                        className={`settings-preset ${active ? 'active' : ''}`}
                        role="button"
                        tabIndex={0}
                        onClick={() => applyPreset(preset.id)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); applyPreset(preset.id); }
                        }}
                      >
                        {isCustom && (
                          <button
                            type="button"
                            className="settings-preset-del"
                            title="删除配色"
                            onClick={(e) => { e.stopPropagation(); deleteCustomPreset(preset.id); }}
                          >
                            ×
                          </button>
                        )}
                        <span
                          className="settings-preset-swatch"
                          style={{ background: swatch.background, color: swatch.foreground }}
                        >
                          {/* dir 跟随「文件类型颜色 → 文件夹」当前配置（brightBlue，LS_COLORS 粗体映射），与实时预览和真实终端一致 */}
                          <span style={{ color: appear.colors.brightBlue }}>dir</span>{' '}
                          <span style={{ color: swatch.brightGreen }}>ok</span>{' '}
                          <span style={{ color: swatch.brightRed }}>err</span>
                          <span className="settings-preset-cursor" style={{ background: swatch.cursor }} />
                        </span>
                        <span className="settings-preset-name-row">
                          {renamingId === preset.id ? (
                            <input
                              className="settings-preset-name-input"
                              value={renameValue}
                              maxLength={16}
                              autoFocus
                              onFocus={(e) => e.target.select()}
                              onClick={(e) => e.stopPropagation()}
                              onChange={(e) => setRenameValue(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') { e.preventDefault(); commitRename(true); }
                                if (e.key === 'Escape') { e.preventDefault(); commitRename(false); }
                              }}
                              onBlur={() => commitRename(true)}
                            />
                          ) : (
                            <span
                              className={`settings-preset-name ${isCustom ? 'editable' : ''}`}
                              title={isCustom ? '点名称可改名' : undefined}
                              onClick={(e) => {
                                if (!isCustom) return;
                                e.stopPropagation();
                                applyPreset(preset.id);
                                startRename(preset);
                              }}
                            >
                              {preset.name}
                            </span>
                          )}
                        </span>
                      </div>
                    );
                  })}
                  <button type="button" className="settings-preset-add" onClick={addCustomPreset}>
                    <span className="settings-preset-add-plus">＋</span>
                    <span>添加自定义配色</span>
                  </button>
                </div>

                <div className="settings-block-label">自定义微调</div>
                <div className="settings-color-fields">
                  {CORE_COLOR_FIELDS.map((f) => (
                    <label className="settings-color-field" key={f.key}>
                      <input
                        type="color"
                        value={appear.colors[f.key]}
                        onChange={(e) => patchColor(f.key, e.target.value)}
                      />
                      <span>{f.label}</span>
                    </label>
                  ))}
                </div>

                <div className="settings-block-label">文件类型颜色</div>
                <div className="settings-hint-block">自定义 ls 输出中各类文件的颜色，改完即时生效；切换上方终端配色预设时保留</div>
                <div className="settings-color-fields">
                  {FILE_TYPE_COLOR_FIELDS.map((f) => (
                    <label className="settings-color-field" key={f.key}>
                      <input
                        type="color"
                        value={appear.colors[f.key]}
                        onChange={(e) => patchColor(f.key, e.target.value)}
                      />
                      <span>{f.label}</span>
                    </label>
                  ))}
                </div>

                <div className="settings-block-label">实时预览</div>
                <TerminalPreview c={appear.colors} />
              </div>
            )}

            {group === 'shortcuts' && (
              <div className="settings-shortcuts">
                <p className="settings-hint-block">
                  全局快捷键统一采用 <b>Ctrl+Shift+</b> 与 <b>Alt+</b> 组合，避开终端里 shell 常用的 Ctrl+C / Ctrl+W / Ctrl+R 等按键，保证它们能完整透传给远端；任意弹窗打开时全局快捷键自动停用，交由弹窗自身处理。
                </p>

                <div className="settings-block-label">全局</div>
                <div className="settings-shortcut-list">
                  {SHORTCUT_GLOBAL.map((s) => (
                    <div className="settings-shortcut-row" key={s.desc}>
                      <span className="settings-shortcut-desc">{s.desc}</span>
                      <span className="settings-shortcut-keys">
                        {s.keys.map((k, i) => (
                          <span className="settings-shortcut-key" key={i}>
                            {i > 0 && <span className="settings-shortcut-plus">+</span>}
                            <kbd className="settings-kbd">{k}</kbd>
                          </span>
                        ))}
                      </span>
                    </div>
                  ))}
                </div>

                <div className="settings-block-label">SFTP 文件管理</div>
                <div className="settings-shortcut-list">
                  {SHORTCUT_SFTP.map((s) => (
                    <div className="settings-shortcut-row" key={s.desc}>
                      <span className="settings-shortcut-desc">{s.desc}</span>
                      <span className="settings-shortcut-keys">
                        {s.keys.map((k, i) => (
                          <span className="settings-shortcut-key" key={i}>
                            {i > 0 && <span className="settings-shortcut-plus">+</span>}
                            <kbd className="settings-kbd">{k}</kbd>
                          </span>
                        ))}
                      </span>
                    </div>
                  ))}
                </div>

                <div className="settings-block-label">在线文本编辑器</div>
                <div className="settings-shortcut-list">
                  {SHORTCUT_EDITOR.map((s) => (
                    <div className="settings-shortcut-row" key={s.desc}>
                      <span className="settings-shortcut-desc">{s.desc}</span>
                      <span className="settings-shortcut-keys">
                        {s.keys.map((k, i) => (
                          <span className="settings-shortcut-key" key={i}>
                            {i > 0 && <span className="settings-shortcut-plus">+</span>}
                            <kbd className="settings-kbd">{k}</kbd>
                          </span>
                        ))}
                      </span>
                    </div>
                  ))}
                </div>

                <div className="settings-block-label">选择终端弹窗</div>
                <div className="settings-shortcut-list">
                  {SHORTCUT_PICKER.map((s) => (
                    <div className="settings-shortcut-row" key={s.desc}>
                      <span className="settings-shortcut-desc">{s.desc}</span>
                      <span className="settings-shortcut-keys">
                        {s.keys.map((k, i) => (
                          <span className="settings-shortcut-key" key={i}>
                            {i > 0 && <span className="settings-shortcut-plus">+</span>}
                            <kbd className="settings-kbd">{k}</kbd>
                          </span>
                        ))}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>

        <div className="modal-foot settings-foot">
          {notice && <span className="settings-notice">{notice}</span>}
          <button className="btn btn-primary" onClick={async () => { await onSave(server, appear); flash('设置已保存'); }}>保存</button>
        </div>
      </div>
    </div>
  );
}
