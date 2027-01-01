import { Channel, invoke } from '@tauri-apps/api/core';
import { open, save } from '@tauri-apps/plugin-dialog';
import type { Folder, Session, SystemMetrics, SystemInfo, SystemInfoDynamic, ProcessDetail, ProcessNetworkSnapshot, SftpEntry, RemoteFileStat, HostKeyCheck, ServerSettings, KnownHostEntry, SyncConflict, SyncConflictChoice, WebdavConfig, WebdavSyncResult, SftpBookmarks, BookmarkCheck } from './types';
import { DEFAULT_SERVER_SETTINGS } from './settings';
import { ERROR_CODE, errText, isTransferCancelled, parseIpcError } from './errors';
import { formatBytes } from './format';
import {
  beginTransfer,
  finishTransfer,
  progressTransfer,
  removeTransfer,
  type TransferItem,
  type TransferRecord,
} from './transfers';

export const isTauri = '__TAURI_INTERNALS__' in window;

/** 写入系统剪贴板：macOS 走 pbcopy、Windows 走 Win32 API，绕过 WebView 权限限制，其他平台回退浏览器 API */
export async function writeClipboardText(text: string): Promise<boolean> {
  if (isTauri) {
    try {
      await invoke('clipboard_write_text', { text });
      return true;
    } catch {
      // 非 macOS 或其他异常时回退浏览器剪贴板
    }
  }
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/** 读取系统剪贴板：macOS 走 pbpaste、Windows 走 GetClipboardData，避免 WebView 弹权限框 */
export async function readClipboardText(): Promise<string> {
  if (isTauri) {
    try {
      return await invoke<string>('clipboard_read_text');
    } catch {
      // 回退浏览器 API
    }
  }
  try {
    return await navigator.clipboard.readText();
  } catch {
    return '';
  }
}

export async function loadFolders(): Promise<Folder[]> {
  return invoke<Folder[]>('list_folders');
}

export async function saveFolders(folders: Folder[]): Promise<void> {
  await invoke('save_folders', { folders });
  void onLocalDataChanged();
}

export async function loadSessions(): Promise<Session[]> {
  return invoke<Session[]>('list_sessions');
}

export async function saveSessions(sessions: Session[]): Promise<void> {
  await invoke('save_sessions', { sessions });
  void onLocalDataChanged();
}

export type CredentialKind = 'password' | 'passphrase';

/** 写入本地加密凭据文件；返回警告文案（正常为 null） */
export async function setCredential(
  sessionId: string,
  kind: CredentialKind,
  secret: string,
): Promise<string | null> {
  return invoke<string | null>('credential_set', { sessionId, kind, secret });
}

/** 读取已保存的明文凭据（用于复制 SSH 配置时把密码一并写入剪贴板） */
export async function getCredential(
  sessionId: string,
  kind: CredentialKind,
): Promise<string | null> {
  return invoke<string | null>('credential_get', { sessionId, kind });
}

/** 复制已保存的凭据到另一个会话（复制 SSH 配置时让副本继承密码/口令） */
export async function copyCredential(
  fromSessionId: string,
  toSessionId: string,
  kind: CredentialKind,
): Promise<void> {
  await invoke('credential_copy', { fromSessionId, toSessionId, kind });
}

export async function deleteCredential(sessionId: string, kind: CredentialKind): Promise<void> {
  await invoke('credential_delete', { sessionId, kind });
}

/** 加密凭据文件（与 WebDAV 同步格式一致，只有 nonce 与密文，不含明文） */
export interface VaultFile {
  version: number;
  updated_at: number;
  nonce: string;
  ciphertext: string;
}

/** 导出指定会话的密码 / 私钥口令密文，随会话配置 JSON 一起保存 */
export async function exportCredentials(sessionIds: string[]): Promise<VaultFile | null> {
  return invoke<VaultFile | null>('config_export_credentials', { sessionIds });
}

/** 导入会话配置 JSON 中的凭据密文，pairs 为 [旧会话 id, 新会话 id]，返回还原条数 */
export async function importCredentials(
  vaultFile: VaultFile | null,
  pairs: [string, string][],
): Promise<number> {
  return invoke<number>('config_import_credentials', { vaultFile, pairs });
}

/** 手动上传私钥：真实客户端走系统文件选择器返回绝对路径；纯浏览器预览退回隐藏 file input。 */
export async function pickPrivateKey(): Promise<string | null> {
  if (isTauri) {
    const selected = await open({
      multiple: false,
      directory: false,
      title: '选择私钥文件',
    });
    return typeof selected === 'string' ? selected : null;
  }
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.style.display = 'none';
    input.onchange = () => {
      const name = input.files?.[0]?.name;
      resolve(name ? `~/.ssh/${name}` : null);
      input.remove();
    };
    input.oncancel = () => {
      resolve(null);
      input.remove();
    };
    document.body.appendChild(input);
    input.click();
  });
}

