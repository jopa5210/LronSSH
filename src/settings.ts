import type { ITheme } from '@xterm/xterm';
import type { ServerSettings } from './types';

/** 终端完整色板（xterm ITheme 兼容，含 ANSI 16 色） */
export interface TerminalColors {
  background: string;
  foreground: string;
  cursor: string;
  selectionBackground: string;
  black: string;
  red: string;
  green: string;
  yellow: string;
  blue: string;
  magenta: string;
  cyan: string;
  white: string;
  brightBlack: string;
  brightRed: string;
  brightGreen: string;
  brightYellow: string;
  brightBlue: string;
  brightMagenta: string;
  brightCyan: string;
  brightWhite: string;
}

export interface ColorPreset {
  id: string;
  name: string;
  colors: TerminalColors;
}

/** 用户自建的终端配色（本地保存，不随 WebDAV 云同步） */
export interface CustomColorPreset extends ColorPreset {
  id: string;
  name: string;
  colors: TerminalColors;
}

/** 与界面主题联动的默认终端预设：浅色对应 --bg/--text，深色对应深色模式语义色 */
export const LINKED_LIGHT_PRESET_ID = 'light-teal';
export const LINKED_DARK_PRESET_ID = 'dark-ui';
/** 内置的 Cobalt Neon 预设：不随界面主题联动，且不可删除 */
export const COBALT_NEON_PRESET_ID = 'cobalt-neon';

/** 内置终端配色预设：仅保留与界面主题联动的浅色 / 深色两套 */
export const COLOR_PRESETS: ColorPreset[] = [
  {
    id: LINKED_LIGHT_PRESET_ID,
    name: '浅色青绿',
    colors: {
      background: '#ffffff', foreground: '#202626', cursor: '#1d5b53', selectionBackground: '#dcece8',
      black: '#202626', red: '#c0392b', green: '#1d7a5f', yellow: '#9a7d1a',
      blue: '#1c5fa8', magenta: '#8e44ad', cyan: '#1d7a8c', white: '#e6eaea',
      brightBlack: '#687272', brightRed: '#e06c75', brightGreen: '#28a880', brightYellow: '#d2a23a',
      brightBlue: '#4c7ff6', brightMagenta: '#a55ac0', brightCyan: '#2aa3b8', brightWhite: '#ffffff',
    },
  },
  {
    /** 与 styles.css 深色主题变量一致：--bg / --text / --teal-strong / --status-* 等 */
    id: LINKED_DARK_PRESET_ID,
    name: '深色青绿',
    colors: {
      background: '#161b1d', foreground: '#eef4f3', cursor: '#58aa9e', selectionBackground: '#dcece8',
      black: '#161b1d', red: '#f08d82', green: '#76d394', yellow: '#f0c96c',
      blue: '#84c2ff', magenta: '#d29ce0', cyan: '#8ee2d3', white: '#b9c8c7',
      // 6 项文件类型颜色与「浅色青绿」一致：LS_COLORS 在深浅主题下观感统一
      brightBlack: '#5f7174', brightRed: '#e06c75', brightGreen: '#28a880', brightYellow: '#d2a23a',
      brightBlue: '#4c7ff6', brightMagenta: '#a55ac0', brightCyan: '#2aa3b8', brightWhite: '#eef4f3',
    },
  },
  {
    /** Cobalt Neon：深钴蓝底 + 荧光绿前景 + 洋红光标，常驻且不可删除，不随界面主题联动 */
    id: COBALT_NEON_PRESET_ID,
    name: 'Cobalt Neon',
    colors: {
      background: '#182d41', foreground: '#33ff33', cursor: '#c3227b', selectionBackground: '#094fb1',
      black: '#142631', red: '#ff2320', green: '#3ba5ff', yellow: '#e9e75c',
      blue: '#8ff586', magenta: '#781aa0', cyan: '#8ff586', white: '#ba46b2',
      brightBlack: '#fff688', brightRed: '#d4312e', brightGreen: '#8ff586', brightYellow: '#e9f06d',
      brightBlue: '#3c7dd2', brightMagenta: '#8230a7', brightCyan: '#6cbc67', brightWhite: '#8ff586',
    },
  },
];

