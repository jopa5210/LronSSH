import type { Folder } from './types';

/** 返回有效的父目录 id；父目录不存在时按根目录处理 */
export function parentOf(folders: Folder[], id: string | null): string | null {
  const valid = new Set(folders.map((f) => f.id));
  const self = folders.find((f) => f.id === id);
  return self?.parentId && valid.has(self.parentId) ? self.parentId : null;
}

/** 按 folders 数组顺序返回某父目录下的直接子目录 */
export function childrenOf(folders: Folder[], parentId: string | null): Folder[] {
  const valid = new Set(folders.map((f) => f.id));
  return folders.filter((f) => (f.parentId && valid.has(f.parentId) ? f.parentId : null) === parentId);
}

/** 返回 id 及其所有后代目录 id 集合（含自身） */
export function descendantIds(folders: Folder[], id: string): Set<string> {
  const out = new Set<string>();
  const stack = [id];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (out.has(cur)) continue;
    out.add(cur);
    for (const f of folders) {
      if (f.parentId === cur && !out.has(f.id)) stack.push(f.id);
    }
  }
  return out;
}

/** candidateId 是否位于 ancestorId 子树中（含自身） */
export function isInSubtree(folders: Folder[], candidateId: string, ancestorId: string): boolean {
  return descendantIds(folders, ancestorId).has(candidateId);
}

/** 目录面包屑，如 "生产环境 / 华东" */
export function folderPath(folders: Folder[], id: string | null): string {
  if (!id) return '根目录';
  const byId = new Map<string, Folder>(folders.map((f) => [f.id, f]));
  const parts: string[] = [];
  const seen = new Set<string>();
  let cur: string | null = id;
  while (cur && byId.has(cur) && !seen.has(cur)) {
    seen.add(cur);
    const f: Folder = byId.get(cur)!;
    parts.unshift(f.name);
    cur = f.parentId ?? null;
  }
  return parts.join(' / ') || '根目录';
}

/** 某目录子树在扁平前序数组中的结束位置（不含）；根返回数组末尾 */
export function subtreeEndIndex(folders: Folder[], id: string | null): number {
  if (!id) return folders.length;
  const idx = folders.findIndex((f) => f.id === id);
  if (idx < 0) return folders.length;
  const desc = descendantIds(folders, id);
  let end = idx + 1;
  while (end < folders.length && desc.has(folders[end].id)) end += 1;
  return end;
}

/** 追加新目录到指定父目录下（保持数组为合法的前序树） */
export function appendFolder(folders: Folder[], folder: Folder, parentId: string | null): Folder[] {
  const next = [...folders];
  next.splice(subtreeEndIndex(folders, parentId), 0, folder);
  return next;
}

export type FolderMove =
  | { kind: 'inside'; folderId: string | null }
  | { kind: 'before' | 'after'; folderId: string };

/** 移动目录：支持拖入另一目录成为子目录、同级前后排序与移回根目录，自动防自身/后代循环 */
export function moveFolder(folders: Folder[], movingId: string, target: FolderMove): Folder[] {
  const moving = folders.find((f) => f.id === movingId);
  if (!moving) return folders;
  const descendants = descendantIds(folders, movingId);
  if (target.kind === 'inside') {
    if (target.folderId !== null && descendants.has(target.folderId)) return folders;
  } else if (!folders.some((f) => f.id === target.folderId) || descendants.has(target.folderId)) {
    return folders;
  }

  const rest = folders.filter((f) => f.id !== movingId);
  const newParentId = target.kind === 'inside' ? target.folderId : parentOf(rest, target.folderId);
  const updated: Folder = {
    ...moving,
    parentId: newParentId ?? undefined,
  };

  let at: number;
  if (target.kind === 'inside') {
    at = subtreeEndIndex(rest, newParentId);
  } else if (target.kind === 'before') {
    at = rest.findIndex((f) => f.id === target.folderId);
    if (at < 0) return folders;
  } else {
    at = subtreeEndIndex(rest, target.folderId);
  }
  const next = [...rest];
  next.splice(at, 0, updated);
  return next;
}