/** 选择本地 JSON 文件并读取文本内容；返回 null 表示用户取消 */
export async function readJsonFile(): Promise<string | null> {
  if (isTauri) {
    // macOS 上 tauri-plugin-dialog 的 open 面板会把扩展名字符串传给已废弃的
    // setAllowedFileTypes（实际需要 UTI），导致文件被错误置灰无法选择；
    // 因此 Desktop 端不设 filters，选中后再自行校验 .json 扩展名。
    const selected = await open({ multiple: false, directory: false, title: '导入配置' });
    if (typeof selected !== 'string') return null;
    if (!selected.toLowerCase().endsWith('.json')) {
      throw new Error('请选择 .json 格式的配置文件');
    }
    return invoke<string>('read_text_file', { path: selected });
  }
  return new Promise((resolve, reject) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json,application/json';
    input.style.display = 'none';
    input.onchange = () => {
      const file = input.files?.[0];
      input.remove();
      if (!file) {
        resolve(null);
        return;
      }
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result ?? ''));
      reader.onerror = () => reject(new Error('读取文件失败'));
      reader.readAsText(file);
    };
    input.oncancel = () => {
      input.remove();
      resolve(null);
    };
    document.body.appendChild(input);
    input.click();
  });
}

/** 将文本保存为 JSON 文件；返回保存路径/文件名，取消返回 null */
export async function saveJsonFile(defaultName: string, content: string): Promise<string | null> {
  if (isTauri) {
    const path = await save({
      title: '导出配置',
      defaultPath: defaultName,
      filters: [{ name: 'JSON 文件', extensions: ['json'] }],
    });
    if (!path) return null;
    const target = path.toLowerCase().endsWith('.json') ? path : `${path}.json`;
    await invoke('write_text_file', { path: target, content });
    return target;
  }
  const blob = new Blob([content], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = defaultName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return defaultName;
}

export async function testConnection(
  session: Session,
  password?: string,
  passphrase?: string,
): Promise<string> {
  return invoke<string>('test_connection', {
    session,
    password: password || null,
    passphrase: passphrase || null,
  });
}

/** 每次 TerminalPane 挂载分配一个全局递增的连接代次；后端只让最新代次占坑，
 *  杜绝 StrictMode / 重挂载时旧 connect 后完成覆盖 active、导致回显走孤儿 channel */
let connSeq = 0;
export function nextConnId(): number {
  return ++connSeq;
}

/** 探测远端主机密钥并与 known_hosts 比对 */
export async function checkHostKey(sessionId: string): Promise<HostKeyCheck> {
  return invoke<HostKeyCheck>('ssh_check_host_key', { sessionId });
}

/** 用户确认后写入 / 更新 known_hosts */
export async function trustHostKey(hostKey: string, pubkeyLine: string): Promise<void> {
  await invoke('ssh_trust_host_key', { hostKey, pubkeyLine });
}

export async function connectSession(
  sessionId: string,
  connId: number,
  onData: (chunk: string) => void,
  onState: (state: string) => void,
  cols: number,
  rows: number,
  password?: string,
  rememberPassword = false,
): Promise<void> {
  const dataCh = new Channel<string>();
  dataCh.onmessage = (msg) => onData(msg);
  const stateCh = new Channel<string>();
  stateCh.onmessage = (msg) => onState(msg);
  await invoke('ssh_connect', {
    sessionId, connId, onData: dataCh, onState: stateCh, cols, rows,
    password: password || null, rememberPassword,
  });
}

/** 过期代次的写入/尺寸通知静默忽略：重挂载瞬间旧组件可能发出最后一次输入，
 *  后端按 conn_id 拒绝属预期防护，不必在控制台刷 unhandled rejection */
async function invokeConnQuiet(cmd: string, args: Record<string, unknown>): Promise<void> {
  try {
    await invoke(cmd, args);
  } catch (e) {
    if (parseIpcError(e).code !== ERROR_CODE.STALE_CONNECTION) throw e;
  }
}

export async function writeSession(sessionId: string, connId: number, data: string): Promise<void> {
  await invokeConnQuiet('ssh_write', { sessionId, connId, data });
}

export async function resizeSession(sessionId: string, connId: number, cols: number, rows: number): Promise<void> {
  await invokeConnQuiet('ssh_resize', { sessionId, connId, cols, rows });
}

export async function disconnectSession(sessionId: string, connId: number): Promise<void> {
  await invoke('ssh_disconnect', { sessionId, connId });
}

export async function getMetrics(sessionId: string): Promise<SystemMetrics> {
  return invoke<SystemMetrics>('get_metrics', { sessionId });
}

export async function getSystemInfo(sessionId: string): Promise<SystemInfo> {
  return invoke<SystemInfo>('get_system_info', { sessionId });
}

export async function getSystemInfoDynamic(sessionId: string): Promise<SystemInfoDynamic> {
  return invoke<SystemInfoDynamic>('get_system_info_dynamic', { sessionId });
}

export async function getProcessNetwork(sessionId: string): Promise<ProcessNetworkSnapshot> {
  return invoke<ProcessNetworkSnapshot>('get_process_network', { sessionId });
}

export async function getProcessDetail(sessionId: string, pid: number): Promise<ProcessDetail> {
  return invoke<ProcessDetail>('get_process_detail', { sessionId, pid });
}

export async function killProcess(sessionId: string, pid: number, force: boolean): Promise<void> {
  await invoke('kill_process', { sessionId, pid, force });
}

// ---------- SFTP 目录读写 ----------

export function joinRemote(base: string, name: string): string {
  return base === '/' ? `/${name}` : `${base.replace(/\/+$/, '')}/${name}`;
}

export async function sftpList(sessionId: string, path: string, refresh = false): Promise<SftpEntry[]> {
  return invoke<SftpEntry[]>('sftp_list', { sessionId, path, refresh });
}

export async function sftpMkdir(sessionId: string, parent: string, rawName: string): Promise<void> {
  await invoke('sftp_mkdir', { sessionId, parent, name: rawName });
}

export async function sftpCreateFile(sessionId: string, parent: string, rawName: string): Promise<void> {
  await invoke('sftp_create_file', { sessionId, parent, name: rawName });
}

export async function sftpRename(sessionId: string, oldPath: string, rawName: string): Promise<void> {
  await invoke('sftp_rename', { sessionId, oldPath, newName: rawName });
}

export async function sftpMove(sessionId: string, oldPath: string, targetDir: string): Promise<void> {
  await invoke('sftp_move', { sessionId, oldPath, targetDir });
}

/** 读取远端单文件元信息快照（在线编辑器检测外部变更用） */
export async function sftpFileStat(sessionId: string, remotePath: string): Promise<RemoteFileStat> {
  return invoke<RemoteFileStat>('sftp_file_stat', { sessionId, remotePath });
}

/** 读取远端 UTF-8 文本（在线编辑器用），二进制/超大文件由后端拒绝 */
export async function sftpReadText(sessionId: string, remotePath: string): Promise<string> {
  return invoke<string>('sftp_read_text', { sessionId, remotePath });
}

/** 将编辑后的内容写回远端原路径 */
export async function sftpWriteText(
  sessionId: string,
  remotePath: string,
  content: string,
): Promise<void> {
  await invoke('sftp_write_text', { sessionId, remotePath, content });
}

export async function sftpDelete(sessionId: string, target: string, isDir: boolean): Promise<void> {
  await invoke('sftp_delete', { sessionId, path: target, isDir });
}

/** 桌面端弹出系统文件选择器返回绝对路径；浏览器预览返回 null（改用隐藏 file input） */
export async function sftpPickUploads(): Promise<string[] | null> {
  if (!isTauri) return null;
  const selected = await open({ multiple: true, directory: false, title: '选择要上传的文件' });
  if (!selected) return null;
  return Array.isArray(selected) ? selected : [selected];
}

/** 同名冲突询问回调（由 App.tsx 注入弹窗），返回 overwrite / skip / cancel */
export type ConflictChoice = 'overwrite' | 'skip' | 'cancel';
let conflictResolver: ((name: string, direction: 'upload' | 'download', target: string) => Promise<ConflictChoice>) | null = null;
export function setConflictResolver(fn: typeof conflictResolver) {
  conflictResolver = fn;
}

/** 目录级一次询问：合并覆盖 / 跳过已存在 / 取消 */
let dirConflictResolver: ((name: string, direction: 'upload' | 'download', target: string) => Promise<ConflictChoice>) | null = null;
export function setDirConflictResolver(fn: typeof dirConflictResolver) {
  dirConflictResolver = fn;
}

async function decideDirConflict(
  name: string,
  direction: 'upload' | 'download',
  target: string,
): Promise<ConflictChoice> {
  const policy = (await loadServerSettings()).conflict;
  if (policy === 'overwrite') return 'overwrite';
  if (policy === 'skip') return 'skip';
  return dirConflictResolver ? await dirConflictResolver(name, direction, target) : 'cancel';
}

/** 目录递归传输的结果汇总 */
export interface DirTransferResult {
  filesDone: number;
  filesFailed: number;
  skipped: number;
  totalBytes: number;
  failures: string[];
}

interface TransferProgressPayload {
  transferred: number;
  total: number;
  currentFile?: string;
  filesDone?: number;
  filesTotal?: number;
}

/** 弹系统目录选择器，返回所选文件夹绝对路径或 null */
export async function sftpPickFolders(): Promise<string[] | null> {
  if (!isTauri) return null;
  const selected = await open({ multiple: true, directory: true, title: '选择要上传的文件夹' });
  if (!selected) return null;
  return Array.isArray(selected) ? selected : [selected];
}

/** 判断本地路径是文件还是目录（供拖放分流） */
export async function localPathKind(path: string): Promise<'file' | 'dir' | 'other'> {
  if (!isTauri) return 'file';
  try {
    const kind = await invoke<string>('local_path_kind', { path });
    return kind === 'dir' ? 'dir' : kind === 'file' ? 'file' : 'other';
  } catch {
    return 'other';
  }
}

async function decideConflict(
  exists: boolean,
  name: string,
  direction: 'upload' | 'download',
  target: string,
): Promise<'proceed' | 'skip' | 'abort'> {
  if (!exists) return 'proceed';
  const policy = (await loadServerSettings()).conflict;
  if (policy === 'overwrite') return 'proceed';
  if (policy === 'skip') return 'skip';
  // ask：交给前端弹窗决定
  const choice = conflictResolver ? await conflictResolver(name, direction, target) : 'cancel';
  if (choice === 'overwrite') return 'proceed';
  if (choice === 'skip') return 'skip';
  return 'abort';
}

/** 同一 SSH 连接上并发上传的最大文件数，避免一次开过多 SFTP 通道 */
const UPLOAD_CONCURRENCY = 3;

export async function sftpUpload(
  sessionId: string,
  remoteDir: string,
  localPaths: string[],
): Promise<string> {
  // 先顺序完成同名冲突决策，避免并发弹多个询问窗；取消时也不会留下卡住的 active 任务
  const pending: { localPath: string; name: string; remotePath: string }[] = [];
  for (const localPath of localPaths) {
    const name = localPath.split(/[\\/]/).pop() || localPath;
    const remotePath = joinRemote(remoteDir, name);
    const exists = await sftpExists(sessionId, remotePath);
    const decision = await decideConflict(exists, name, 'upload', remotePath);
    if (decision === 'skip') continue;
    if (decision === 'abort') break;
    pending.push({ localPath, name, remotePath });
  }
  if (!pending.length) return '已上传 0 个文件（0 B）';

  // 全部入队后一次性建立传输条目，让传输面板立即显示本次拖入的所有文件（含排队中的）
  const tasks = pending.map((p) => ({
    ...p,
    id: beginTransfer('upload', p.name, p.remotePath, {
      sessionId,
      kind: 'file',
      localPath: p.localPath,
      remotePath: p.remotePath,
    }),
  }));
  let total = 0;
  let done = 0;
  let failed = 0;
  let cursor = 0;
  const runOne = async (t: (typeof tasks)[number]) => {
    const progress = new Channel<{ transferred: number; total: number }>();
    progress.onmessage = (p) => progressTransfer(t.id, p.transferred, p.total);
    try {
      const n = await invoke<number>('sftp_upload', {
        sessionId,
        localPath: t.localPath,
        remotePath: t.remotePath,
        transferId: t.id,
        onProgress: progress,
      });
      total += n;
      done += 1;
      finishTransfer(t.id, 'success');
    } catch (e) {
      failed += 1;
      finishTransfer(t.id, isTransferCancelled(e) ? 'cancelled' : 'failed', errText(e));
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(UPLOAD_CONCURRENCY, tasks.length) }, async () => {
      while (cursor < tasks.length) {
        const t = tasks[cursor++];
        await runOne(t);
      }
    }),
  );
  return `已上传 ${done} 个文件（${formatBytes(total, false)}）${failed ? `，失败 ${failed} 个` : ''}`;
}