/** 文件类型颜色对应的 ANSI bright 槽位，独立于主题预设保存，切换预设时保留 */
export const FILE_TYPE_COLOR_KEYS = [
  'brightBlue', 'brightGreen', 'brightRed', 'brightYellow', 'brightMagenta', 'brightCyan',
] as const;
export type FileTypeColorKey = (typeof FILE_TYPE_COLOR_KEYS)[number];
export type FileTypeColors = Partial<Record<FileTypeColorKey, string>>;

/** 旧版「深色青绿」的文件类型颜色，用于把已保存配置平滑迁移到与浅色青绿一致 */
const LEGACY_DARK_FILE_COLORS: FileTypeColors = {
  brightBlue: '#a9d6ff', brightGreen: '#8fe0a9', brightRed: '#f6aaa0',
  brightYellow: '#f7d799', brightMagenta: '#e6bdf0', brightCyan: '#a6eee1',
};

/** 界面主题模式：浅色 / 深色 / 跟随系统 */
export type UiThemeMode = 'light' | 'dark' | 'system';

/** 解析「跟随系统」后的实际界面主题 */
export function resolveUiTheme(mode: UiThemeMode): 'light' | 'dark' {
  if (mode === 'system') {
    return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  return mode;
}

/** 应用界面主题到 documentElement，并在「跟随系统」时实时响应系统切换；返回清理函数 */
export function applyUiTheme(mode: UiThemeMode): () => void {
  const root = document.documentElement;
  const sync = () => {
    root.dataset.uiTheme = resolveUiTheme(mode);
  };
  sync();
  if (mode !== 'system' || !window.matchMedia) return () => {};
  const mq = window.matchMedia('(prefers-color-scheme: dark)');
  mq.addEventListener('change', sync);
  return () => mq.removeEventListener('change', sync);
}

export interface AppearanceSettings {
  /** 界面主题（外壳 UI，与终端配色独立） */
  uiTheme: UiThemeMode;
  /** 当前选中的预设 id；'custom' 表示基础色板被微调过 */
  themeId: string;
  /** themeId='custom' 时记录微调所基于的内置预设 id，用于卡片高亮与标签显示 */
  baseThemeId?: string;
  /** 当前生效的完整色板 */
  colors: TerminalColors;
  /** 用户自定义的文件类型颜色覆盖，切换预设时不会被重置 */
  fileColors?: FileTypeColors;
  /** 用户自建的终端配色（仅本地保存，不进云同步） */
  customPresets?: CustomColorPreset[];
  fontSize: number;
  fontFamily: string;
  cursorStyle: 'block' | 'bar' | 'underline';
  cursorBlink: boolean;
}

const APPEARANCE_KEY = 'ironssh.appearance.v1';

export function defaultAppearance(): AppearanceSettings {
  return {
    uiTheme: 'light',
    themeId: COLOR_PRESETS[0].id,
    colors: { ...COLOR_PRESETS[0].colors },
    fileColors: {},
    customPresets: [],
    fontSize: 13,
    fontFamily: '"SFMono-Regular", Menlo, Consolas, monospace',
    cursorStyle: 'block',
    cursorBlink: true,
  };
}

export function loadAppearance(): AppearanceSettings {
  const def = defaultAppearance();
  try {
    const raw = localStorage.getItem(APPEARANCE_KEY);
    if (!raw) return def;
    const parsed = JSON.parse(raw) as Partial<AppearanceSettings>;
    const fileColors: FileTypeColors = {};
    const rawFileColors = parsed.fileColors as FileTypeColors | undefined;
    if (rawFileColors && typeof rawFileColors === 'object') {
      for (const k of FILE_TYPE_COLOR_KEYS) {
        const v = rawFileColors[k];
        if (typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v)) fileColors[k] = v;
      }
    }
    const builtinPresetIds = new Set(COLOR_PRESETS.map((p) => p.id));
    // 用户自建配色：仅接受合法 id / 名称 / 十六进制色值，缺失色项用默认色板补齐
    const customPresets: CustomColorPreset[] = [];
    if (Array.isArray(parsed.customPresets)) {
      for (const item of parsed.customPresets as CustomColorPreset[]) {
        if (!item || typeof item !== 'object') continue;
        if (typeof item.id !== 'string' || !item.id || builtinPresetIds.has(item.id)) continue;
        if (typeof item.name !== 'string' || !item.name.trim()) continue;
        if (customPresets.some((p) => p.id === item.id)) continue;
        const raw = (item.colors ?? {}) as Partial<TerminalColors>;
        const colors: TerminalColors = { ...def.colors };
        for (const key of Object.keys(colors) as (keyof TerminalColors)[]) {
          const v = raw[key];
          if (typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v)) colors[key] = v;
        }
        customPresets.push({ id: item.id, name: item.name.trim().slice(0, 16), colors });
      }
    }
    const storedColors: Partial<TerminalColors> = { ...(parsed.colors ?? {}) };
    const uiTheme: UiThemeMode = parsed.uiTheme === 'dark' || parsed.uiTheme === 'system' ? parsed.uiTheme : 'light';
    const darkUiPreset = COLOR_PRESETS.find((p) => p.id === LINKED_DARK_PRESET_ID)!;
    const lightUiPreset = COLOR_PRESETS.find((p) => p.id === LINKED_LIGHT_PRESET_ID)!;
    // 旧版深色界面联动 One Dark（背景 #282c34）、以及早期「深色青绿」（选中色 #243b38 / #3b5752）：
    // 未手动微调过时平滑迁移到当前深色青绿
    const legacyOneDark =
      parsed.themeId === 'one-dark' &&
      String(storedColors.background ?? '').toLowerCase() === '#282c34';
    const legacyDarkUi =
      parsed.themeId === LINKED_DARK_PRESET_ID &&
      ['#243b38', '#3b5752'].includes(String(storedColors.selectionBackground ?? '').toLowerCase());
    const useDarkUiPreset = legacyOneDark || legacyDarkUi;
    // 已移除的预设（One Dark / Dracula / Solarized Dark / Nord）或指向已删除自定义配色时，
    // 回退到与当前界面匹配的联动预设；custom 手动微调的颜色仍保留
    const validPresetIds = new Set([...builtinPresetIds, ...customPresets.map((p) => p.id)]);
    const knownThemeId =
      typeof parsed.themeId === 'string' && (validPresetIds.has(parsed.themeId) || parsed.themeId === 'custom');
    const fallbackPreset = resolveUiTheme(uiTheme) === 'dark' ? darkUiPreset : lightUiPreset;
    const themeId = useDarkUiPreset
      ? LINKED_DARK_PRESET_ID
      : knownThemeId ? parsed.themeId! : fallbackPreset.id;
    // 已保存的深色青绿配置带有旧文件类型颜色快照：用户未手动改过的项回落到新预设色
    if (themeId === LINKED_DARK_PRESET_ID || (themeId === 'custom' && parsed.baseThemeId === LINKED_DARK_PRESET_ID)) {
      for (const k of FILE_TYPE_COLOR_KEYS) {
        const old = LEGACY_DARK_FILE_COLORS[k];
        if (!fileColors[k] && old && String(storedColors[k] ?? '').toLowerCase() === old.toLowerCase()) {
          delete storedColors[k];
        }
      }
      // 回退上一轮临时对齐 Cobalt Neon 的尝试，恢复与浅色青绿统一
      if (!fileColors.brightGreen && String(storedColors.brightGreen ?? '').toLowerCase() === '#8ff586') {
        delete storedColors.brightGreen;
      }
    }
    const baseColors =
      [...COLOR_PRESETS, ...customPresets].find((p) => p.id === themeId)?.colors ?? def.colors;
    const colors = useDarkUiPreset
      ? { ...darkUiPreset.colors, ...fileColors }
      : knownThemeId
        ? { ...baseColors, ...storedColors, ...fileColors }
        : { ...fallbackPreset.colors, ...fileColors };
    return {
      uiTheme,
      themeId,
      baseThemeId:
        themeId === 'custom' && typeof parsed.baseThemeId === 'string' && validPresetIds.has(parsed.baseThemeId)
          ? parsed.baseThemeId
          : undefined,
      colors,
      fileColors,
      customPresets,
      fontSize: typeof parsed.fontSize === 'number' ? Math.min(24, Math.max(10, parsed.fontSize)) : def.fontSize,
      fontFamily: typeof parsed.fontFamily === 'string' && parsed.fontFamily.trim() ? parsed.fontFamily : def.fontFamily,
      cursorStyle: parsed.cursorStyle === 'bar' || parsed.cursorStyle === 'underline' ? parsed.cursorStyle : def.cursorStyle,
      cursorBlink: typeof parsed.cursorBlink === 'boolean' ? parsed.cursorBlink : def.cursorBlink,
    };
  } catch {
    return def;
  }
}

