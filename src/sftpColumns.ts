/** SFTP 文件列表列宽配置与本地缓存 */

export type ColKey = 'size' | 'type' | 'time' | 'perm' | 'owner';
export type Boundary = 0 | 1 | 2 | 3 | 4;

export const DEFAULT_COL_WIDTHS: Record<ColKey, number> = {
  size: 76, type: 62, time: 150, perm: 98, owner: 108,
};
/** 最小宽度：保证表头文字能完整显示，避免某列被拖到与前一列「合并」 */
export const MIN_COL_WIDTHS: Record<ColKey, number> = {
  size: 56, type: 56, time: 96, perm: 56, owner: 100,
};
export const MAX_COL_WIDTHS: Record<ColKey, number> = {
  size: 220, type: 140, time: 360, perm: 200, owner: 300,
};
export const COL_WIDTHS_KEY = 'ironssh.sftp.colwidths';

/** 文件名列：默认 320，可拖 140~480；窗口最大化时不再撑满，右侧留白 */
export const NAME_COL_DEFAULT = 320;
export const NAME_COL_MIN = 140;
export const NAME_COL_MAX = 480;
export const NAME_WIDTH_KEY = 'ironssh.sftp.nameWidth';

/**
 * 5 条可拖动分界线，依次位于：
 * 0 文件名|大小、1 大小|类型、2 类型|修改时间、3 修改时间|权限、4 权限|用户·用户组。
 * 文件名列（left=null）单独存 nameWidth，可拖动调整，表格总宽 = 各列之和（右侧留白）。
 * 向右拖 dx>0 的语义统一为：左列变宽、右列等量变窄（分界线跟随鼠标）。
 */
export const BOUNDARY_PAIRS: Array<{ left: ColKey | null; right: ColKey }> = [
  { left: null, right: 'size' },
  { left: 'size', right: 'type' },
  { left: 'type', right: 'time' },
  { left: 'time', right: 'perm' },
  { left: 'perm', right: 'owner' },
];

export const TREE_WIDTH_KEY = 'ironssh.sftp.treeWidth';
export const TREE_DEFAULT_WIDTH = 172;
export const TREE_MIN_WIDTH = 110;
export const TREE_MAX_WIDTH = 420;

export function loadNameWidth(): number {
  try {
    const v = Number(localStorage.getItem(NAME_WIDTH_KEY));
    if (Number.isFinite(v) && v > 0) return Math.min(NAME_COL_MAX, Math.max(NAME_COL_MIN, v));
  } catch { /* ignore */ }
  return NAME_COL_DEFAULT;
}

export function loadColWidths(): Record<ColKey, number> {
  try {
    const raw = localStorage.getItem(COL_WIDTHS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      return Object.fromEntries(
        (Object.keys(DEFAULT_COL_WIDTHS) as ColKey[]).map((k) => {
          const v = Number(parsed[k]);
          const base = Number.isFinite(v) && v > 0 ? v : DEFAULT_COL_WIDTHS[k];
          return [k, Math.min(MAX_COL_WIDTHS[k], Math.max(MIN_COL_WIDTHS[k], base))];
        }),
      ) as Record<ColKey, number>;
    }
  } catch { /* 忽略损坏的本地缓存 */ }
  return { ...DEFAULT_COL_WIDTHS };
}

export function loadTreeWidth(): number {
  try {
    const v = Number(localStorage.getItem(TREE_WIDTH_KEY));
    if (Number.isFinite(v) && v > 0) {
      return Math.min(TREE_MAX_WIDTH, Math.max(TREE_MIN_WIDTH, v));
    }
  } catch { /* ignore */ }
  return TREE_DEFAULT_WIDTH;
}