export interface SftpDownloadOptions {
  /** 本地保存路径；不传则保存到当前下载目录 */
  localPath?: string;
  /** 文件总大小（用于进度），不传时由后端探测 */
  size?: number;
}

export async function sftpDownload(
  sessionId: string,
  remotePath: string,
  fileName: string,
  opts: SftpDownloadOptions = {},
): Promise<string | null> {
  let localPath = opts.localPath;
  if (!localPath) {
    try {
      localPath = await invoke<string>('join_download_path', { fileName });
    } catch {
      // 回退到系统文件选择器
      localPath = (await save({ title: '下载文件', defaultPath: fileName })) ?? undefined;
    }
  }
  if (!localPath) return null;
  const exists = await localExists(localPath);
  const decision = await decideConflict(exists, fileName, 'download', localPath);
  if (decision !== 'proceed') return null;
  const id = beginTransfer('download', fileName, localPath, {
    sessionId,
    kind: 'file',
    localPath,
    remotePath,
  });
  const progress = new Channel<{ transferred: number; total: number }>();
  progress.onmessage = (p) => progressTransfer(id, p.transferred, p.total);
  try {
    const n = await invoke<number>('sftp_download', {
      sessionId,
      remotePath,
      localPath,
      transferId: id,
      onProgress: progress,
    });
    finishTransfer(id, 'success');
    return `已下载 ${fileName}（${formatBytes(n, false)}）`;
  } catch (e) {
    const msg = errText(e);
    finishTransfer(id, isTransferCancelled(e) ? 'cancelled' : 'failed', msg);
    throw e;
  }
}

