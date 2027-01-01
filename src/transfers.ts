/** 传输方向：上传 / 下载 */
export type TransferDirection = 'upload' | 'download';
/** 传输状态：进行中 / 成功 / 失败 / 已取消 */
export type TransferStatus = 'active' | 'success' | 'failed' | 'cancelled';

/** 一键重试 / 断点续传所需上下文，仅存本地 transfers.json，不进云同步 */
export interface TransferRetrySpec {
  sessionId: string;
  kind: 'file' | 'dir';
  /** 单文件上传=本地源文件；单文件下载=本地保存路径；目录上传=本地目录；目录下载=本地父目录 */
  localPath: string;
  /** 单文件上传=远端目标路径；单文件下载=远端源路径；目录上传=远端父目录；目录下载=远端目录 */
  remotePath: string;
  /** 目录首次传输的冲突策略，重试时改用 resume */
  conflictMode?: 'overwrite' | 'skip';
}

/** 一条进行中的传输任务（含进度、速率） */
export interface TransferItem {
  id: string;
  direction: TransferDirection;
  filename: string;
  /** 上传=远端目标路径，下载=本地保存路径 */
  targetPath: string;
  status: TransferStatus;
  transferred: number;
  total: number;
  /** 实时速率（字节/秒） */
  speed: number;
  /** 已暂停（进度与半截文件保留，可继续传输） */
  paused?: boolean;
  /** 目录传输：当前正在处理的文件（相对目录根） */
  currentFile?: string;
  /** 目录传输：已处理文件数 */
  filesDone?: number;
  /** 目录传输：文件总数 */
  filesTotal?: number;
  error?: string;
  retry?: TransferRetrySpec;
}

export interface TransferProgressExtras {
  currentFile?: string;
  filesDone?: number;
  filesTotal?: number;
}

/** 持久化的历史记录（仅文件名 + 结果，不含大小/耗时/时间） */
export interface TransferRecord {
  id: string;
  direction: TransferDirection;
  filename: string;
  status: Exclude<TransferStatus, 'active'>;
  error?: string | null;
  retry?: TransferRetrySpec | null;
}

type Listener = () => void;

let items: TransferItem[] = [];
const listeners = new Set<Listener>();
/** 每个任务上一次进度采样，用于计算实时速率 */
const lastSamples = new Map<string, { bytes: number; time: number }>();

function emit() {
  for (const fn of listeners) fn();
}

export function subscribeTransfers(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function getTransfers(): TransferItem[] {
  return items;
}

/** 新建一条进行中任务，返回 task id */
export function beginTransfer(
  direction: TransferDirection,
  filename: string,
  targetPath = '',
  retry?: TransferRetrySpec,
): string {
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  items = [
    {
      id,
      direction,
      filename,
      targetPath,
      status: 'active',
      transferred: 0,
      total: 0,
      speed: 0,
      retry,
    },
    ...items,
  ];
  lastSamples.set(id, { bytes: 0, time: performance.now() });
  emit();
  return id;
}

/** 更新进度并按采样间隔计算实时速率 */
export function progressTransfer(
  id: string,
  transferred: number,
  total: number,
  extras?: TransferProgressExtras,
) {
  const now = performance.now();
  const prev = lastSamples.get(id);
  let speed = 0;
  if (prev) {
    const dt = (now - prev.time) / 1000;
    if (prev.bytes === 0 && transferred > 0 && dt < 0.5) {
      // 首帧（尤其断点续传从非零偏移起步）只校准采样基准，避免瞬时速度虚高
      lastSamples.set(id, { bytes: transferred, time: now });
      speed = 0;
    } else if (dt >= 0.12) {
      speed = Math.max(0, (transferred - prev.bytes) / dt);
      lastSamples.set(id, { bytes: transferred, time: now });
    } else {
      speed = items.find((i) => i.id === id)?.speed ?? 0;
    }
  }
  items = items.map((it) =>
    it.id === id ? { ...it, transferred, total, speed, ...extras } : it,
  );
  emit();
}

/** 标记任务暂停/恢复，并重置速率采样基准避免暂停时长拉低速度 */
export function setTransferPaused(id: string, paused: boolean) {
  const it = items.find((i) => i.id === id && i.status === 'active');
  if (!it) return;
  items = items.map((i) => (i.id === id ? { ...i, paused, speed: 0 } : i));
  lastSamples.set(id, { bytes: it.transferred, time: performance.now() });
  emit();
}

/** 标记任务结束 */
export function finishTransfer(
  id: string,
  status: Exclude<TransferStatus, 'active'>,
  error?: string,
) {
  lastSamples.delete(id);
  items = items.map((it) =>
    it.id === id ? { ...it, status, error, speed: 0 } : it,
  );
  emit();
}

/** 用持久化的历史记录初始化列表（保留进行中任务在最前） */
export function hydrateTransfers(records: TransferRecord[]) {
  const active = items.filter((i) => i.status === 'active');
  const history: TransferItem[] = records.map((r) => ({
    id: r.id,
    direction: r.direction,
    filename: r.filename,
    targetPath: '',
    status: r.status,
    transferred: 0,
    total: 0,
    speed: 0,
    error: r.error ?? undefined,
    retry: r.retry ?? undefined,
  }));
  items = [...active, ...history];
  emit();
}

/** 取出可持久化的历史记录（不含进行中任务） */
export function persistableRecords(): TransferRecord[] {
  return items
    .filter((i) => i.status !== 'active')
    .map((i) => ({
      id: i.id,
      direction: i.direction,
      filename: i.filename,
      status: i.status as Exclude<TransferStatus, 'active'>,
      error: i.error ?? null,
      retry: i.retry ?? null,
    }));
}

/** 从列表移除一条历史记录（用于重试时替换旧失败项） */
export function removeTransfer(id: string) {
  items = items.filter((i) => i.id !== id);
  emit();
}

/** 清空历史记录，保留进行中任务 */
export function clearHistoryTransfers() {
  items = items.filter((i) => i.status === 'active');
  emit();
}
