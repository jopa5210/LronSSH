import type { Session } from './types';

/** 会话列表与标题栏使用的显示名 */
export const sessionLabel = (s: Session) => s.name?.trim() || s.ip;

/** 人类可读的字节数；both 站点统一算法，仅空格风格不同 */
export function formatBytes(n: number, withSpace = true): string {
  if (!n || n < 0) return withSpace ? '0 B' : '0B';
  const units = ['B', 'K', 'M', 'G', 'T'];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  const num = v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1);
  return `${num}${withSpace ? ' ' : ''}${units[i]}`;
}