/** 递归上传整个本地文件夹；目标目录已存在时按目录级策略一次询问 */
export async function sftpUploadDir(
  sessionId: string,
  remoteDir: string,
  localDir: string,
): Promise<string | null> {
  const clean = localDir.replace(/[\\/]+$/, '');
  const name = clean.split(/[\\/]/).pop() || clean;
  const target = joinRemote(remoteDir, name);
  const exists = await sftpExists(sessionId, target);
  const choice = exists ? await decideDirConflict(name, 'upload', target) : 'overwrite';
  if (choice === 'cancel') return null;

  const id = beginTransfer('upload', name, target, {
    sessionId,
    kind: 'dir',
    localPath: localDir,
    remotePath: remoteDir,
    conflictMode: choice,
  });
  const progress = new Channel<TransferProgressPayload>();
  progress.onmessage = (p) =>
    progressTransfer(id, p.transferred, p.total, {
      currentFile: p.currentFile,
      filesDone: p.filesDone,
      filesTotal: p.filesTotal,
    });
  try {
    const res = await invoke<DirTransferResult>('sftp_upload_dir', {
      sessionId,
      localDir,
      remoteDir,
      conflictMode: choice,
      transferId: id,
      onProgress: progress,
    });
    const summary = `已上传文件夹 ${name}（${res.filesDone} 个文件，${formatBytes(res.totalBytes, false)}${res.skipped ? `，跳过 ${res.skipped} 个` : ''}${res.filesFailed ? `，失败 ${res.filesFailed} 个` : ''}）`;
    finishTransfer(
      id,
      res.filesFailed > 0 ? 'failed' : 'success',
      res.filesFailed > 0 ? `${res.filesFailed} 个文件失败：${res.failures.slice(0, 2).join('；')}` : undefined,
    );
    return summary;
  } catch (e) {
    const msg = errText(e);
    finishTransfer(id, isTransferCancelled(e) ? 'cancelled' : 'failed', msg);
    throw e;
  }
}

