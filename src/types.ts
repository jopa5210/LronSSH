export interface Session {
  id: string;
  ip: string;
  /** 连接名称：显示在标签上；为空时回退显示 IP */
  name?: string;
  user: string;
  port: number;
  osHint?: string;
  nic?: string;
  note?: string;
  authType?: 'key' | 'password';
  keyPath?: string;
  passwordSaved?: boolean;
  passphraseSaved?: boolean;
  /** 所属文件夹 id；为空表示未分组 */
  folderId?: string;
}

export interface Folder {
  id: string;
  name: string;
  /** 父目录 id；为空表示根目录。支持多级嵌套，旧配置无此字段即视为根目录 */
  parentId?: string;
}

export interface MetricBar {
  percent: number;
  usedLabel: string;
  totalLabel: string;
}

export interface ProcessRow {
  pid: number;
  rss: string;      // 例如 "338.1M"
  pcpu: string;     // 例如 "12.4"
  comm: string;
}

export interface ListenEndpoint {
  ip: string;
  port: string;
  protocol: string;
}

/** 进程与网络列表行：以进程为主视角，网络信息按 PID / 监听端口关联 */
export interface ProcessNetworkRow {
  pid: number;
  user: string;
  cpu: string;
  mem: string;
  name: string;
  listenIp: string;
  port: string;
  protocol: string;
  ipCount: number;
  connCount: number;
  txRate: string;
  rxRate: string;
  txTotal: string;
  rxTotal: string;
  extraListens: ListenEndpoint[];
}

export interface ProcessNetworkSnapshot {
  rows: ProcessNetworkRow[];
  /** 权限或能力不足时的简短降级说明；为空表示数据完整 */
  notice: string;
}

export interface ProcessConnection {
  protocol: string;
  localAddr: string;
  remoteAddr: string;
  state: string;
}

export interface ProcessDetail {
  pid: number;
  name: string;
  exe: string;
  cwd: string;
  cmd: string;
  env: string[];
  connCount: number;
  connections: ProcessConnection[];
}

/** 从侧栏 Top5 点入进程标签时传递的自动选中目标 */
export interface ProcessTarget {
  pid: number;
  name: string;
  seq: number;
}

export interface SystemMetrics {
  uptime: string;
  load: [string, string, string];
  cpu: MetricBar;
  mem: MetricBar;
  swap: MetricBar;
  disk: MetricBar;
  net: {
    name: string;
    rxRate: string;
    txRate: string;
    rxTotal: string;
    txTotal: string;
  };
  processes: ProcessRow[];
}

export interface CpuTimeRow {
  user: string;
  system: string;
  nice: string;
  idle: string;
}

export interface CpuTimeRow2 {
  io: string;
  irq: string;
  softirq: string;
  realtime: string;
}

export interface SystemInfo {
  hostname: string;
  os: string;
  kernel: string;
  kernelVersion: string;
  arch: string;
  cpuModel: string;
  cpuCores: string;
  cpuFreq: string;
  cpuCache: string;
  bogoMips: string;
  cpuTimes1: CpuTimeRow;
  cpuTimes2: CpuTimeRow2;
  memory: { type: string; total: string; used: string; percent: string; free: string }[];
  nics: { name: string; txTotal: string; txRate: string; rxTotal: string; rxRate: string; errors: string }[];
  filesystems: { name: string; size: string; used: string; percent: string; avail: string; mount: string }[];
}

/** 系统信息中按 2 秒节拍刷新的动态部分 */
export interface SystemInfoDynamic {
  cpuTimes1: CpuTimeRow;
  cpuTimes2: CpuTimeRow2;
  memory: SystemInfo['memory'];
  nics: SystemInfo['nics'];
  filesystems: SystemInfo['filesystems'];
}

export interface SftpEntry {
  name: string;
  size: string;
  type: 'd' | 'f' | 'l';
  modified: string;
  permissions: string;
  owner: string;
}

/** 远端单文件元信息快照，用于在线编辑器检测外部变更 */
export interface RemoteFileStat {
  /** 文件存在且不是目录 */
  exists: boolean;
  size: number;
  /** SFTP mtime（Unix 秒）；服务端未提供时为 null */
  mtime: number | null;
}

/** 服务端主机公钥信息 */
export interface HostKeyInfo {
  fingerprint: string;
  keyType: string;
  pubkeyLine: string;
}

/** 主机密钥校验结果：known / new / changed */
export interface HostKeyCheck {
  hostKey: string;
  status: 'known' | 'new' | 'changed';
  current: HostKeyInfo;
  oldFingerprint?: string | null;
}

/** 后端功能设置（落盘 settings.json，新建连接生效；部分即时生效） */
export interface ServerSettings {
  /** 保活心跳间隔（秒），0 表示关闭 */
  keepalive: number;
  /** 连接超时（秒） */
  connectTimeout: number;
  /** 断线自动重连 */
  autoReconnect: boolean;
  /** 同名文件冲突策略：overwrite / skip / ask */
  conflict: 'overwrite' | 'skip' | 'ask';
  /** SFTP 显示隐藏文件 */
  showHidden: boolean;
  /** 终端回滚行数 */
  scrollback: number;
  /** 终端左键选中即复制、右键点击粘贴（X11/PuTTY 风格） */
  terminalMouseCopyPaste: boolean;
}

/** 一条已信任主机记录：[hostKey, 公钥行] */
export type KnownHostEntry = [string, string];

/** WebDAV 云端同步配置（落盘 webdav_config.json，仅同步会话与分组） */
export type ConflictPolicy = 'ask' | 'autoCopy';
export type SyncConflictChoice = 'keepLocal' | 'keepRemote' | 'keepBoth';

export interface WebdavConfig {
  enabled: boolean;
  url: string;
  username: string;
  password: string;
  autoSync: boolean;
  intervalSecs: number;
  conflictPolicy: ConflictPolicy;
}

/** 一条待人工裁决的同步冲突（不含凭据明文） */
export interface SyncConflict {
  key: string;
  kind: 'session' | 'folder' | 'credential';
  name: string;
  conflictType: 'both-modified' | 'delete-vs-edit';
  base: Record<string, unknown> | null;
  local: Record<string, unknown> | null;
  remote: Record<string, unknown> | null;
}

/** 一次 WebDAV 同步的结果 */
export interface WebdavSyncResult {
  status: 'merged' | 'conflict';
  action: 'uploaded' | 'downloaded' | 'up-to-date' | 'conflict';
  changed: boolean;
  sessions: Session[];
  folders: Folder[];
  message: string;
  conflicts: SyncConflict[];
}

/** 一条 SFTP 路径收藏（按主机 ip:port@user 隔离，仅本地保存，不参与 WebDAV 同步） */
export interface SftpBookmark {
  id: string;
  /** 规范化绝对路径，如 "/var/www/html"；根目录为 "/" */
  path: string;
  /** 可选显示名；为空时回退为路径最后一段目录名 */
  label?: string | null;
  createdAt: number;
}

/** 主机标识 -> 收藏列表 */
export type SftpBookmarks = Record<string, SftpBookmark[]>;

/** 单条收藏路径的可达性检测结果 */
export interface BookmarkCheck {
  path: string;
  ok: boolean;
  reason?: 'not_found' | 'not_dir' | 'permission_denied' | 'offline' | 'timeout';
}

export type TabKind = 'terminal' | 'sysinfo' | 'process';

export interface AppTab {
  id: string;
  sessionId: string;
  kind: TabKind;
  title: string;
}

