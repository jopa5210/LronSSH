/** SFTP 条目的排序、在线编辑判定与路径工具 */

import type { SftpEntry } from './types';

export type SortKey = 'name' | 'size' | 'modified';
export type SortDir = 'asc' | 'desc';
export type Target = { path: string; entry: SftpEntry };

export function parseSize(s: string): number {
  const m = /^([\d.]+)\s*(B|KB|MB|GB|TB)?$/i.exec(s.trim());
  if (!m) return 0;
  const units: Record<string, number> = { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3, TB: 1024 ** 4 };
  return parseFloat(m[1]) * units[(m[2] || 'B').toUpperCase()];
}

export function parseTime(s: string): number {
  const t = Date.parse(s.replace(' ', 'T'));
  return Number.isNaN(t) ? 0 : t;
}

/** 在线编辑器允许打开的文本扩展名白名单（与后端 2MB / UTF-8 校验配合） */
const EDITABLE_EXTS = new Set([
  'txt', 'conf', 'cfg', 'ini', 'json', 'yaml', 'yml', 'toml', 'xml', 'properties',
  'sh', 'bash', 'zsh', 'py', 'js', 'ts', 'jsx', 'tsx', 'css', 'html', 'htm',
  'md', 'markdown', 'log', 'env', 'sql', 'csv', 'php', 'go', 'rs', 'java',
  'c', 'h', 'cpp', 'hpp', 'rb', 'lua', 'pl', 'gitignore', 'editorconfig',
  'cnf', 'service', 'rules',
]);
/** 常见无扩展名配置文件（点文件由 canEditText 统一放行） */
const EDITABLE_NAMES = new Set([
  'makefile', 'dockerfile', 'readme', 'license', 'hosts', 'fstab', 'crontab',
  'config', 'authorized_keys', 'known_hosts', 'ssh_config', 'sshd_config',
  'sudoers', 'passwd', 'shadow', 'group', 'hostname', 'profile', 'bashrc',
  'cshrc', 'tcshrc', 'zshrc', 'vimrc', 'gitconfig', 'npmrc', 'env',
]);
const MAX_EDIT_SIZE = 2 * 1024 * 1024;

export function canEditText(target: Target | null): boolean {
  if (!target || target.entry.type === 'd') return false;
  const size = parseSize(target.entry.size);
  if (size > MAX_EDIT_SIZE) return false;
  const name = target.entry.name.toLowerCase();
  // 隐藏文件（.bashrc / .mysql_history / .viminfo 等）统一允许尝试打开：
  // 后端 sftp_read_text 会拦截超 2MB、含 NUL 字节的二进制与非 UTF-8 内容
  if (name.startsWith('.')) return true;
  if (EDITABLE_NAMES.has(name)) return true;
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return false; // 无扩展名且不在白名单名单中
  return EDITABLE_EXTS.has(name.slice(dot + 1));
}

export function compareEntries(a: SftpEntry, b: SftpEntry, key: SortKey): number {
  if (key === 'name') return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  if (key === 'size') return parseSize(a.size) - parseSize(b.size);
  return parseTime(a.modified) - parseTime(b.modified);
}

export function joinPath(base: string, name: string): string {
  return base === '/' ? `/${name}` : `${base}/${name}`;
}

export function dirEntry(name: string): SftpEntry {
  return { name, size: '', type: 'd', modified: '', permissions: '', owner: '' };
}

export function ancestorPaths(p: string): string[] {
  const parts = p.split('/').filter(Boolean);
  return ['/', ...parts.map((_, i) => '/' + parts.slice(0, i + 1).join('/'))];
}