/** 递归下载整个远端文件夹到 localParent 下；本地同名目录已存在时一次询问 */
export async function sftpDownloadDir(
  sessionId: string,
  remoteDir: string,
  localParent: string,
  name: string,
): Promise<string | null> {
  const parent = localParent.replace(/[\\/]+$/, '');
  const target = parent ? `${parent}/${name}` : name;
  const exists = await localExists(target);
  const choice = exists ? await decideDirConflict(name, 'download', target) : 'overwrite';
  if (choice === 'cancel') return null;

  const id = beginTransfer('download', name, target, {
    sessionId,
    kind: 'dir',
    localPath: parent,
    remotePath: remoteDir,
    conflictMode: choice,
  });
  const progress = new Channel<TransferProgressPayload>();
  progress.onmessage = (p) =>
    progressTransfer(id, p.transferred, p.total, {
      currentFile: p.currentFile,
      filesDone: p.filesDone,
      filesTotal: p.filesTotal,
    });
  try {
    const res = await invoke<DirTransferResult>('sftp_download_dir', {
      sessionId,
      remoteDir,
      localParent: parent,
      conflictMode: choice,
      transferId: id,
      onProgress: progress,
    });
    const summary = `已下载文件夹 ${name}（${res.filesDone} 个文件，${formatBytes(res.totalBytes, false)}${res.skipped ? `，跳过 ${res.skipped} 个` : ''}${res.filesFailed ? `，失败 ${res.filesFailed} 个` : ''}）`;
    finishTransfer(
      id,
      res.filesFailed > 0 ? 'failed' : 'success',
      res.filesFailed > 0 ? `${res.filesFailed} 个文件失败：${res.failures.slice(0, 2).join('；')}` : undefined,
    );
    return summary;
  } catch (e) {
    const msg = errText(e);
    finishTransfer(id, isTransferCancelled(e) ? 'cancelled' : 'failed', msg);
    throw e;
  }
}

// ---------- 传输面板：取消 / 一键重试 / 下载目录 / 记录持久化 ----------

/** 从失败或已取消的历史记录原路重试，单文件与目录均自动断点续传 */
export async function retryTransferItem(item: TransferItem): Promise<string> {
  const spec = item.retry;
  if (!spec) throw new Error('该记录缺少重试信息');

  const sessions = await loadSessions();
  if (!sessions.some((s) => s.id === spec.sessionId)) {
    throw new Error('原 SSH 连接已删除，无法重试');
  }
  removeTransfer(item.id);

  const progress = new Channel<TransferProgressPayload>();
  if (spec.kind === 'file') {
    const isUpload = item.direction === 'upload';
    const target = isUpload ? spec.remotePath : spec.localPath;
    const id = beginTransfer(item.direction, item.filename, target, spec);
    progress.onmessage = (p) => progressTransfer(id, p.transferred, p.total);
    try {
      const n = await invoke<number>(isUpload ? 'sftp_upload' : 'sftp_download', {
        sessionId: spec.sessionId,
        localPath: spec.localPath,
        remotePath: spec.remotePath,
        transferId: id,
        resume: true,
        onProgress: progress,
      });
      finishTransfer(id, 'success');
      return `已续传 ${item.filename}（${formatBytes(n, false)}）`;
    } catch (e) {
      finishTransfer(id, isTransferCancelled(e) ? 'cancelled' : 'failed', errText(e));
      throw e;
    }
  }

  const isUpload = item.direction === 'upload';
  const name = item.filename.split(/[\\/]/).pop() || item.filename;
  const target = isUpload ? joinRemote(spec.remotePath, name) : `${spec.localPath.replace(/[\\/]+$/, '')}/${name}`;
  const id = beginTransfer(item.direction, name, target, spec);
  progress.onmessage = (p) =>
    progressTransfer(id, p.transferred, p.total, {
      currentFile: p.currentFile,
      filesDone: p.filesDone,
      filesTotal: p.filesTotal,
    });
  try {
    const res = await invoke<DirTransferResult>(
      isUpload ? 'sftp_upload_dir' : 'sftp_download_dir',
      isUpload
        ? {
            sessionId: spec.sessionId,
            localDir: spec.localPath,
            remoteDir: spec.remotePath,
            conflictMode: 'resume',
            transferId: id,
            onProgress: progress,
          }
        : {
            sessionId: spec.sessionId,
            remoteDir: spec.remotePath,
            localParent: spec.localPath,
            conflictMode: 'resume',
            transferId: id,
            onProgress: progress,
          },
    );
    finishTransfer(
      id,
      res.filesFailed > 0 ? 'failed' : 'success',
      res.filesFailed > 0 ? `${res.filesFailed} 个文件失败：${res.failures.slice(0, 2).join('；')}` : undefined,
    );
    return `已续传文件夹 ${name}（${res.filesDone} 个文件，${formatBytes(res.totalBytes, false)}${res.skipped ? `，跳过 ${res.skipped} 个` : ''}${res.filesFailed ? `，失败 ${res.filesFailed} 个` : ''}）`;
  } catch (e) {
    finishTransfer(id, isTransferCancelled(e) ? 'cancelled' : 'failed', errText(e));
    throw e;
  }
}

