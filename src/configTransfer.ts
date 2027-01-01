/** 会话配置的 JSON 导入 / 导出（含加密凭据密文），与 React 状态解耦 */

import {
  exportCredentials,
  importCredentials,
  readJsonFile,
  saveFolders,
  saveJsonFile,
  saveSessions,
  type VaultFile,
} from './api';
import { errText } from './errors';
import { clampName } from './limits';
import { appendFolder, isInSubtree, moveFolder } from './folderTree';
import type { Folder, Session } from './types';

export interface ConfigTransferResult {
  ok: boolean;
  text: string;
}

/**
 * 读取 JSON 文件，合并其中的文件夹与终端（仅跳过与现有配置重复的 ip+端口+用户名；
 * 文件内部的重复终端按原样保留，如实还原复制粘贴产生的多条配置）。
 * onApplied 在文件夹与终端落盘后立即回调，调用方据此同步界面状态。
 */
export async function importConfigJson(
  sessions: Session[],
  folders: Folder[],
  onApplied: (nextSessions: Session[], nextFolders: Folder[]) => void,
): Promise<ConfigTransferResult | null> {
  let raw: string | null;
  try {
    raw = await readJsonFile();
  } catch (e) {
    return { ok: false, text: errText(e) };
  }
  if (raw == null) return null;
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { ok: false, text: 'JSON 解析失败，请检查文件内容' };
  }
  const obj = (data && typeof data === 'object' && !Array.isArray(data) ? data : {}) as {
    folders?: unknown;
    sessions?: unknown;
    vault?: unknown;
  };
  const inVault = obj.vault && typeof obj.vault === 'object' && !Array.isArray(obj.vault)
    ? (obj.vault as VaultFile)
    : null;
  const inFolders = (Array.isArray(obj.folders) ? obj.folders : []) as {
    id?: unknown; name?: unknown; parentId?: unknown;
  }[];
  const inSessions = (Array.isArray(obj.sessions)
    ? obj.sessions
    : Array.isArray(data)
      ? data
      : []) as Record<string, unknown>[];
  if (inSessions.length === 0 && inFolders.length === 0) {
    return { ok: false, text: '文件中没有可导入的 SSH 配置' };
  }

  const stamp = Date.now().toString(36);
  let nextFolders = [...folders];
  const folderMap = new Map<string, string>();
  const pending: { folder: Folder; rawParentId: string | null }[] = [];
  let newFolderCount = 0;
  // 先建 id 映射（支持导入文件中父目录排在子目录之后的情况），再解析父子关系
  for (const f of inFolders) {
    const fname = clampName(String(f?.name ?? ''));
    if (!fname) continue;
    const fid = typeof f?.id === 'string' ? f.id : '';
    const existing = nextFolders.find((x) => x.name === fname);
    if (existing) {
      if (fid) folderMap.set(fid, existing.id);
      continue;
    }
    const nf: Folder = {
      id: `f-${stamp}${newFolderCount}${Math.floor(Math.random() * 1000)}`,
      name: fname,
    };
    nextFolders = appendFolder(nextFolders, nf, null);
    if (fid) folderMap.set(fid, nf.id);
    pending.push({ folder: nf, rawParentId: typeof f?.parentId === 'string' ? f.parentId : null });
    newFolderCount += 1;
  }
  for (const { folder, rawParentId } of pending) {
    const pid = rawParentId ? folderMap.get(rawParentId) ?? null : null;
    if (pid && isInSubtree(nextFolders, pid, folder.id)) continue; // 防自环/后代循环
    nextFolders = moveFolder(nextFolders, folder.id, { kind: 'inside', folderId: pid });
  }

  // 只与「当前已有配置」比对去重；导入文件内部同 ip:port:user 的副本属于用户主动保留的配置，不跳过
  const existingKeys = new Set(sessions.map((x) => `${x.ip}:${x.port}:${x.user}`));
  const added: Session[] = [];
  const idPairs: [string, string][] = [];
  let skipped = 0;
  for (const raw of inSessions) {
    const ip = String(raw?.ip ?? '').trim();
    if (!ip) continue;
    const port = Number(raw?.port) || 22;
    const user = String(raw?.user ?? '').trim() || 'root';
    const key = `${ip}:${port}:${user}`;
    if (existingKeys.has(key)) {
      skipped += 1;
      continue;
    }
    const folderId = typeof raw?.folderId === 'string' ? folderMap.get(raw.folderId) : undefined;
    const newId = `s-${stamp}${added.length}${Math.floor(Math.random() * 1000)}`;
    if (typeof raw?.id === 'string' && raw.id) idPairs.push([raw.id, newId]);
    added.push({
      id: newId,
      name: clampName(String(raw?.name ?? '')) || clampName(ip),
      ip,
      port,
      user,
      authType: raw?.authType === 'key' ? 'key' : 'password',
      keyPath: typeof raw?.keyPath === 'string' ? raw.keyPath : undefined,
      note: typeof raw?.note === 'string' ? raw.note : undefined,
      osHint: typeof raw?.osHint === 'string' ? raw.osHint : undefined,
      folderId,
    });
  }
  if (added.length === 0 && newFolderCount === 0) {
    return {
      ok: false,
      text: skipped > 0 ? `没有新配置可导入（跳过 ${skipped} 个重复终端）` : '文件中没有可导入的 SSH 配置',
    };
  }
  try {
    if (newFolderCount > 0) await saveFolders(nextFolders);
    if (added.length > 0) await saveSessions([...sessions, ...added]);
  } catch (e) {
    return { ok: false, text: errText(e) };
  }
  // 终端与分组已落盘：先同步界面，避免凭据失败时磁盘与界面状态不一致
  onApplied([...sessions, ...added], nextFolders);
  const parts = [
    `已导入 ${added.length} 个终端`,
    newFolderCount > 0 ? `${newFolderCount} 个文件夹` : '',
    skipped > 0 ? `跳过 ${skipped} 个重复` : '',
  ].filter(Boolean);
  if (inVault && idPairs.length > 0) {
    try {
      const credCount = await importCredentials(inVault, idPairs);
      if (credCount > 0) parts.push(`${credCount} 个密码/口令`);
    } catch (e) {
      return {
        ok: true,
        text: `${parts.join('，')}；凭据导入失败（${errText(e)}），连接时可在密码弹窗重新输入`,
      };
    }
  }
  return { ok: true, text: parts.join('，') };
}

