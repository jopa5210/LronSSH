/** 与 src-tauri/src/app_error.rs 的 ErrorCode 保持一致 */
export const ERROR_CODE = {
  AUTH_PASSWORD_REQUIRED: 'AUTH_PASSWORD_REQUIRED',
  SESSION_NOT_CONNECTED: 'SESSION_NOT_CONNECTED',
  STALE_CONNECTION: 'STALE_CONNECTION',
  TRANSFER_CANCELLED: 'TRANSFER_CANCELLED',
  INTERNAL: 'INTERNAL',
} as const;

export type ErrorCode = (typeof ERROR_CODE)[keyof typeof ERROR_CODE];

/** 从未知异常中提取可读信息：结构化 AppError、Error 与字符串统一处理 */
export function errText(e: unknown): string {
  if (e && typeof e === 'object' && 'message' in e) {
    const msg = (e as { message?: unknown }).message;
    if (typeof msg === 'string') return msg;
  }
  return e instanceof Error ? e.message : String(e);
}

/** 解析 Tauri 命令的 IPC 错误，返回稳定错误码与可读文案 */
export function parseIpcError(e: unknown): { code: ErrorCode | null; message: string } {
  const code =
    e && typeof e === 'object' && 'code' in e && typeof (e as { code?: unknown }).code === 'string'
      ? ((e as { code: string }).code as ErrorCode)
      : null;
  return { code, message: errText(e) };
}

/** 传输是否被用户取消 */
export function isTransferCancelled(e: unknown): boolean {
  return parseIpcError(e).code === ERROR_CODE.TRANSFER_CANCELLED;
}