export async function cancelTransfer(transferId: string): Promise<void> {
  if (!isTauri) return;
  await invoke('sftp_cancel', { transferId });
}

/** 暂停或恢复指定传输（保留当前进度与半截文件） */
export async function pauseTransfer(
  transferId: string,
  paused: boolean,
): Promise<void> {
  if (!isTauri) return;
  await invoke('sftp_set_paused', { transferId, paused });
}

export async function getDownloadDir(): Promise<string> {
  if (!isTauri) return '';
  return invoke<string>('get_download_dir');
}

/** 弹出系统目录选择器；返回 null 表示取消 */
export async function pickDownloadDir(title = '选择下载保存目录'): Promise<string | null> {
  if (!isTauri) return null;
  const selected = await open({ directory: true, multiple: false, title });
  return typeof selected === 'string' ? selected : null;
}

export async function setDownloadDir(path: string): Promise<void> {
  if (!isTauri) return;
  await invoke('set_download_dir', { path });
}

export async function openDownloadDir(path?: string): Promise<void> {
  if (!isTauri) return;
  const dir = path ?? (await getDownloadDir());
  if (dir) await invoke('open_download_dir', { path: dir });
}

export async function loadTransferRecords(): Promise<TransferRecord[]> {
  if (!isTauri) return [];
  return invoke<TransferRecord[]>('load_transfer_records');
}

export async function saveTransferRecords(records: TransferRecord[]): Promise<void> {
  if (!isTauri) return;
  await invoke('save_transfer_records', { records });
}

// ---------- 设置与安全：功能设置 / 已信任主机管理 ----------

export async function loadServerSettings(): Promise<ServerSettings> {
  const s = await invoke<ServerSettings>('load_settings');
  return { ...DEFAULT_SERVER_SETTINGS, ...s };
}

export async function saveServerSettings(settings: ServerSettings): Promise<void> {
  await invoke('save_settings', { settings });
}

export async function listKnownHosts(): Promise<KnownHostEntry[]> {
  if (!isTauri) return [];
  return invoke<KnownHostEntry[]>('list_known_hosts');
}

export async function removeKnownHost(hostKey: string): Promise<boolean> {
  if (!isTauri) return false;
  return invoke<boolean>('remove_known_host', { hostKey });
}

/** 判断远端路径是否存在（同名冲突策略用） */
export async function sftpExists(sessionId: string, remotePath: string): Promise<boolean> {
  if (!isTauri) return false;
  return invoke<boolean>('sftp_exists', { sessionId, remotePath });
}

/** 判断本地路径是否存在（下载同名冲突策略用） */
export async function localExists(path: string): Promise<boolean> {
  if (!isTauri) return false;
  return invoke<boolean>('local_exists', { path });
}

/** 读取本机 SFTP 路径收藏（bookmarks.json，仅本地保存） */
export async function loadSftpBookmarks(): Promise<SftpBookmarks> {
  if (!isTauri) return {};
  return invoke<SftpBookmarks>('sftp_bookmarks_load');
}

/** 保存本机 SFTP 路径收藏 */
export async function saveSftpBookmarks(bookmarks: SftpBookmarks): Promise<void> {
  if (!isTauri) return;
  await invoke('sftp_bookmarks_save', { bookmarks });
}

/** 复用单个 SFTP 通道批量检测收藏路径是否为可进入的目录 */
export async function checkSftpBookmarks(
  sessionId: string,
  paths: string[],
): Promise<BookmarkCheck[]> {
  if (!isTauri || !paths.length) return [];
  return invoke<BookmarkCheck[]>('sftp_check_bookmarks', { sessionId, paths });
}

// ---------- WebDAV 云端同步（仅会话与分组） ----------

export const DEFAULT_WEBDAV_CONFIG: WebdavConfig = {
  enabled: false,
  url: '',
  username: '',
  password: '',
  autoSync: true,
  intervalSecs: 60,
  conflictPolicy: 'ask',
};

export async function webdavLoadConfig(): Promise<WebdavConfig> {
  const cfg = await invoke<WebdavConfig>('webdav_load_config');
  return { ...DEFAULT_WEBDAV_CONFIG, ...cfg };
}

export async function webdavSaveConfig(cfg: WebdavConfig): Promise<void> {
  await invoke('webdav_save_config', { cfg });
  if (!cfg.enabled || !cfg.url.trim()) {
    patchCloudStatus({ state: 'disabled', enabled: false, lastError: '', conflictCount: 0 });
  } else {
    const nextState: CloudSyncState = cloudStatus.state === 'disabled' ? 'synced' : cloudStatus.state;
    patchCloudStatus({ state: nextState, enabled: true });
  }
  // 从「人工裁决」切到「自动保留副本」时，自动完成当前挂起的冲突
  if (cfg.conflictPolicy === 'autoCopy' && cloudStatus.state === 'conflict') {
    void syncNow();
  }
}