/** 将文件夹与终端配置（含加密凭据）保存为 JSON 文件 */
export async function exportConfigJson(
  sessions: Session[],
  folders: Folder[],
): Promise<ConfigTransferResult | null> {
  let vault: VaultFile | null = null;
  let vaultError = '';
  try {
    vault = await exportCredentials(sessions.map((s) => s.id));
  } catch (e) {
    // 凭据导出失败时仍允许导出会话配置，但必须在结果里明确告知
    vaultError = errText(e);
  }
  const payload = {
    app: 'IronSSH',
    version: 1,
    exportedAt: new Date().toISOString(),
    vault,
    folders,
    sessions: sessions.map((s) => ({
      id: s.id,
      name: s.name ?? s.ip,
      ip: s.ip,
      port: s.port,
      user: s.user,
      authType: s.authType ?? 'password',
      keyPath: s.keyPath,
      note: s.note,
      osHint: s.osHint,
      folderId: s.folderId,
    })),
  };
  try {
    const savedPath = await saveJsonFile('ironssh-connections.json', JSON.stringify(payload, null, 2));
    if (savedPath == null) return null;
    const suffix = vault
      ? '及加密凭据'
      : vaultError
        ? `（凭据导出失败，不含密码：${vaultError}）`
        : '';
    return { ok: true, text: `已导出 ${sessions.length} 个终端${suffix}到 ${savedPath}` };
  } catch (e) {
    return { ok: false, text: errText(e) };
  }
}