export function saveAppearance(a: AppearanceSettings): void {
  localStorage.setItem(APPEARANCE_KEY, JSON.stringify(a));
}

/** 取下一个未占用的自定义配色默认名（自定义配色 1 / 2 / 3…） */
export function nextCustomPresetName(customPresets: CustomColorPreset[]): string {
  const used = new Set([...COLOR_PRESETS.map((p) => p.name), ...customPresets.map((p) => p.name)]);
  for (let i = 1; ; i++) {
    const name = `自定义配色 ${i}`;
    if (!used.has(name)) return name;
  }
}

/** 判断 6 位十六进制颜色是否为浅色（按 WCAG 相对亮度） */
function isLightColor(hex: string): boolean {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  if (!m) return false;
  const n = parseInt(m[1], 16);
  const lin = (v: number) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255) > 0.35;
}

/** 组装为 xterm 的 ITheme；选中底色较亮时自动使用深色选中文字，避免浅字浅底看不清 */
export function toXtermTheme(colors: TerminalColors): ITheme {
  return {
    background: colors.background,
    foreground: colors.foreground,
    cursor: colors.cursor,
    cursorAccent: colors.background,
    overviewRulerBorder: colors.background,
    selectionBackground: colors.selectionBackground,
    selectionForeground: isLightColor(colors.selectionBackground) ? '#202626' : undefined,
    black: colors.black,
    red: colors.red,
    green: colors.green,
    yellow: colors.yellow,
    blue: colors.blue,
    magenta: colors.magenta,
    cyan: colors.cyan,
    white: colors.white,
    brightBlack: colors.brightBlack,
    brightRed: colors.brightRed,
    brightGreen: colors.brightGreen,
    brightYellow: colors.brightYellow,
    brightBlue: colors.brightBlue,
    brightMagenta: colors.brightMagenta,
    brightCyan: colors.brightCyan,
    brightWhite: colors.brightWhite,
  };
}