export async function webdavTestConnection(cfg: WebdavConfig): Promise<string> {
  return invoke<string>('webdav_test_connection', { cfg });
}

export async function webdavSync(cfg: WebdavConfig): Promise<WebdavSyncResult> {
  return invoke<WebdavSyncResult>('webdav_sync', { cfg });
}

export async function webdavGetPendingConflicts(): Promise<SyncConflict[]> {
  if (!isTauri) return [];
  return invoke<SyncConflict[]>('webdav_get_pending_conflicts');
}

export async function webdavResolveConflicts(
  cfg: WebdavConfig,
  decisions: Record<string, SyncConflictChoice>,
): Promise<WebdavSyncResult> {
  return invoke<WebdavSyncResult>('webdav_resolve_conflicts', { cfg, decisions });
}

/** 云端覆盖本地时，由 App 注册回调把最新会话/分组刷新到界面 */
type SyncApplyHandler = (sessions: Session[], folders: Folder[]) => void;
let syncApplyHandler: SyncApplyHandler | null = null;
export function setSyncApplyHandler(fn: SyncApplyHandler | null) {
  syncApplyHandler = fn;
}

/** 状态栏云同步按钮的状态 */
export type CloudSyncState = 'disabled' | 'syncing' | 'synced' | 'pending' | 'conflict' | 'error';
export interface CloudSyncStatus {
  state: CloudSyncState;
  enabled: boolean;
  lastSyncAt: number;
  lastError: string;
  conflictCount: number;
}

const CLOUD_STATUS_KEY = 'ironssh.cloudsync.status.v1';
const defaultCloudStatus: CloudSyncStatus = {
  state: 'disabled',
  enabled: false,
  lastSyncAt: 0,
  lastError: '',
  conflictCount: 0,
};
let cloudStatus: CloudSyncStatus = { ...defaultCloudStatus };
const cloudStatusListeners = new Set<() => void>();

const CLOUD_STATES: CloudSyncState[] = [
  'disabled', 'syncing', 'synced', 'pending', 'conflict', 'error',
];

function readSavedCloudStatus(): CloudSyncStatus {
  try {
    const raw = localStorage.getItem(CLOUD_STATUS_KEY);
    if (!raw) return { ...defaultCloudStatus };
    const parsed = JSON.parse(raw) as Partial<CloudSyncStatus>;
    return {
      state: parsed.state && CLOUD_STATES.includes(parsed.state) ? parsed.state : 'disabled',
      enabled: !!parsed.enabled,
      lastSyncAt: typeof parsed.lastSyncAt === 'number' ? parsed.lastSyncAt : 0,
      lastError: typeof parsed.lastError === 'string' ? parsed.lastError : '',
      conflictCount: typeof parsed.conflictCount === 'number' ? parsed.conflictCount : 0,
    };
  } catch {
    return { ...defaultCloudStatus };
  }
}

function patchCloudStatus(patch: Partial<CloudSyncStatus>) {
  cloudStatus = { ...cloudStatus, ...patch };
  try {
    localStorage.setItem(CLOUD_STATUS_KEY, JSON.stringify(cloudStatus));
  } catch {
    /* 忽略存储不可用的情况 */
  }
  cloudStatusListeners.forEach((fn) => fn());
}

export function getCloudSyncStatus(): CloudSyncStatus {
  return cloudStatus;
}

export function subscribeCloudSync(listener: () => void): () => void {
  cloudStatusListeners.add(listener);
  return () => cloudStatusListeners.delete(listener);
}

/** 启动时恢复上次的同步状态；以 Rust 侧待裁决冲突清单为准，未启用则显示 disabled */
export async function initCloudSyncStatus(): Promise<void> {
  const cfg = await loadWebdavConfigOrNull();
  if (!cfg || !webdavActive(cfg)) {
    patchCloudStatus({ state: 'disabled', enabled: false, lastError: '', conflictCount: 0 });
    return;
  }
  const saved = readSavedCloudStatus();
  let conflicts: SyncConflict[] = [];
  try {
    conflicts = await webdavGetPendingConflicts();
  } catch {
    /* 读取失败时退回本地缓存状态 */
  }
  const state: CloudSyncState = conflicts.length > 0
    ? 'conflict'
    : saved.state === 'syncing' || saved.state === 'disabled' ? 'synced' : saved.state;
  patchCloudStatus({
    enabled: true,
    state,
    lastSyncAt: saved.lastSyncAt,
    lastError: state === 'error' ? saved.lastError : '',
    conflictCount: conflicts.length,
  });
}

/** 把后端错误链压成一句短提示，供按钮 tooltip 显示 */
function shortSyncError(e: unknown): string {
  const raw = errText(e);
  const line = raw.split('\n').map((s) => s.trim()).filter(Boolean).pop() ?? raw;
  return line.length > 60 ? `${line.slice(0, 60)}…` : line;
}

function webdavActive(cfg: WebdavConfig): boolean {
  return cfg.enabled && !!cfg.url.trim();
}

/** 读取 WebDAV 配置；读取失败返回 null，避免多处重复 try/catch */
async function loadWebdavConfigOrNull(): Promise<WebdavConfig | null> {
  try {
    return await webdavLoadConfig();
  } catch {
    return null;
  }
}

