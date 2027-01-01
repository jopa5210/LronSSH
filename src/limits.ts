/**
 * 连接名称 / 文件夹名称的长度约束。
 * 按「字符」计数（Array.from 按码点拆分，避免把 emoji 等代理对截成半个），
 * 输入框、持久化、导入与展示共用同一套上限，防止超长名称撑破标签栏和列表。
 */
export const NAME_MAX = 32;

/** 去首尾空白并截断到上限 */
export function clampName(raw: string, max = NAME_MAX): string {
  const chars = Array.from(raw.trim());
  return (chars.length > max ? chars.slice(0, max).join('') : chars.join('')).trimEnd();
}

/** 在名称后追加后缀（如「副本」「 2」），截断前半部分给后缀让位，保证总长不超上限 */
export function withSuffix(base: string, suffix: string, max = NAME_MAX): string {
  const chars = Array.from(base.trim());
  const room = Math.max(1, max - Array.from(suffix).length);
  const head = chars.length > room ? chars.slice(0, room).join('').trimEnd() : chars.join('');
  return `${head}${suffix}`;
}