export const DEFAULT_SERVER_SETTINGS: ServerSettings = {
  keepalive: 0,
  connectTimeout: 15,
  autoReconnect: false,
  conflict: 'overwrite',
  showHidden: true,
  scrollback: 5000,
  terminalMouseCopyPaste: true,
};

/** 分组元数据：左侧分类栏与右侧内容由这份数组驱动，后期加外观项只改数据不改骨架 */
export type SettingsGroupId = 'connection' | 'transfer' | 'terminal' | 'security' | 'sync' | 'appearance' | 'shortcuts';

export interface SettingsGroup {
  id: SettingsGroupId;
  label: string;
  subtitle: string;
  /** 生效时机说明 */
  effect: string;
}

export const SETTINGS_GROUPS: SettingsGroup[] = [
  { id: 'connection', label: '连接', subtitle: '连接行为与保活', effect: '新建连接生效' },
  { id: 'transfer', label: '传输', subtitle: '同名文件与下载', effect: '即时 / 新建传输生效' },
  { id: 'terminal', label: '终端', subtitle: '会话终端行为', effect: '即时 / 新建连接生效' },
  { id: 'security', label: '安全', subtitle: '加密凭据与主机密钥', effect: '即时生效' },
  { id: 'sync', label: '云同步', subtitle: 'WebDAV 会话与加密凭据', effect: '保存后立即生效' },
  { id: 'appearance', label: '外观', subtitle: '界面主题与终端配色、字体', effect: '即时生效，无需重连' },
  { id: 'shortcuts', label: '快捷键', subtitle: '全局与弹窗按键', effect: '只读一览' },
];

/** 可选终端字体 */
export const FONT_OPTIONS = [
  { label: '系统等宽（默认）', value: '"SFMono-Regular", Menlo, Consolas, monospace' },
  { label: 'Consolas', value: 'Consolas, monospace' },
  { label: 'Monaco', value: 'Monaco, "Courier New", monospace' },
  { label: 'Courier New', value: '"Courier New", monospace' },
  { label: 'JetBrains Mono', value: '"JetBrains Mono", Consolas, monospace' },
  { label: 'Fira Code', value: '"Fira Code", Consolas, monospace' },
];