let syncInFlight = false;
/** 单次同步执行体；manual=true 时向上抛错供界面提示 */
async function runSyncOnce(cfg: WebdavConfig, manual: boolean): Promise<WebdavSyncResult | null> {
  if (syncInFlight) {
    if (manual) throw new Error('正在同步中，请稍候');
    return null;
  }
  if (!isTauri) return null;
  syncInFlight = true;
  patchCloudStatus({ state: 'syncing', enabled: true, lastError: '' });
  try {
    const res = await webdavSync(cfg);
    if (res.status === 'conflict') {
      patchCloudStatus({
        state: 'conflict',
        conflictCount: res.conflicts.length,
        lastError: '',
      });
      return res;
    }
    if (res.changed && syncApplyHandler) {
      syncApplyHandler(res.sessions, res.folders);
    }
    patchCloudStatus({ state: 'synced', lastSyncAt: Date.now(), lastError: '', conflictCount: 0 });
    return res;
  } catch (e) {
    const msg = shortSyncError(e);
    patchCloudStatus({ state: 'error', lastError: msg });
    if (manual) throw e;
    // 自动同步失败静默处理，不打断本地操作；手动同步会在设置面板明确报错
    return null;
  } finally {
    syncInFlight = false;
  }
}

/** 提交逐条裁决并继续同步；若等待期间云端又变化，会返回新的冲突清单 */
export async function resolveCloudConflicts(
  decisions: Record<string, SyncConflictChoice>,
): Promise<WebdavSyncResult> {
  const cfg = await webdavLoadConfig();
  if (!webdavActive(cfg)) throw new Error('云同步未启用');
  if (syncInFlight) throw new Error('正在同步中，请稍候');
  syncInFlight = true;
  patchCloudStatus({ state: 'syncing', enabled: true, lastError: '' });
  try {
    const res = await webdavResolveConflicts(cfg, decisions);
    if (res.status === 'conflict') {
      patchCloudStatus({ state: 'conflict', conflictCount: res.conflicts.length, lastError: '' });
      return res;
    }
    if (res.changed && syncApplyHandler) {
      syncApplyHandler(res.sessions, res.folders);
    }
    patchCloudStatus({ state: 'synced', lastSyncAt: Date.now(), lastError: '', conflictCount: 0 });
    return res;
  } catch (e) {
    patchCloudStatus({ state: 'conflict', lastError: shortSyncError(e) });
    throw e;
  } finally {
    syncInFlight = false;
  }
}

/** 点击云端按钮：立即同步一次（无论自动同步是否开启） */
export async function syncNow(): Promise<WebdavSyncResult | null> {
  let cfg: WebdavConfig;
  try {
    cfg = await webdavLoadConfig();
  } catch (e) {
    patchCloudStatus({ state: 'error', lastError: shortSyncError(e) });
    throw e;
  }
  if (!webdavActive(cfg)) {
    patchCloudStatus({ state: 'disabled', enabled: false, lastError: '' });
    return null;
  }
  return runSyncOnce(cfg, true);
}

/** 本地会话/分组保存后或定时轮询时触发一次自动同步；串行执行避免并发写云端 */
export async function triggerAutoSyncOnce(): Promise<WebdavSyncResult | null> {
  if (syncInFlight || !isTauri) return null;
  const cfg = await loadWebdavConfigOrNull();
  if (!cfg || !webdavActive(cfg)) {
    patchCloudStatus({ state: 'disabled', enabled: false, lastError: '' });
    return null;
  }
  if (!cfg.autoSync) return null;
  return runSyncOnce(cfg, false);
}

/** 本地改动后：自动同步开则立即推送，否则标记「待同步」 */
export async function onLocalDataChanged(): Promise<void> {
  const cfg = await loadWebdavConfigOrNull();
  if (!cfg || !webdavActive(cfg)) {
    patchCloudStatus({ state: 'disabled', enabled: false, lastError: '' });
    return;
  }
  if (cfg.autoSync) {
    void triggerAutoSyncOnce();
  } else if (!syncInFlight && cloudStatus.state !== 'conflict') {
    patchCloudStatus({ state: 'pending', enabled: true });
  }
}

// ---------- 在线编辑器未保存清单（窗口退出确认感知） ----------

export interface UnsavedEditor {
  id: string;
  fileName: string;
  path: string;
}

const unsavedEditors = new Map<string, UnsavedEditor>();
const unsavedEditorListeners = new Set<() => void>();

/** 更新某个编辑器实例的未保存状态；info 为 null 表示已保存或已关闭 */
export function setEditorDirty(id: string, info: UnsavedEditor | null): void {
  const had = unsavedEditors.has(id);
  if (info) {
    const prev = unsavedEditors.get(id);
    if (prev && prev.fileName === info.fileName && prev.path === info.path) return;
    unsavedEditors.set(id, info);
    notifyUnsavedEditors();
  } else if (had) {
    unsavedEditors.delete(id);
    notifyUnsavedEditors();
  }
}

export function getUnsavedEditors(): UnsavedEditor[] {
  return [...unsavedEditors.values()];
}

export function subscribeUnsavedEditors(listener: () => void): () => void {
  unsavedEditorListeners.add(listener);
  return () => unsavedEditorListeners.delete(listener);
}

function notifyUnsavedEditors() {
  unsavedEditorListeners.forEach((fn) => fn());
}
