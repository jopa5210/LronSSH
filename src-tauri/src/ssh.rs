use anyhow::{anyhow, bail, Context, Result};
use russh::client::{self, Config, Handler};
use russh::keys::{
    load_secret_key, HashAlg, PrivateKeyWithHashAlg, PublicKey, PublicKeyOrCertificate,
};
use russh::{ChannelMsg, Disconnect};
use russh_sftp::client::SftpSession;
use russh_sftp::protocol::OpenFlags;
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::io::SeekFrom;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::ipc::Channel as IpcChannel;
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio::sync::{mpsc, watch};
use zeroize::Zeroizing;

use crate::app_error::{
    AuthPasswordError, SessionNotConnectedError, StaleConnectionError, TransferCancelledError,
};
use crate::credentials;
use crate::metrics::{
    format_permissions, format_unix_secs, human_size, make_bar, netdev_for, parse_cpu_info,
    parse_df_root, parse_id_maps, parse_load, parse_meminfo, parse_proc_cpu, parse_process_detail,
    parse_process_network, parse_system_info_dynamic, parse_uptime, split_sections, MetricBar,
    NetSummary, ProcessDetail, ProcessNetworkSnapshot, SystemInfo, SystemInfoDynamic,
    SystemMetrics,
};
use crate::store;

/// 收藏路径可达性检测结果；reason 仅用于展示具体失效原因
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BookmarkCheck {
    pub path: String,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// 单文件元信息快照，供在线编辑器比对远端是否被外部修改
#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteFileStat {
    /// 文件存在且不是目录
    pub exists: bool,
    pub size: u64,
    /// SFTP mtime（Unix 秒）；服务端未提供时为 None
    pub mtime: Option<u64>,
}

fn is_sftp_not_found(err: &impl std::fmt::Display) -> bool {
    let msg = format!("{err}").to_lowercase();
    msg.contains("no such file") || msg.contains("nosuchfile") || msg.contains("not found")
}

fn classify_bookmark_error(err: &impl std::fmt::Display) -> &'static str {
    if is_sftp_not_found(err) {
        "not_found"
    } else {
        "permission_denied"
    }
}

/// 分块传输的块大小：每读写一块推送一次进度，兼顾吞吐与进度刷新频率
const TRANSFER_CHUNK: usize = 64 * 1024;

/// 在线文本编辑器允许打开的最大文件大小（2MB），避免误打开二进制或超大文件
const MAX_EDIT_FILE_SIZE: u64 = 2 * 1024 * 1024;

/// 目录递归传输的保护上限：超过则中止，避免误拖整个磁盘
const MAX_DIR_DEPTH: usize = 32;
const MAX_DIR_ENTRIES: usize = 5000;

/// 建连后向交互 shell 注入的一次性彩色输出初始化命令。
/// 远端 .bashrc 常把 `ls --color=auto` 注释掉，导致终端输出全为默认前景色，
/// 看不到配置的 ANSI 配色板。alias 无法跨进程继承，也不应改动远端配置文件，
/// 因此由客户端在 shell 就绪后注入内存别名 + LS_COLORS，随后清屏，用户无感。
/// 用 `;` 而非 `&&` 串联，确保末尾 `stty echo` 一定恢复终端回显。
const SHELL_COLOR_INIT: &str = concat!(
    "stty -echo 2>/dev/null; ",
    "export LS_COLORS='rs=0:di=01;34:ln=01;36:ex=01;32:*.tar=01;31:*.tgz=01;31:*.zip=01;31:*.gz=01;31:*.xz=01;31:*.bz2=01;31:*.7z=01;31:*.rar=01;31:*.sh=01;32:*.py=01;32:*.js=01;33:*.ts=01;33:*.json=01;33:*.md=01;36:*.log=00;36:*.conf=01;33:*.yml=01;33:*.yaml=01;33:*.xml=01;33:*.sql=01;35:*.png=01;35:*.jpg=01;35:*.jpeg=01;35:*.gif=01;35:*.svg=01;35:*.pdf=01;35'; ",
    "alias ls='ls --color=auto'; ",
    "alias grep='grep --color=auto'; ",
    "alias egrep='egrep --color=auto'; ",
    "alias fgrep='fgrep --color=auto'; ",
    "alias diff='diff --color=auto'; ",
    "alias tree='tree -C'; ",
    "printf '\\033[2J\\033[H'; ",
    "stty echo 2>/dev/null\r",
);

/// 单个传输任务的运行控制状态：运行 / 暂停 / 取消
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TransferSignal {
    Running,
    Paused,
    Cancelled,
}

/// 等待取消信号；暂停变化会唤醒循环但不触发取消
async fn wait_cancel(rx: &mut Option<watch::Receiver<TransferSignal>>) {
    match rx.as_mut() {
        Some(r) => loop {
            if *r.borrow() == TransferSignal::Cancelled {
                return;
            }
            match r.changed().await {
                Ok(()) => continue,
                Err(_) => std::future::pending::<()>().await,
            }
        },
        None => std::future::pending::<()>().await,
    }
}

/// 若处于暂停状态则阻塞等待恢复；若期间收到取消则返回 true
async fn wait_if_paused(rx: &mut Option<watch::Receiver<TransferSignal>>) -> bool {
    let Some(r) = rx.as_mut() else {
        return false;
    };
    loop {
        let signal = *r.borrow();
        match signal {
            TransferSignal::Cancelled => return true,
            TransferSignal::Paused => match r.changed().await {
                Ok(()) => continue,
                Err(_) => std::future::pending::<()>().await,
            },
            TransferSignal::Running => return false,
        }
    }
}

/// 服务端主机公钥信息（用于首次连接 / 密钥变更的指纹确认）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostKeyInfo {
    /// OpenSSH 标准指纹，如 "SHA256:xxxx"
    pub fingerprint: String,
    /// 密钥算法，如 "ssh-ed25519"
    pub key_type: String,
    /// 公钥行（不含主机前缀），用于写入 known_hosts
    pub pubkey_line: String,
}

/// 主机密钥校验结果
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostKeyCheck {
    /// known_hosts 的主机键（host 或 [host]:port）
    pub host_key: String,
    /// "known"（已知且匹配）/ "new"（首次）/ "changed"（指纹变更）
    pub status: String,
    /// 服务端当前公钥信息
    pub current: HostKeyInfo,
    /// 仅 changed 时有值：本地已保存的旧指纹
    pub old_fingerprint: Option<String>,
}

/// 从公钥行计算 OpenSSH SHA256 指纹
fn pubkey_fingerprint(line: &str) -> Option<String> {
    let pk = PublicKey::from_openssh(line).ok()?;
    Some(pk.fingerprint(HashAlg::Sha256).to_string())
}

/// 把 PublicKeyOrCertificate 转成 HostKeyInfo
fn host_key_info(key: &PublicKeyOrCertificate) -> HostKeyInfo {
    let pk = key.public_key();
    HostKeyInfo {
        fingerprint: pk.fingerprint(HashAlg::Sha256).to_string(),
        key_type: pk.algorithm().to_string(),
        pubkey_line: pk.to_openssh().unwrap_or_default(),
    }
}

/// 校验策略：
/// - Strict：只接受与已保存 known_hosts 指纹一致的服务端公钥
/// - Probe：先握手拿到服务端公钥信息（通过 probe_tx 回传），再主动断开；不做校验
/// - Permissive：仅用于「测试连接」等不落库场景，仍会校验已保存的主机密钥
struct ClientHandler {
    /// 期望指纹（SHA256:...）；None 表示放行
    expected_fingerprint: Option<String>,
    /// 探测模式：把服务端公钥信息回传给调用方
    probe_tx: Option<mpsc::UnboundedSender<HostKeyInfo>>,
}

impl ClientHandler {
    fn strict(fingerprint: String) -> Self {
        Self {
            expected_fingerprint: Some(fingerprint),
            probe_tx: None,
        }
    }

    /// 已保存主机密钥则严格校验，未保存则放行（测试连接用）
    fn for_test(expected_fingerprint: Option<String>) -> Self {
        Self {
            expected_fingerprint,
            probe_tx: None,
        }
    }

    fn probe(tx: mpsc::UnboundedSender<HostKeyInfo>) -> Self {
        Self {
            expected_fingerprint: None,
            probe_tx: Some(tx),
        }
    }

    /// 仅用于集成测试：不做任何主机密钥校验
    #[cfg(test)]
    fn permissive() -> Self {
        Self {
            expected_fingerprint: None,
            probe_tx: None,
        }
    }
}

impl Handler for ClientHandler {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        key: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        let info = host_key_info(key);
        if let Some(tx) = &self.probe_tx {
            let _ = tx.send(info);
            return Ok(true); // 允许握手完成以拿到完整公钥，随后 probe 主动断开
        }
        match &self.expected_fingerprint {
            Some(expected) => Ok(expected == &info.fingerprint),
            None => Ok(true),
        }
    }
}

enum ShellCmd {
    Data(Vec<u8>),
    Resize(u32, u32),
    Quit,
}

struct Active {
    handle: Arc<client::Handle<ClientHandler>>,
    tx: mpsc::UnboundedSender<ShellCmd>,
    /// 前端每次挂载 TerminalPane 分配的递增连接代次；用于杜绝孤儿连接占坑
    conn_id: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SftpEntry {
    pub name: String,
    pub size: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub modified: String,
    pub permissions: String,
    pub owner: String,
}

type ActiveMap = Arc<Mutex<HashMap<String, Active>>>;
type CpuSample = Arc<Mutex<Option<(u64, u64, u64)>>>;
type NetSample = Arc<Mutex<Option<(String, u64, u64, u64)>>>;

/// 传输进度事件（通过 Tauri Channel 实时推送给前端）
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferProgress {
    pub transferred: u64,
    pub total: u64,
    /// 目录传输时当前正在处理的文件（相对目录根的路径）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_file: Option<String>,
    /// 目录传输时已处理的文件数（含跳过与失败）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub files_done: Option<usize>,
    /// 目录传输时的文件总数
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub files_total: Option<usize>,
}

/// 进度出口：生产路径包装 Tauri Channel，测试路径包装 mpsc
type ProgressSink = Arc<dyn Fn(TransferProgress) + Send + Sync>;

/// 目录传输冲突策略：目录级一次询问后统一应用（合并而非镜像，不删除目标端多余文件）
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DirConflictMode {
    Overwrite,
    Skip,
    /// 断点续传重试：大小一致的文件跳过，半截文件从断点续传，缺失文件正常传输
    Resume,
}

impl DirConflictMode {
    pub fn parse(raw: &str) -> Result<Self> {
        match raw {
            "skip" => Ok(Self::Skip),
            "resume" => Ok(Self::Resume),
            "overwrite" | "" => Ok(Self::Overwrite),
            other => bail!("未知的目录冲突策略: {other}"),
        }
    }
}

/// 计算可续传的字节偏移：仅当目标已存在且是源文件的严格前缀（0 < len < total）时续传。
/// 目标已完整或更大时返回 0，交给调用方覆盖重写，避免尾部残留脏数据。
fn resume_offset(existing: Option<u64>, total: u64) -> u64 {
    match existing {
        Some(n) if n > 0 && n < total => n,
        _ => 0,
    }
}

/// 目录传输结束汇总；单个子文件失败不中止整体，由 failures 列出明细
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirTransferResult {
    pub files_done: usize,
    pub files_failed: usize,
    pub skipped: usize,
    pub total_bytes: u64,
    pub failures: Vec<String>,
}

/// 目录扫描结果中的一个条目（相对目录根的斜杠路径）
#[derive(Debug, Clone)]
struct DirEntryTask {
    rel: String,
    is_dir: bool,
}

/// 目录传输进度发射器：累计字节 = 已完成文件字节 + 当前文件已传字节
#[derive(Clone)]
struct DirProgress<'a> {
    sink: &'a ProgressSink,
    total: u64,
    files_done: usize,
    files_total: usize,
}

impl DirProgress<'_> {
    fn emit(&self, base_done: u64, chunk: u64, rel: &str) {
        (self.sink)(TransferProgress {
            transferred: base_done + chunk,
            total: self.total,
            current_file: Some(rel.to_string()),
            files_done: Some(self.files_done),
            files_total: Some(self.files_total),
        });
    }
}

/// 判断本地路径类型，供拖放分流（文件走并发池，目录走递归传输）
pub fn local_path_kind(path: &str) -> Result<String> {
    let meta =
        std::fs::symlink_metadata(path).with_context(|| format!("无法读取本地路径: {path}"))?;
    if meta.file_type().is_symlink() {
        Ok("symlink".into())
    } else if meta.is_dir() {
        Ok("dir".into())
    } else {
        Ok("file".into())
    }
}

type ControlMap = Arc<Mutex<HashMap<String, watch::Sender<TransferSignal>>>>;

/// session_id -> (uid->用户名, gid->组名)，缓存远端 /etc/passwd 与 /etc/group 的解析结果
type IdMaps = Arc<Mutex<HashMap<String, (HashMap<u32, String>, HashMap<u32, String>)>>>;

/// session_id -> 最新期望的连接代次（conn_id）；用于丢弃后完成的孤儿 connect
type DesiredConn = Arc<Mutex<HashMap<String, u64>>>;

pub struct SshManager {
    active: ActiveMap,
    last_cpu: CpuSample,
    last_net: NetSample,
    controls: ControlMap,
    id_maps: IdMaps,
    desired: DesiredConn,
}

impl SshManager {
    pub fn new() -> Self {
        Self {
            active: Arc::new(Mutex::new(HashMap::new())),
            last_cpu: Arc::new(Mutex::new(None)),
            last_net: Arc::new(Mutex::new(None)),
            controls: Arc::new(Mutex::new(HashMap::new())),
            id_maps: Arc::new(Mutex::new(HashMap::new())),
            desired: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    /// 注册一个传输任务的控制通道，返回接收端供传输循环监听
    fn register_control(&self, transfer_id: &str) -> watch::Receiver<TransferSignal> {
        let (tx, rx) = watch::channel(TransferSignal::Running);
        self.controls
            .lock()
            .unwrap()
            .insert(transfer_id.to_string(), tx);
        rx
    }

    fn unregister_control(&self, transfer_id: &str) {
        self.controls.lock().unwrap().remove(transfer_id);
    }

    /// 根据设置生成 SSH 客户端配置：保活心跳间隔（0 表示关闭）
    fn connect_config() -> Config {
        let mut config = Config::default();
        config.inactivity_timeout = None;
        let keepalive = store::load_settings().map(|s| s.keepalive).unwrap_or(0);
        config.keepalive_interval = if keepalive > 0 {
            Some(Duration::from_secs(keepalive.clamp(5, 300)))
        } else {
            None
        };
        config
    }

    /// 请求取消指定传输任务；传输循环在读写间隙检测到后中止并清理半成品
    pub fn cancel_transfer(&self, transfer_id: &str) {
        if let Some(tx) = self.controls.lock().unwrap().get(transfer_id) {
            let _ = tx.send(TransferSignal::Cancelled);
        }
    }

    /// 暂停 / 恢复指定传输任务；暂停时保留当前半截文件与进度，恢复后从断点无缝续写
    pub fn set_paused(&self, transfer_id: &str, paused: bool) {
        if let Some(tx) = self.controls.lock().unwrap().get(transfer_id) {
            if *tx.borrow() == TransferSignal::Cancelled {
                return;
            }
            let _ = tx.send(if paused {
                TransferSignal::Paused
            } else {
                TransferSignal::Running
            });
        }
    }

    /// 探测远端主机公钥并与 known_hosts 比对，返回 known / new / changed；
    /// 只握手拿公钥后立即断开，不认证、不落库。
    pub async fn check_host_key(&self, session_id: &str) -> Result<HostKeyCheck> {
        let session = store::load_sessions()?
            .into_iter()
            .find(|s| s.id == session_id)
            .ok_or_else(|| anyhow!("会话不存在: {session_id}"))?;
        let host_key = store::host_key(&session.ip, session.port);
        let (tx, mut rx) = mpsc::unbounded_channel::<HostKeyInfo>();
        let mut config = Config::default();
        config.inactivity_timeout = None;
        let handle = client::connect(
            Arc::new(config),
            (session.ip.as_str(), session.port),
            ClientHandler::probe(tx),
        )
        .await
        .with_context(|| format!("无法连接 {}:{}", session.ip, session.port))?;
        // 探测已完成密钥交换，主动断开，不做认证
        let _ = handle
            .disconnect(Disconnect::ByApplication, "", "English")
            .await;
        let current = rx
            .try_recv()
            .map_err(|_| anyhow!("未能获取服务器主机公钥"))?;

        let stored = store::lookup_host_key(&host_key)?;
        let (status, old_fingerprint) = match stored {
            None => ("new", None),
            Some(line) => {
                let old_fp = pubkey_fingerprint(&line);
                if old_fp.as_deref() == Some(current.fingerprint.as_str()) {
                    ("known", None)
                } else {
                    ("changed", old_fp)
                }
            }
        };
        Ok(HostKeyCheck {
            host_key,
            status: status.to_string(),
            current,
            old_fingerprint,
        })
    }

    /// 用户确认后写入 / 更新 known_hosts；校验公钥行合法后再落库
    pub fn trust_host_key(&self, host_key: &str, pubkey_line: &str) -> Result<()> {
        if pubkey_fingerprint(pubkey_line).is_none() {
            bail!("主机公钥格式无效");
        }
        store::trust_host_key(host_key, pubkey_line)
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn connect(
        &self,
        session_id: String,
        conn_id: u64,
        on_data: IpcChannel<String>,
        on_state: IpcChannel<String>,
        cols: u32,
        rows: u32,
        password: Option<String>,
        remember_password: bool,
    ) -> Result<()> {
        let password = password.filter(|p| !p.is_empty()).map(Zeroizing::new);
        let session = store::load_sessions()?
            .into_iter()
            .find(|s| s.id == session_id)
            .ok_or_else(|| anyhow!("会话不存在: {session_id}"))?;

        // 后端强制校验：known_hosts 中必须已有该主机指纹，否则拒绝建连。
        // 前端正常流程会先 check_host_key → 弹窗确认 → trust_host_key → connect。
        let host_key = store::host_key(&session.ip, session.port);
        let expected = store::lookup_host_key(&host_key)?
            .and_then(|line| pubkey_fingerprint(&line))
            .ok_or_else(|| anyhow!("主机密钥未确认，请先确认主机指纹"))?;

        // 登记本次连接为「期望连接」：同一 session 后发起的 connect 会覆盖它，
        // 这样先发起但后完成的孤儿 connect 在建连完成后会被识别并丢弃，不会占坑 active。
        self.desired
            .lock()
            .unwrap()
            .insert(session_id.clone(), conn_id);

        let config = Self::connect_config();
        let timeout_secs = store::load_settings()
            .map(|s| s.connect_timeout)
            .unwrap_or(15)
            .clamp(1, 120);
        let mut handle = tokio::time::timeout(
            Duration::from_secs(timeout_secs),
            client::connect(
                Arc::new(config),
                (session.ip.as_str(), session.port),
                ClientHandler::strict(expected),
            ),
        )
        .await
        .map_err(|_| anyhow!("连接超时（{timeout_secs} 秒），请检查网络或主机地址"))?
        .map_err(|e| {
            if matches!(e, russh::Error::UnknownKey) {
                anyhow!("主机密钥与已保存记录不符，连接已拒绝（如服务器重装请重新确认指纹）")
            } else {
                anyhow!("{e}").context(format!("无法连接 {}:{}", session.ip, session.port))
            }
        })?;

        let ok = authenticate_with(
            &mut handle,
            &session,
            password.as_deref().map(|p| p.as_str()),
            None,
        )
        .await?;
        if !ok {
            bail!("认证失败：请检查用户名、认证方式、私钥路径或登录密码");
        }

        // 勾选「记住密码」并在本次认证成功后，才把临时密码写入加密密库。
        // 保存失败不影响已建立的 SSH 连接，仅跳过 passwordSaved 标记。
        if remember_password {
            if let Some(pw) = password.as_deref() {
                if credentials::set(credentials::KIND_PASSWORD, &session_id, pw.as_str()).is_ok() {
                    let _ = store::set_password_saved(&session_id, true);
                }
            }
        }

        let mut channel = handle.channel_open_session().await?;
        channel
            .request_pty(false, "xterm-256color", cols, rows, 0, 0, &[])
            .await?;
        channel.exec(true, "bash -l").await?;

        // 建连是异步的：期间可能有更新的 connect 发起并登记了更大的 conn_id。
        // 在锁内做代次校验并落位：只有仍是期望连接才占坑 active，否则作为孤儿连接直接丢弃。
        // 若已有旧连接，通知其 shell 循环退出，避免残留连接往旧 on_data channel 推数据。
        let handle = Arc::new(handle);
        let (tx, mut rx) = mpsc::unbounded_channel::<ShellCmd>();
        // 建连是异步的：期间可能有更新的 connect 发起并登记了更大的 conn_id。
        // 在 active + desired 同一临界区内校验并落位：只有仍是期望连接才占坑，
        // 否则作为孤儿连接丢弃（绝不覆盖 active），也避免旧连接残留往旧 on_data 推数据。
        let is_orphan = {
            let mut active = self.active.lock().unwrap();
            let desired = self.desired.lock().unwrap();
            if desired.get(&session_id) != Some(&conn_id) {
                true
            } else {
                if let Some(old) = active.insert(
                    session_id.clone(),
                    Active {
                        handle: Arc::clone(&handle),
                        tx,
                        conn_id,
                    },
                ) {
                    let _ = old.tx.send(ShellCmd::Quit);
                }
                false
            }
        };
        // 锁已全部释放，才执行 await；避免 MutexGuard 跨 await 导致 future 非 Send
        if is_orphan {
            let _ = channel.close().await;
            tokio::spawn(async move {
                let _ = handle
                    .disconnect(Disconnect::ByApplication, "", "English")
                    .await;
            });
            return Ok(());
        }

        let ch_data = on_data.clone();
        let ch_state = on_state.clone();
        let state_label = "connected".to_string();
        tokio::spawn(async move {
            let _ = ch_state.send(state_label);
            // 首次收到服务端输出即视为交互 shell 已就绪，注入一次性彩色别名初始化
            let mut color_injected = false;
            loop {
                tokio::select! {
                    Some(cmd) = rx.recv() => match cmd {
                        ShellCmd::Data(bytes) => {
                            if channel.data_bytes(bytes).await.is_err() {
                                break;
                            }
                        }
                        ShellCmd::Resize(c, r) => {
                            let _ = channel.window_change(c, r, 0, 0).await;
                        }
                        ShellCmd::Quit => break,
                    },
                    msg = channel.wait() => match msg {
                        Some(ChannelMsg::Data { data }) => {
                            let text = String::from_utf8_lossy(&data).into_owned();
                            if ch_data.send(text).is_err() {
                                break;
                            }
                            if !color_injected {
                                color_injected = true;
                                let _ = channel.data_bytes(SHELL_COLOR_INIT.as_bytes().to_vec()).await;
                            }
                        }
                        Some(ChannelMsg::ExitStatus { .. }) | None => break,
                        _ => {}
                    }
                }
            }
            let _ = ch_state.send("disconnected".to_string());
        });

        Ok(())
    }

    pub fn write(&self, session_id: &str, conn_id: u64, data: String) -> Result<()> {
        let guard = self.active.lock().unwrap();
        let a = guard.get(session_id).ok_or_else(|| anyhow!("未连接"))?;
        if a.conn_id != conn_id {
            bail!(StaleConnectionError);
        }
        a.tx.send(ShellCmd::Data(data.into_bytes()))
            .map_err(|_| anyhow!("会话通道已关闭"))?;
        Ok(())
    }

    pub fn resize(&self, session_id: &str, conn_id: u64, cols: u32, rows: u32) -> Result<()> {
        let guard = self.active.lock().unwrap();
        let a = guard.get(session_id).ok_or_else(|| anyhow!("未连接"))?;
        if a.conn_id != conn_id {
            bail!(StaleConnectionError);
        }
        let _ = a.tx.send(ShellCmd::Resize(cols, rows));
        Ok(())
    }

    pub fn disconnect(&self, session_id: &str, conn_id: u64) -> Result<()> {
        // 只有「期望连接」与本次 cleanup 的代次一致时才真正断开；
        // 旧组件卸载的 cleanup 携带过期 conn_id，不能误删新挂载组件刚建立的连接。
        {
            let mut desired = self.desired.lock().unwrap();
            // 有代次登记时，只有匹配最新 conn_id 的 cleanup 才真正断开；
            // 无登记（如测试直接构造 active）则放行，按 active 的 conn_id 校验。
            if let Some(&cur) = desired.get(session_id) {
                if cur != conn_id {
                    return Ok(());
                }
                desired.remove(session_id);
            }
        }
        self.id_maps.lock().unwrap().remove(session_id);
        if let Some(a) = self.active.lock().unwrap().remove(session_id) {
            if a.conn_id != conn_id {
                // active 已是更新的代次，不要动它
                return Ok(());
            }
            let _ = a.tx.send(ShellCmd::Quit);
            tokio::spawn(async move {
                let _ = a
                    .handle
                    .disconnect(Disconnect::ByApplication, "", "English")
                    .await;
            });
        }
        Ok(())
    }

    async fn handle_clone(&self, session_id: &str) -> Result<Arc<client::Handle<ClientHandler>>> {
        let guard = self.active.lock().unwrap();
        guard
            .get(session_id)
            .map(|a| Arc::clone(&a.handle))
            .ok_or_else(|| SessionNotConnectedError(session_id.into()).into())
    }

    async fn exec_once(&self, session_id: &str, cmd: &str) -> Result<String> {
        let handle = self.handle_clone(session_id).await?;
        let mut ch = handle.channel_open_session().await?;
        ch.exec(true, cmd).await?;
        let mut out = Vec::new();
        while let Some(msg) = ch.wait().await {
            if let ChannelMsg::Data { data } = msg {
                out.extend_from_slice(&data);
            }
        }
        Ok(String::from_utf8_lossy(&out).into_owned())
    }

    /// 懒加载并缓存远端 uid/gid -> 用户名/组名映射。
    /// SFTP 协议通常只返回数字 uid/gid（OpenSSH sftp-server 不附带 user/group 字符串），
    /// 因此通过 SSH 读取 /etc/passwd 与 /etc/group 来还原可读名称；失败时缓存空表避免重复请求。
    async fn ensure_id_maps(
        &self,
        session_id: &str,
    ) -> (HashMap<u32, String>, HashMap<u32, String>) {
        if let Some(maps) = self.id_maps.lock().unwrap().get(session_id) {
            return maps.clone();
        }
        let (users, groups) = match self
            .exec_once(
                session_id,
                "cat /etc/passwd 2>/dev/null; echo ===GROUPS===; cat /etc/group 2>/dev/null",
            )
            .await
        {
            Ok(raw) => parse_id_maps(&raw),
            Err(_) => (HashMap::new(), HashMap::new()),
        };
        // 仅当真正解析到用户表时才缓存；失败或空结果不缓存，允许后续列目录重试，
        // 避免连接刚建立时的偶发失败把空表永久钉死成 0:0
        if !users.is_empty() {
            self.id_maps
                .lock()
                .unwrap()
                .insert(session_id.to_string(), (users.clone(), groups.clone()));
        }
        (users, groups)
    }

    pub async fn get_metrics(&self, session_id: &str) -> Result<SystemMetrics> {
        let cmd = concat!(
            "echo ===UPTIME===; cat /proc/uptime; ",
            "echo ===LOAD===; cat /proc/loadavg; ",
            "echo ===STAT===; head -1 /proc/stat; ",
            "echo ===MEM===; grep -E '^(MemTotal|MemAvailable|SwapTotal|SwapFree):' /proc/meminfo; ",
            "echo ===DF===; df -P -B1 /; ",
            "echo ===NET===; cat /proc/net/dev; ",
            "echo ===ROUTE===; ip route get 1.1.1.1 2>/dev/null | head -1; ",
            // 两帧 /proc/<pid>/stat 相隔 1 秒，用 utime+stime 差分算瞬时 CPU%。
            // ps 的 %CPU 是「进程自启动以来的平均值」，长期运行的进程几乎不变（与 top/FinalShell 的瞬时值不符）；
            // 且 ps 列对齐会产生多空格/前导空格，按空白切分易丢行。/proc 差分无此问题。
            "echo ===PS1===; cat /proc/[0-9]*/stat 2>/dev/null; ",
            "echo ===PS2===; sleep 1; cat /proc/[0-9]*/stat 2>/dev/null; ",
            "echo ===HZ===; getconf CLK_TCK; echo ===PAGE===; getconf PAGESIZE"
        );
        let raw = self.exec_once(session_id, cmd).await?;
        let sections = split_sections(&raw);
        let get = |k: &str| sections.get(k).map(|s| s.as_str()).unwrap_or("");

        let uptime = parse_uptime(get("UPTIME"));
        let load = parse_load(get("LOAD"));
        let mem_kb = parse_meminfo(get("MEM"));
        let cpu = self.parse_cpu(session_id, get("STAT"));
        let disk = parse_df_root(get("DF"));
        let nic_hint = store::load_sessions().ok().and_then(|list| {
            list.into_iter()
                .find(|s| s.id == session_id)
                .and_then(|s| s.nic)
        });
        let net = self.parse_net(session_id, get("NET"), get("ROUTE"), nic_hint);
        let hz = get("HZ").trim().parse::<u64>().unwrap_or(100).max(1);
        let page_size = get("PAGE").trim().parse::<u64>().unwrap_or(4096);
        let processes = parse_proc_cpu(get("PS1"), get("PS2"), hz, page_size);

        let mem_total = mem_kb.get("MemTotal").copied().unwrap_or(0) * 1024;
        let mem_avail = mem_kb.get("MemAvailable").copied().unwrap_or(0) * 1024;
        let swap_total = mem_kb.get("SwapTotal").copied().unwrap_or(0) * 1024;
        let swap_free = mem_kb.get("SwapFree").copied().unwrap_or(0) * 1024;

        Ok(SystemMetrics {
            uptime,
            load,
            cpu,
            mem: make_bar(mem_total.saturating_sub(mem_avail), mem_total),
            swap: make_bar(swap_total.saturating_sub(swap_free), swap_total),
            disk,
            net,
            processes,
        })
    }

    /// 采集系统信息的静态部分（OS / 内核 / CPU 型号频率缓存）加一份初始动态数据，
    /// 只在首次打开系统信息标签时调用；后续动态块由 get_system_info_dynamic 刷新。
    pub async fn get_system_info(&self, session_id: &str) -> Result<SystemInfo> {
        let cmd = concat!(
            "echo ===HOST===; hostname; ",
            "echo ===OS===; grep -E '^PRETTY_NAME=' /etc/os-release | cut -d= -f2- | tr -d '\"'; ",
            "echo ===KERNEL===; uname -srm; ",
            "echo ===CPUINFO===; cat /proc/cpuinfo; ",
            "grep -c '^processor' /proc/cpuinfo; ",
            "echo ===DTMODEL===; tr -d '\\000' < /proc/device-tree/model 2>/dev/null; echo; ",
            "echo ===CPUFREQ===; cat /sys/devices/system/cpu/cpu0/cpufreq/scaling_cur_freq 2>/dev/null || cat /sys/devices/system/cpu/cpu0/cpufreq/cpuinfo_max_freq 2>/dev/null; echo; ",
            "echo ===CPUCACHE===; cat /sys/devices/system/cpu/cpu0/cache/index*/size 2>/dev/null | tr '\\n' ' '; echo; ",
            "echo ===CPUTOPO===; cat /sys/devices/system/cpu/cpu[0-9]*/topology/thread_siblings_list 2>/dev/null"
        );
        let raw = self.exec_once(session_id, cmd).await?;
        let sections = split_sections(&raw);
        let get = |k: &str| sections.get(k).map(|s| s.as_str()).unwrap_or("");

        let kernel_line = get("KERNEL").split_whitespace().collect::<Vec<_>>();
        let (kernel, kernel_version, arch) = (
            kernel_line.first().copied().unwrap_or("Linux").to_string(),
            kernel_line.get(1).copied().unwrap_or("-").to_string(),
            kernel_line.get(2).copied().unwrap_or("-").to_string(),
        );
        let cpu = parse_cpu_info(
            get("CPUINFO"),
            get("DTMODEL"),
            get("CPUFREQ"),
            get("CPUCACHE"),
            get("CPUTOPO"),
        );
        let hostname = get("HOST").trim().to_string();
        let os = get("OS").trim().to_string();

        let dynamic = self.get_system_info_dynamic(session_id).await?;
        Ok(SystemInfo {
            hostname,
            os,
            kernel,
            kernel_version,
            arch,
            cpu_model: cpu.model,
            cpu_cores: cpu.cores_display,
            cpu_freq: cpu.freq,
            cpu_cache: cpu.cache,
            bogo_mips: cpu.bogo_mips,
            cpu_times1: dynamic.cpu_times1,
            cpu_times2: dynamic.cpu_times2,
            memory: dynamic.memory,
            nics: dynamic.nics,
            filesystems: dynamic.filesystems,
        })
    }

    /// 采集系统信息的动态部分（CPU 占用、内存与交换、网络速率、文件系统）。
    /// 两帧采样封装在同一条命令内，不触碰 last_cpu / last_net 共享差分基准，
    /// 与左侧每 2 秒的 get_metrics 互不干扰。
    pub async fn get_system_info_dynamic(&self, session_id: &str) -> Result<SystemInfoDynamic> {
        let cmd = concat!(
            "echo ===STAT1===; head -1 /proc/stat; ",
            "echo ===MEM===; grep -E '^(MemTotal|MemAvailable|SwapTotal|SwapFree):' /proc/meminfo; ",
            "echo ===NET1===; cat /proc/net/dev; ",
            "echo ===DF===; df -P -B1; ",
            "echo ===STAT2===; sleep 1; head -1 /proc/stat; ",
            "echo ===NET2===; cat /proc/net/dev"
        );
        let raw = self.exec_once(session_id, cmd).await?;
        Ok(parse_system_info_dynamic(&raw))
    }

    /// 进程与网络列表：命令内两帧相隔约 1 秒，自包含计算进程 CPU 与 socket 字节速率，
    /// 不触碰 last_cpu / last_net，与左侧每 2 秒的 get_metrics 互不干扰。
    pub async fn get_process_network(&self, session_id: &str) -> Result<ProcessNetworkSnapshot> {
        let cmd = concat!(
            "echo ===PS1===; cat /proc/[0-9]*/stat 2>/dev/null; ",
            "echo ===UID===; grep -H '^Uid:' /proc/[0-9]*/status 2>/dev/null; ",
            "echo ===PASSWD===; cat /etc/passwd 2>/dev/null; ",
            "echo ===LISTEN1===; ss -tulpn 2>/dev/null; ",
            "echo ===INET1===; ss -tinp 2>/dev/null; ",
            "echo ===PS2===; sleep 1; cat /proc/[0-9]*/stat 2>/dev/null; ",
            "echo ===LISTEN2===; ss -tulpn 2>/dev/null; ",
            "echo ===INET2===; ss -tinp 2>/dev/null; ",
            "echo ===HZ===; getconf CLK_TCK; echo ===PAGE===; getconf PAGESIZE"
        );
        let raw = self.exec_once(session_id, cmd).await?;
        Ok(parse_process_network(&raw))
    }

    /// 选中进程的详情（位置、工作目录、完整命令、环境变量与关联连接）；仅按需调用
    pub async fn get_process_detail(&self, session_id: &str, pid: u32) -> Result<ProcessDetail> {
        if pid == 0 {
            bail!("无效的进程号: {pid}");
        }
        let cmd = format!(
            concat!(
                "p={pid}; ",
                "echo ===NAME===; cat /proc/$p/comm 2>/dev/null; ",
                "echo ===EXE===; readlink -f /proc/$p/exe 2>/dev/null; ",
                "echo ===CWD===; readlink -f /proc/$p/cwd 2>/dev/null; ",
                "echo ===CMD===; tr '\\000' ' ' < /proc/$p/cmdline 2>/dev/null; echo; ",
                "echo ===ENV===; tr '\\000' '\\n' < /proc/$p/environ 2>/dev/null; echo; ",
                "echo ===LISTEN===; ss -tulpn 2>/dev/null; ",
                "echo ===CONN1===; ss -tnp 2>/dev/null; ",
                "echo ===CONN2===; ss -u -a -n -p 2>/dev/null"
            ),
            pid = pid
        );
        let raw = self.exec_once(session_id, &cmd).await?;
        parse_process_detail(&raw, pid)
            .ok_or_else(|| anyhow!("进程 {pid} 已退出或无法读取进程信息"))
    }

    /// 结束进程：仅接受数字 PID 与布尔 force，不接受任何命令文本
    pub async fn kill_process(&self, session_id: &str, pid: u32, force: bool) -> Result<()> {
        if pid <= 1 {
            bail!("无效的目标进程号: {pid}");
        }
        let flag = if force { "-KILL" } else { "-TERM" };
        let out = self
            .exec_once(session_id, &format!("kill {flag} {pid} 2>&1"))
            .await?;
        let out = out.trim();
        if out.is_empty() {
            Ok(())
        } else {
            bail!("结束进程失败：{out}");
        }
    }

    async fn open_sftp(&self, session_id: &str) -> Result<SftpSession> {
        let handle = self.handle_clone(session_id).await?;
        let channel = handle.channel_open_session().await?;
        channel.request_subsystem(true, "sftp").await?;
        let sftp = SftpSession::new(channel.into_stream()).await?;
        // 传输大文件时避免默认 10 秒无响应超时
        sftp.set_timeout(60);
        Ok(sftp)
    }

    pub async fn sftp_mkdir(&self, session_id: &str, parent: &str, name: &str) -> Result<()> {
        let name = validate_entry_name(name)?;
        let path = remote_join(parent, name);
        let sftp = self.open_sftp(session_id).await?;
        let res = sftp.create_dir(path.as_str()).await;
        let _ = sftp.close().await;
        res?;
        Ok(())
    }

    pub async fn sftp_create_file(&self, session_id: &str, parent: &str, name: &str) -> Result<()> {
        let name = validate_entry_name(name)?;
        let path = remote_join(parent, name);
        let sftp = self.open_sftp(session_id).await?;
        let res = async {
            let f = sftp.create(path.as_str()).await?;
            f.close().await?;
            Ok::<(), anyhow::Error>(())
        }
        .await;
        let _ = sftp.close().await;
        res
    }

    /// 读取远端单文件元信息快照；文件不存在时返回 exists=false，用于在线编辑器检测远端变更
    pub async fn sftp_file_stat(
        &self,
        session_id: &str,
        remote_path: &str,
    ) -> Result<RemoteFileStat> {
        let clean = remote_path.trim_end_matches('/');
        if clean.is_empty() || clean == "/" {
            bail!("不能统计根目录");
        }
        let sftp =
            match tokio::time::timeout(Duration::from_secs(5), self.open_sftp(session_id)).await {
                Ok(Ok(sftp)) => sftp,
                Ok(Err(e)) => return Err(e),
                Err(_) => bail!("获取远端文件信息超时"),
            };
        let res = async {
            match sftp.metadata(clean).await {
                Ok(meta) => Ok(RemoteFileStat {
                    exists: !meta.is_dir(),
                    size: meta.len(),
                    mtime: meta.mtime.map(|t| t as u64),
                }),
                Err(e) if is_sftp_not_found(&e) => Ok(RemoteFileStat {
                    exists: false,
                    size: 0,
                    mtime: None,
                }),
                Err(e) => Err(e.into()),
            }
        }
        .await;
        let _ = sftp.close().await;
        res
    }

    /// 读取远端文本文件（UTF-8），供在线编辑器使用；拒绝二进制与超大文件
    pub async fn sftp_read_text(&self, session_id: &str, remote_path: &str) -> Result<String> {
        let clean = remote_path.trim_end_matches('/');
        if clean.is_empty() || clean == "/" {
            bail!("不能打开根目录");
        }
        let sftp = self.open_sftp(session_id).await?;
        let res = async {
            let meta = sftp.metadata(clean).await?;
            if meta.is_dir() {
                bail!("这是一个目录，无法作为文本打开");
            }
            if meta.len() > MAX_EDIT_FILE_SIZE {
                bail!("文件超过 2MB，无法在编辑器中打开");
            }
            let mut f = sftp.open(clean).await?;
            let mut buf = Vec::with_capacity(meta.len() as usize);
            f.read_to_end(&mut buf).await?;
            let _ = f.close().await;
            if buf.contains(&0) {
                bail!("检测到二进制文件，无法作为文本编辑");
            }
            String::from_utf8(buf).context("文件不是有效的 UTF-8 文本")
        }
        .await;
        let _ = sftp.close().await;
        res
    }

    /// 将编辑器内容写回远端原路径（UTF-8），保持文件原有位置与名称
    pub async fn sftp_write_text(
        &self,
        session_id: &str,
        remote_path: &str,
        content: &str,
    ) -> Result<()> {
        let clean = remote_path.trim_end_matches('/');
        if clean.is_empty() || clean == "/" {
            bail!("不能写入根目录");
        }
        if content.len() as u64 > MAX_EDIT_FILE_SIZE {
            bail!("内容超过 2MB，无法保存");
        }
        let sftp = self.open_sftp(session_id).await?;
        let res = async {
            let mut f = sftp.create(clean).await?;
            f.write_all(content.as_bytes()).await?;
            f.close().await?;
            Ok::<(), anyhow::Error>(())
        }
        .await;
        let _ = sftp.close().await;
        res
    }

    pub async fn sftp_rename(
        &self,
        session_id: &str,
        old_path: &str,
        new_name: &str,
    ) -> Result<()> {
        let new_name = validate_entry_name(new_name)?;
        let parent = old_path.rsplit_once('/').map(|(p, _)| p).unwrap_or("/");
        let new_path = remote_join(parent, new_name);
        if old_path == new_path {
            return Ok(());
        }
        let sftp = self.open_sftp(session_id).await?;
        let res = sftp.rename(old_path, new_path.as_str()).await;
        let _ = sftp.close().await;
        res?;
        Ok(())
    }

    /// 把远端文件/目录移动到目标目录（保留原名）；通过 sftp rename 实现跨目录移动
    pub async fn sftp_move(
        &self,
        session_id: &str,
        old_path: &str,
        target_dir: &str,
    ) -> Result<()> {
        let old = old_path.trim_end_matches('/');
        let target = target_dir.trim_end_matches('/');
        if old.is_empty() || old == "/" {
            bail!("不能移动根目录");
        }
        let name = old.rsplit('/').next().unwrap_or("");
        validate_entry_name(name)?;
        let parent = if target.is_empty() { "/" } else { target };
        let new_path = remote_join(parent, name);
        if old == new_path {
            return Ok(());
        }
        // 禁止把目录移动到自身或其子目录中，避免形成环
        if new_path.starts_with(&format!("{old}/")) {
            bail!("不能将目录移动到自身或其子目录");
        }
        let sftp = self.open_sftp(session_id).await?;
        let res = sftp.rename(old, new_path.as_str()).await;
        let _ = sftp.close().await;
        res?;
        Ok(())
    }

    pub async fn sftp_delete(&self, session_id: &str, path: &str, is_dir: bool) -> Result<()> {
        let clean = path.trim_end_matches('/');
        if clean.is_empty() || clean == "/" {
            bail!("不能删除根目录");
        }
        let sftp = self.open_sftp(session_id).await?;
        let res = if is_dir {
            remove_dir_recursive(&sftp, clean).await
        } else {
            sftp.remove_file(clean).await.map_err(Into::into)
        };
        let _ = sftp.close().await;
        res
    }

    pub async fn sftp_upload(
        &self,
        session_id: &str,
        local_path: &str,
        remote_path: &str,
    ) -> Result<u64> {
        self.upload_inner(session_id, local_path, remote_path, false, None, None)
            .await
    }

    /// 带进度推送、取消与断点续传能力的上传；transfer_id 用于前端请求取消
    pub async fn sftp_upload_with_progress(
        &self,
        session_id: &str,
        local_path: &str,
        remote_path: &str,
        transfer_id: &str,
        resume: bool,
        on_progress: IpcChannel<TransferProgress>,
    ) -> Result<u64> {
        let sink: ProgressSink = Arc::new(move |p| {
            let _ = on_progress.send(p);
        });
        let cancel = self.register_control(transfer_id);
        let res = self
            .upload_inner(
                session_id,
                local_path,
                remote_path,
                resume,
                Some(&sink),
                Some(cancel),
            )
            .await;
        self.unregister_control(transfer_id);
        res
    }

    async fn upload_inner(
        &self,
        session_id: &str,
        local_path: &str,
        remote_path: &str,
        resume: bool,
        on_progress: Option<&ProgressSink>,
        mut cancel: Option<watch::Receiver<TransferSignal>>,
    ) -> Result<u64> {
        let mut src = tokio::fs::File::open(local_path)
            .await
            .with_context(|| format!("无法读取本地文件: {local_path}"))?;
        let total = src.metadata().await?.len();
        let sftp = self.open_sftp(session_id).await?;
        let res = async {
            let existing = if resume {
                sftp.metadata(remote_path)
                    .await
                    .ok()
                    .filter(|m| !m.is_dir() && !m.is_symlink())
                    .map(|m| m.len())
            } else {
                None
            };
            let offset = resume_offset(existing, total);
            let mut dst = if offset > 0 {
                // 不截断：以读写模式打开并从断点 seek，续写半截文件
                let mut f = sftp
                    .open_with_flags(remote_path, OpenFlags::READ | OpenFlags::WRITE)
                    .await?;
                f.seek(SeekFrom::Start(offset)).await?;
                f
            } else {
                sftp.create(remote_path).await?
            };
            if offset > 0 {
                src.seek(SeekFrom::Start(offset)).await?;
            }
            let mut transferred = offset;
            if let Some(sink) = on_progress {
                sink(TransferProgress {
                    transferred,
                    total,
                    ..Default::default()
                });
            }
            let mut buf = vec![0u8; TRANSFER_CHUNK];
            let mut cancelled = false;
            let result: Result<u64> = loop {
                if wait_if_paused(&mut cancel).await {
                    cancelled = true;
                    break Ok(transferred);
                }
                tokio::select! {
                    biased;
                    _ = wait_cancel(&mut cancel) => {
                        cancelled = true;
                        break Ok(transferred);
                    }
                    n = src.read(&mut buf) => {
                        let n = n?;
                        if n == 0 { break Ok(transferred); }
                        tokio::select! {
                            biased;
                            _ = wait_cancel(&mut cancel) => {
                                cancelled = true;
                                break Ok(transferred);
                            }
                            r = dst.write_all(&buf[..n]) => r?,
                        }
                        transferred += n as u64;
                        if let Some(sink) = on_progress {
                            sink(TransferProgress { transferred, total, ..Default::default() });
                        }
                    }
                }
            };
            // 无论成功或中途失败都等待未确认的写包落盘，失败时保留半截文件供续传
            let _ = dst.close().await;
            if cancelled {
                let _ = sftp.remove_file(remote_path).await;
                Err(anyhow!(TransferCancelledError))
            } else {
                result
            }
        }
        .await;
        let _ = sftp.close().await;
        res
    }

    pub async fn sftp_download(
        &self,
        session_id: &str,
        remote_path: &str,
        local_path: &str,
    ) -> Result<u64> {
        self.download_inner(session_id, remote_path, local_path, false, None, None)
            .await
    }

    /// 带进度推送、取消与断点续传能力的下载
    pub async fn sftp_download_with_progress(
        &self,
        session_id: &str,
        remote_path: &str,
        local_path: &str,
        transfer_id: &str,
        resume: bool,
        on_progress: IpcChannel<TransferProgress>,
    ) -> Result<u64> {
        let sink: ProgressSink = Arc::new(move |p| {
            let _ = on_progress.send(p);
        });
        let cancel = self.register_control(transfer_id);
        let res = self
            .download_inner(
                session_id,
                remote_path,
                local_path,
                resume,
                Some(&sink),
                Some(cancel),
            )
            .await;
        self.unregister_control(transfer_id);
        res
    }

    async fn download_inner(
        &self,
        session_id: &str,
        remote_path: &str,
        local_path: &str,
        resume: bool,
        on_progress: Option<&ProgressSink>,
        mut cancel: Option<watch::Receiver<TransferSignal>>,
    ) -> Result<u64> {
        let sftp = self.open_sftp(session_id).await?;
        let res = async {
            let total = sftp
                .metadata(remote_path)
                .await
                .map(|m| m.len())
                .unwrap_or(0);
            let existing = if resume {
                tokio::fs::metadata(local_path)
                    .await
                    .ok()
                    .filter(|m| !m.is_dir() && !m.is_symlink())
                    .map(|m| m.len())
            } else {
                None
            };
            let offset = resume_offset(existing, total);
            let mut src = sftp.open(remote_path).await?;
            if offset > 0 {
                src.seek(SeekFrom::Start(offset)).await?;
            }
            let mut dst = if offset > 0 {
                let mut f = tokio::fs::OpenOptions::new()
                    .write(true)
                    .open(local_path)
                    .await
                    .with_context(|| format!("无法写入本地文件: {local_path}"))?;
                f.seek(SeekFrom::Start(offset)).await?;
                f
            } else {
                tokio::fs::File::create(local_path)
                    .await
                    .with_context(|| format!("无法写入本地文件: {local_path}"))?
            };
            let mut transferred = offset;
            if let Some(sink) = on_progress {
                sink(TransferProgress {
                    transferred,
                    total,
                    ..Default::default()
                });
            }
            let mut buf = vec![0u8; TRANSFER_CHUNK];
            let mut cancelled = false;
            let result: Result<u64> = loop {
                if wait_if_paused(&mut cancel).await {
                    cancelled = true;
                    break Ok(transferred);
                }
                tokio::select! {
                    biased;
                    _ = wait_cancel(&mut cancel) => {
                        cancelled = true;
                        break Ok(transferred);
                    }
                    n = src.read(&mut buf) => {
                        let n = n?;
                        if n == 0 { break Ok(transferred); }
                        tokio::select! {
                            biased;
                            _ = wait_cancel(&mut cancel) => {
                                cancelled = true;
                                break Ok(transferred);
                            }
                            r = dst.write_all(&buf[..n]) => r?,
                        }
                        transferred += n as u64;
                        if let Some(sink) = on_progress {
                            sink(TransferProgress { transferred, total, ..Default::default() });
                        }
                    }
                }
            };
            if cancelled {
                drop(dst);
                let _ = tokio::fs::remove_file(local_path).await;
                Err(anyhow!(TransferCancelledError))
            } else {
                let flush_res = dst.flush().await;
                drop(dst);
                let _ = src.close().await;
                flush_res?;
                result
            }
        }
        .await;
        let _ = sftp.close().await;
        res
    }

    /// 递归上传整个本地目录（一次 SFTP 会话，目录级冲突策略，汇总进度与取消）
    pub async fn sftp_upload_dir(
        &self,
        session_id: &str,
        local_dir: &str,
        remote_dir: &str,
        conflict_mode: DirConflictMode,
        transfer_id: &str,
        on_progress: IpcChannel<TransferProgress>,
    ) -> Result<DirTransferResult> {
        let sink: ProgressSink = Arc::new(move |p| {
            let _ = on_progress.send(p);
        });
        let cancel = self.register_control(transfer_id);
        let res = self
            .upload_dir_inner(
                session_id,
                local_dir,
                remote_dir,
                conflict_mode,
                &sink,
                Some(cancel),
            )
            .await;
        self.unregister_control(transfer_id);
        res
    }

    /// 递归下载整个远端目录（一次 SFTP 会话，目录级冲突策略，汇总进度与取消）
    pub async fn sftp_download_dir(
        &self,
        session_id: &str,
        remote_dir: &str,
        local_parent: &str,
        conflict_mode: DirConflictMode,
        transfer_id: &str,
        on_progress: IpcChannel<TransferProgress>,
    ) -> Result<DirTransferResult> {
        let sink: ProgressSink = Arc::new(move |p| {
            let _ = on_progress.send(p);
        });
        let cancel = self.register_control(transfer_id);
        let res = self
            .download_dir_inner(
                session_id,
                remote_dir,
                local_parent,
                conflict_mode,
                &sink,
                Some(cancel),
            )
            .await;
        self.unregister_control(transfer_id);
        res
    }

    #[allow(clippy::too_many_arguments)]
    async fn upload_dir_inner(
        &self,
        session_id: &str,
        local_dir: &str,
        remote_dir: &str,
        conflict_mode: DirConflictMode,
        sink: &ProgressSink,
        mut cancel: Option<watch::Receiver<TransferSignal>>,
    ) -> Result<DirTransferResult> {
        let local_root = Path::new(local_dir);
        if !local_root.is_dir() {
            bail!("本地目录不存在或不是文件夹: {local_dir}");
        }
        let name = local_root
            .file_name()
            .ok_or_else(|| anyhow!("无法确定文件夹名称: {local_dir}"))?
            .to_string_lossy()
            .into_owned();
        if validate_entry_name(&name).is_err() {
            bail!("文件夹名称不合法: {name}");
        }
        let remote_root = remote_join(remote_dir, &name);
        let (tasks, total) = scan_local_dir(local_root)?;
        let files_total = tasks.iter().filter(|t| !t.is_dir).count();
        let mut result = DirTransferResult {
            total_bytes: 0,
            ..Default::default()
        };
        let progress = DirProgress {
            sink,
            total,
            files_done: 0,
            files_total,
        };
        let sftp = self.open_sftp(session_id).await?;
        let _ = sftp.create_dir(remote_root.as_str()).await;
        let mut created_dirs: HashSet<String> = HashSet::new();
        created_dirs.insert(remote_root.clone());
        let resume = conflict_mode == DirConflictMode::Resume;
        let run = async {
            for task in &tasks {
                if wait_if_paused(&mut cancel).await {
                    return Err(anyhow!(TransferCancelledError));
                }
                if task.is_dir {
                    ensure_remote_parent(&sftp, &remote_root, &task.rel, &mut created_dirs).await?;
                    let dir_path = remote_join(&remote_root, &task.rel);
                    if !created_dirs.contains(&dir_path) {
                        let _ = sftp.create_dir(dir_path.as_str()).await;
                        created_dirs.insert(dir_path);
                    }
                    continue;
                }
                let local_file = local_root.join(&task.rel);
                let remote_file = remote_join(&remote_root, &task.rel);
                if conflict_mode == DirConflictMode::Skip
                    && sftp.metadata(remote_file.as_str()).await.is_ok()
                {
                    result.skipped += 1;
                    result.files_done += 1;
                    let mut p = progress.clone();
                    p.files_done = result.files_done;
                    p.emit(result.total_bytes, 0, &task.rel);
                    continue;
                }
                // Resume：目标文件大小与源一致则跳过，半截文件由 copy_file_to_sftp 续传
                if resume {
                    let local_size = tokio::fs::metadata(&local_file)
                        .await
                        .map(|m| m.len())
                        .unwrap_or(0);
                    if let Ok(meta) = sftp.metadata(remote_file.as_str()).await {
                        if !meta.is_dir() && !meta.is_symlink() && meta.len() == local_size {
                            result.skipped += 1;
                            result.files_done += 1;
                            result.total_bytes += local_size;
                            let mut p = progress.clone();
                            p.files_done = result.files_done;
                            p.emit(result.total_bytes, 0, &task.rel);
                            continue;
                        }
                    }
                }
                ensure_remote_parent(&sftp, &remote_root, &task.rel, &mut created_dirs).await?;
                let mut p = progress.clone();
                p.files_done = result.files_done;
                match copy_file_to_sftp(
                    &sftp,
                    local_file.to_str().unwrap_or(""),
                    &remote_file,
                    result.total_bytes,
                    resume,
                    &p,
                    &task.rel,
                    cancel.clone(),
                )
                .await
                {
                    Ok(n) => {
                        result.files_done += 1;
                        result.total_bytes += n;
                    }
                    Err(e) => {
                        if e.downcast_ref::<TransferCancelledError>().is_some() {
                            return Err(e);
                        }
                        result.files_failed += 1;
                        result.files_done += 1;
                        result.failures.push(format!("{}: {e:#}", task.rel));
                    }
                }
                // 文件完成后补发一次收尾进度，前端才能看到最终的 filesDone
                let mut p = progress.clone();
                p.files_done = result.files_done;
                p.emit(result.total_bytes, 0, &task.rel);
            }
            Ok(())
        }
        .await;
        let _ = sftp.close().await;
        run?;
        Ok(result)
    }

    #[allow(clippy::too_many_arguments)]
    async fn download_dir_inner(
        &self,
        session_id: &str,
        remote_dir: &str,
        local_parent: &str,
        conflict_mode: DirConflictMode,
        sink: &ProgressSink,
        mut cancel: Option<watch::Receiver<TransferSignal>>,
    ) -> Result<DirTransferResult> {
        let clean = remote_dir.trim_end_matches('/');
        if clean.is_empty() || clean == "/" {
            bail!("不能下载根目录");
        }
        let name = clean.rsplit('/').next().unwrap_or("");
        if validate_entry_name(name).is_err() {
            bail!("远端目录名称不合法: {name}");
        }
        let local_root = Path::new(local_parent).join(name);
        let sftp = self.open_sftp(session_id).await?;
        let (tasks, total) = scan_remote_dir(&sftp, clean).await?;
        let files_total = tasks.iter().filter(|t| !t.is_dir).count();
        let mut result = DirTransferResult {
            total_bytes: 0,
            ..Default::default()
        };
        let progress = DirProgress {
            sink,
            total,
            files_done: 0,
            files_total,
        };
        let resume = conflict_mode == DirConflictMode::Resume;
        let run = async {
            tokio::fs::create_dir_all(&local_root)
                .await
                .with_context(|| format!("无法创建本地目录: {}", local_root.display()))?;
            for task in &tasks {
                if wait_if_paused(&mut cancel).await {
                    return Err(anyhow!(TransferCancelledError));
                }
                let local_target = local_root.join(&task.rel);
                if task.is_dir {
                    tokio::fs::create_dir_all(&local_target)
                        .await
                        .with_context(|| format!("无法创建本地目录: {}", local_target.display()))?;
                    continue;
                }
                if conflict_mode == DirConflictMode::Skip
                    && tokio::fs::try_exists(&local_target).await.unwrap_or(false)
                {
                    result.skipped += 1;
                    result.files_done += 1;
                    let mut p = progress.clone();
                    p.files_done = result.files_done;
                    p.emit(result.total_bytes, 0, &task.rel);
                    continue;
                }
                let remote_file = remote_join(clean, &task.rel);
                // Resume：本地文件大小与远端一致则跳过，半截文件由 copy_file_from_sftp 续传
                if resume {
                    let remote_size = sftp
                        .metadata(remote_file.as_str())
                        .await
                        .ok()
                        .filter(|m| !m.is_dir() && !m.is_symlink())
                        .map(|m| m.len());
                    if let (Some(remote_size), Ok(local_meta)) =
                        (remote_size, tokio::fs::metadata(&local_target).await)
                    {
                        if local_meta.is_file() && local_meta.len() == remote_size {
                            result.skipped += 1;
                            result.files_done += 1;
                            result.total_bytes += remote_size;
                            let mut p = progress.clone();
                            p.files_done = result.files_done;
                            p.emit(result.total_bytes, 0, &task.rel);
                            continue;
                        }
                    }
                }
                if let Some(parent) = local_target.parent() {
                    tokio::fs::create_dir_all(parent).await?;
                }
                let mut p = progress.clone();
                p.files_done = result.files_done;
                match copy_file_from_sftp(
                    &sftp,
                    &remote_file,
                    local_target.to_str().unwrap_or(""),
                    result.total_bytes,
                    resume,
                    &p,
                    &task.rel,
                    cancel.clone(),
                )
                .await
                {
                    Ok(n) => {
                        result.files_done += 1;
                        result.total_bytes += n;
                    }
                    Err(e) => {
                        if e.downcast_ref::<TransferCancelledError>().is_some() {
                            return Err(e);
                        }
                        result.files_failed += 1;
                        result.files_done += 1;
                        result.failures.push(format!("{}: {e:#}", task.rel));
                    }
                }
                // 文件完成后补发一次收尾进度，前端才能看到最终的 filesDone
                let mut p = progress.clone();
                p.files_done = result.files_done;
                p.emit(result.total_bytes, 0, &task.rel);
            }
            Ok(())
        }
        .await;
        let _ = sftp.close().await;
        run?;
        Ok(result)
    }

    /// 判断远端路径是否存在（用于同名文件冲突策略）
    pub async fn sftp_exists(&self, session_id: &str, remote_path: &str) -> Result<bool> {
        let sftp = self.open_sftp(session_id).await?;
        let exists = sftp.metadata(remote_path).await.is_ok();
        let _ = sftp.close().await;
        Ok(exists)
    }

    /// 复用单个 SFTP 通道批量检测收藏路径是否为「存在且可进入的目录」
    pub async fn check_bookmark_paths(
        &self,
        session_id: &str,
        paths: Vec<String>,
    ) -> Result<Vec<BookmarkCheck>> {
        let sftp =
            match tokio::time::timeout(Duration::from_secs(8), self.open_sftp(session_id)).await {
                Ok(Ok(sftp)) => sftp,
                Ok(Err(e)) => return Err(e),
                Err(_) => {
                    return Ok(paths
                        .into_iter()
                        .map(|path| BookmarkCheck {
                            path,
                            ok: false,
                            reason: Some("timeout".into()),
                        })
                        .collect());
                }
            };
        let mut out = Vec::with_capacity(paths.len());
        for path in paths {
            // 单条路径探测超时不阻断后续路径，也不让前端长期停在「检测中」
            let check = match tokio::time::timeout(Duration::from_secs(5), async {
                match sftp.metadata(path.as_str()).await {
                    Ok(meta) if !meta.is_dir() => BookmarkCheck {
                        path: path.clone(),
                        ok: false,
                        reason: Some("not_dir".into()),
                    },
                    Ok(_) => match sftp.read_dir(path.as_str()).await {
                        Ok(_) => BookmarkCheck {
                            path: path.clone(),
                            ok: true,
                            reason: None,
                        },
                        Err(e) => BookmarkCheck {
                            path: path.clone(),
                            ok: false,
                            reason: Some(classify_bookmark_error(&e).into()),
                        },
                    },
                    Err(e) => BookmarkCheck {
                        path: path.clone(),
                        ok: false,
                        reason: Some(classify_bookmark_error(&e).into()),
                    },
                }
            })
            .await
            {
                Ok(c) => c,
                Err(_) => BookmarkCheck {
                    path,
                    ok: false,
                    reason: Some("timeout".into()),
                },
            };
            out.push(check);
        }
        let _ = sftp.close().await;
        Ok(out)
    }

    /// 判断本地路径是否存在（用于下载同名文件冲突策略）
    pub fn local_exists(path: &str) -> bool {
        Path::new(path).exists()
    }

    pub async fn sftp_list(&self, session_id: &str, path: &str) -> Result<Vec<SftpEntry>> {
        let show_hidden = store::load_settings()
            .map(|s| s.show_hidden)
            .unwrap_or(true);
        let (uid_names, gid_names) = self.ensure_id_maps(session_id).await;
        let sftp = self.open_sftp(session_id).await?;
        let dirs = sftp.read_dir(path).await?;
        let mut out = Vec::new();
        for entry in dirs {
            let name = entry.file_name();
            if name == "." || name == ".." {
                continue;
            }
            if !show_hidden && name.starts_with('.') {
                continue;
            }
            let full = if path == "/" {
                format!("/{name}")
            } else {
                format!("{}/{}", path.trim_end_matches('/'), name)
            };
            let meta = sftp.metadata(&full).await.ok();
            let (kind, size, modified, permissions, owner) = if let Some(m) = meta {
                let kind = if m.is_dir() {
                    "d"
                } else if m.file_type().is_symlink() {
                    "l"
                } else {
                    "f"
                };
                let size = if m.is_dir() {
                    String::new()
                } else {
                    human_size(m.len())
                };
                let modified = m
                    .mtime
                    .map(|t| format_unix_secs(t as u64))
                    .unwrap_or_default();
                let perms = format_permissions(m.permissions.unwrap_or(0));
                let user = m.user.clone().unwrap_or_else(|| {
                    m.uid
                        .and_then(|uid| uid_names.get(&uid).cloned())
                        .unwrap_or_else(|| m.uid.unwrap_or(0).to_string())
                });
                let group = m.group.clone().unwrap_or_else(|| {
                    m.gid
                        .and_then(|gid| gid_names.get(&gid).cloned())
                        .unwrap_or_else(|| m.gid.unwrap_or(0).to_string())
                });
                let owner = format!("{user}:{group}");
                (kind, size, modified, perms, owner)
            } else {
                (
                    "f",
                    String::new(),
                    String::new(),
                    String::new(),
                    String::new(),
                )
            };
            out.push(SftpEntry {
                name,
                size,
                kind: kind.into(),
                modified,
                permissions,
                owner,
            });
        }
        out.sort_by(|a, b| {
            let ad = a.kind == "d";
            let bd = b.kind == "d";
            bd.cmp(&ad).then_with(|| a.name.cmp(&b.name))
        });
        Ok(out)
    }

    fn parse_cpu(&self, _session_id: &str, stat: &str) -> MetricBar {
        let nums: Vec<u64> = stat
            .split_whitespace()
            .filter_map(|s| s.parse().ok())
            .collect();
        if nums.len() < 5 {
            return MetricBar {
                percent: 0,
                used_label: "0%".into(),
                total_label: String::new(),
            };
        }
        let total: u64 = nums.iter().sum();
        let idle = nums[3] + nums[4];
        let now = now_secs();
        let mut guard = self.last_cpu.lock().unwrap();
        let percent = if let Some((pt, pi, ptime)) = *guard {
            let dt = total.saturating_sub(pt);
            let di = idle.saturating_sub(pi);
            let _ = ptime;
            if dt > 0 {
                ((100.0 * (dt.saturating_sub(di)) as f64 / dt as f64).round() as u32).min(100)
            } else {
                0
            }
        } else {
            0
        };
        *guard = Some((total, idle, now));
        MetricBar {
            percent,
            used_label: format!("{percent}%"),
            total_label: String::new(),
        }
    }

    fn parse_net(
        &self,
        session_id: &str,
        net_dev: &str,
        route: &str,
        nic_hint: Option<String>,
    ) -> NetSummary {
        let default_nic = nic_hint
            .or_else(|| {
                route
                    .split_whitespace()
                    .collect::<Vec<_>>()
                    .windows(2)
                    .find(|w| w[0] == "dev")
                    .map(|w| w[1].to_string())
            })
            .unwrap_or_else(|| "eth0".into());
        let (rx_total, tx_total, errs) = netdev_for(net_dev, &default_nic).unwrap_or((0, 0, 0));
        let now = now_secs();
        let mut guard = self.last_net.lock().unwrap();
        let (rx_rate, tx_rate) = if let Some((ref pname, prx, ptx, ptime)) = *guard {
            if pname == &default_nic {
                let dt = now.saturating_sub(ptime).max(1) as f64;
                (
                    human_size(((rx_total.saturating_sub(prx)) as f64 / dt).max(0.0) as u64) + "/s",
                    human_size(((tx_total.saturating_sub(ptx)) as f64 / dt).max(0.0) as u64) + "/s",
                )
            } else {
                ("0 B/s".into(), "0 B/s".into())
            }
        } else {
            ("0 B/s".into(), "0 B/s".into())
        };
        *guard = Some((default_nic.clone(), rx_total, tx_total, now));
        let _ = errs;
        let _ = session_id;
        NetSummary {
            name: default_nic,
            rx_rate,
            tx_rate,
            rx_total: human_size(rx_total),
            tx_total: human_size(tx_total),
        }
    }
}

/// 认证入口：`temp_password` / `temp_passphrase` 用于「测试连接」或登录弹窗中尚未写入密库的临时凭据，
/// 优先级高于密库中的已保存凭据。
async fn authenticate_with(
    handle: &mut client::Handle<ClientHandler>,
    session: &store::Session,
    temp_password: Option<&str>,
    temp_passphrase: Option<&str>,
) -> Result<bool> {
    let auth_type = session.auth_type.as_deref().unwrap_or("key");
    if auth_type == "password" {
        let password = match temp_password {
            Some(p) if !p.is_empty() => Some(Zeroizing::new(p.to_string())),
            _ => credentials::get(credentials::KIND_PASSWORD, &session.id)?.map(Zeroizing::new),
        };
        let Some(password) = password else {
            return Err(AuthPasswordError("未设置登录密码".into()).into());
        };
        let res = handle
            .authenticate_password(&session.user, password.as_str())
            .await?;
        if res.success() {
            return Ok(true);
        }
        return Err(AuthPasswordError("密码认证失败：请检查用户名与密码".into()).into());
    }

    let key_path = match session.key_path.clone() {
        Some(p) => expand_tilde(&p),
        None => {
            let home = dirs::home_dir().unwrap_or_default();
            let mut found = None;
            for name in ["id_ed25519", "id_rsa"] {
                let p = home.join(".ssh").join(name);
                if p.exists() {
                    found = Some(p.to_string_lossy().into_owned());
                    break;
                }
            }
            found.unwrap_or_else(|| {
                home.join(".ssh")
                    .join("id_ed25519")
                    .to_string_lossy()
                    .into_owned()
            })
        }
    };

    if Path::new(&key_path).exists() {
        let passphrase = match temp_passphrase {
            Some(p) => Some(p.to_string()),
            None => credentials::get(credentials::KIND_PASSPHRASE, &session.id)
                .ok()
                .flatten(),
        };
        let pair = match load_secret_key(&key_path, None) {
            Ok(pair) => Some(pair),
            Err(_) => match passphrase {
                Some(pp) if !pp.is_empty() => load_secret_key(&key_path, Some(pp.as_str())).ok(),
                _ => None,
            },
        };
        if let Some(pair) = pair {
            let hash = handle
                .best_supported_rsa_hash()
                .await
                .ok()
                .flatten()
                .flatten();
            let res = handle
                .authenticate_publickey(
                    &session.user,
                    PrivateKeyWithHashAlg::new(Arc::new(pair), hash),
                )
                .await?;
            if res.success() {
                return Ok(true);
            }
        } else {
            bail!("无法加载私钥 {key_path}：请检查路径或私钥口令");
        }
    }

    // 公钥认证未通过时，若本地加密凭据里保存过密码则回退尝试密码认证
    if let Ok(Some(pw)) = credentials::get(credentials::KIND_PASSWORD, &session.id) {
        let res = handle.authenticate_password(&session.user, pw).await?;
        if res.success() {
            return Ok(true);
        }
    }
    Ok(false)
}

/// 测试连接：只做 TCP + 握手 + 认证，不打开 shell，成功后立即断开。
pub async fn test_connection(
    session: &store::Session,
    password: Option<String>,
    passphrase: Option<String>,
) -> Result<String> {
    if session.ip.trim().is_empty() {
        bail!("请填写主机 IP 或域名");
    }
    if session.user.trim().is_empty() {
        bail!("请填写登录用户名");
    }
    let host_key = store::host_key(&session.ip, session.port);
    let expected = store::lookup_host_key(&host_key)?.and_then(|line| pubkey_fingerprint(&line));
    let mut config = Config::default();
    config.inactivity_timeout = None;
    let mut handle = client::connect(
        Arc::new(config),
        (session.ip.as_str(), session.port),
        ClientHandler::for_test(expected),
    )
    .await
    .map_err(|e| {
        if matches!(e, russh::Error::UnknownKey) {
            anyhow!("主机密钥与已保存记录不符，连接已拒绝（如服务器重装请重新确认指纹）")
        } else {
            anyhow!("{e}").context(format!("无法连接 {}:{}", session.ip, session.port))
        }
    })?;

    let ok = authenticate_with(
        &mut handle,
        session,
        password.as_deref(),
        passphrase.as_deref(),
    )
    .await
    // 测试连接在会话设置内直接显示文本，不需要前端的登录弹窗分支
    .map_err(|e| match e.downcast_ref::<AuthPasswordError>() {
        Some(a) => anyhow!("{}", a.0),
        None => e,
    })?;
    let _ = handle
        .disconnect(Disconnect::ByApplication, "", "English")
        .await;
    if !ok {
        bail!("认证失败：请检查用户名、认证方式与凭据");
    }
    Ok(format!(
        "连接成功：{}@{}:{}",
        session.user, session.ip, session.port
    ))
}

fn expand_tilde(p: &str) -> String {
    if let Some(rest) = p.strip_prefix("~/") {
        if let Some(home) = dirs::home_dir() {
            return home.join(rest).to_string_lossy().into_owned();
        }
    }
    p.to_string()
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

/// 校验新建/重命名条目名，返回去空白后的名称
fn validate_entry_name(name: &str) -> Result<&str> {
    let n = name.trim();
    if n.is_empty()
        || n == "."
        || n == ".."
        || n.contains('/')
        || n.contains('\\')
        || n.contains('\0')
    {
        bail!("名称不合法：不能为空或包含路径分隔符");
    }
    Ok(n)
}

fn remote_join(base: &str, name: &str) -> String {
    if base == "/" {
        format!("/{name}")
    } else {
        format!("{}/{}", base.trim_end_matches('/'), name)
    }
}

/// 递归扫描本地目录；不跟随符号链接，限制深度与条目数，返回前序任务清单与总字节
fn scan_local_dir(root: &Path) -> Result<(Vec<DirEntryTask>, u64)> {
    let mut tasks = Vec::new();
    let mut total = 0u64;
    let mut stack: Vec<(std::path::PathBuf, String, usize)> =
        vec![(root.to_path_buf(), String::new(), 0)];
    while let Some((dir, rel_dir, depth)) = stack.pop() {
        if depth > MAX_DIR_DEPTH {
            bail!("目录层级超过 {MAX_DIR_DEPTH} 层，已中止");
        }
        let mut children = Vec::new();
        for item in
            std::fs::read_dir(&dir).with_context(|| format!("无法读取目录: {}", dir.display()))?
        {
            let item = item?;
            // 用 symlink_metadata 不跟随软链，避免循环与误拖目录外文件
            let meta = std::fs::symlink_metadata(item.path())
                .with_context(|| format!("无法读取条目: {}", item.path().display()))?;
            if meta.file_type().is_symlink() {
                continue;
            }
            let name = item.file_name().to_string_lossy().into_owned();
            let rel = if rel_dir.is_empty() {
                name
            } else {
                format!("{rel_dir}/{name}")
            };
            if meta.is_dir() {
                tasks.push(DirEntryTask {
                    rel: rel.clone(),
                    is_dir: true,
                });
                children.push((item.path(), rel, depth + 1));
            } else if meta.is_file() {
                total += meta.len();
                tasks.push(DirEntryTask { rel, is_dir: false });
            }
            if tasks.len() > MAX_DIR_ENTRIES {
                bail!("目录条目超过 {MAX_DIR_ENTRIES} 项，已中止");
            }
        }
        children.reverse();
        stack.extend(children);
    }
    Ok((tasks, total))
}

/// 递归扫描远端目录；独立于 sftp_list，不受 show_hidden 设置影响，跳过符号链接
async fn scan_remote_dir(sftp: &SftpSession, root: &str) -> Result<(Vec<DirEntryTask>, u64)> {
    let mut tasks = Vec::new();
    let mut total = 0u64;
    let mut stack: Vec<(String, String, usize)> = vec![(root.to_string(), String::new(), 0)];
    while let Some((dir, rel_dir, depth)) = stack.pop() {
        if depth > MAX_DIR_DEPTH {
            bail!("远端目录层级超过 {MAX_DIR_DEPTH} 层，已中止");
        }
        let entries = sftp
            .read_dir(dir.as_str())
            .await
            .with_context(|| format!("无法读取远端目录: {dir}"))?;
        let mut children = Vec::new();
        for entry in entries {
            let name = entry.file_name();
            if name == "." || name == ".." {
                continue;
            }
            let full = remote_join(&dir, &name);
            let meta = sftp.symlink_metadata(full.as_str()).await?;
            if meta.file_type().is_symlink() {
                continue;
            }
            let rel = if rel_dir.is_empty() {
                name
            } else {
                format!("{rel_dir}/{name}")
            };
            if meta.is_dir() {
                tasks.push(DirEntryTask {
                    rel: rel.clone(),
                    is_dir: true,
                });
                children.push((full, rel, depth + 1));
            } else {
                total += meta.len();
                tasks.push(DirEntryTask { rel, is_dir: false });
            }
            if tasks.len() > MAX_DIR_ENTRIES {
                bail!("远端目录条目超过 {MAX_DIR_ENTRIES} 项，已中止");
            }
        }
        children.reverse();
        stack.extend(children);
    }
    Ok((tasks, total))
}

/// 确保远端相对路径的各级父目录存在；已创建的目录记入 created 避免重复 MKCOL
async fn ensure_remote_parent(
    sftp: &SftpSession,
    root: &str,
    rel: &str,
    created: &mut HashSet<String>,
) -> Result<()> {
    let Some((parent, _)) = rel.rsplit_once('/') else {
        return Ok(());
    };
    let mut cur = root.to_string();
    for part in parent.split('/') {
        if part.is_empty() {
            continue;
        }
        cur = remote_join(&cur, part);
        if !created.contains(&cur) {
            let _ = sftp.create_dir(cur.as_str()).await;
            created.insert(cur.clone());
        }
    }
    Ok(())
}

/// 目录传输复用：写一个本地文件到 SFTP，支持断点续传、累计进度与取消清理；
/// 成功时返回该文件最终大小（用于进度累计）。
#[allow(clippy::too_many_arguments)]
async fn copy_file_to_sftp(
    sftp: &SftpSession,
    local_path: &str,
    remote_path: &str,
    base_done: u64,
    resume: bool,
    emitter: &DirProgress<'_>,
    rel: &str,
    mut cancel: Option<watch::Receiver<TransferSignal>>,
) -> Result<u64> {
    let mut src = tokio::fs::File::open(local_path)
        .await
        .with_context(|| format!("无法读取本地文件: {local_path}"))?;
    let total = src.metadata().await?.len();
    let existing = if resume {
        sftp.metadata(remote_path)
            .await
            .ok()
            .filter(|m| !m.is_dir() && !m.is_symlink())
            .map(|m| m.len())
    } else {
        None
    };
    let offset = resume_offset(existing, total);
    let mut dst = if offset > 0 {
        let mut f = sftp
            .open_with_flags(remote_path, OpenFlags::READ | OpenFlags::WRITE)
            .await?;
        f.seek(SeekFrom::Start(offset)).await?;
        f
    } else {
        sftp.create(remote_path).await?
    };
    if offset > 0 {
        src.seek(SeekFrom::Start(offset)).await?;
    }
    let mut buf = vec![0u8; TRANSFER_CHUNK];
    let mut transferred = offset;
    let mut cancelled = false;
    emitter.emit(base_done, transferred, rel);
    let result: Result<u64> = loop {
        if wait_if_paused(&mut cancel).await {
            cancelled = true;
            break Ok(transferred);
        }
        tokio::select! {
            biased;
            _ = wait_cancel(&mut cancel) => {
                cancelled = true;
                break Ok(transferred);
            }
            n = src.read(&mut buf) => {
                let n = n?;
                if n == 0 { break Ok(transferred); }
                tokio::select! {
                    biased;
                    _ = wait_cancel(&mut cancel) => {
                        cancelled = true;
                        break Ok(transferred);
                    }
                    r = dst.write_all(&buf[..n]) => r?,
                }
                transferred += n as u64;
                emitter.emit(base_done, transferred, rel);
            }
        }
    };
    let _ = dst.close().await;
    if cancelled {
        let _ = sftp.remove_file(remote_path).await;
        Err(anyhow!(TransferCancelledError))
    } else {
        result.map(|_| transferred)
    }
}

/// 目录传输复用：从 SFTP 读一个文件到本地，支持断点续传、累计进度与取消清理；
/// 成功时返回该文件最终大小（用于进度累计）。
#[allow(clippy::too_many_arguments)]
async fn copy_file_from_sftp(
    sftp: &SftpSession,
    remote_path: &str,
    local_path: &str,
    base_done: u64,
    resume: bool,
    emitter: &DirProgress<'_>,
    rel: &str,
    mut cancel: Option<watch::Receiver<TransferSignal>>,
) -> Result<u64> {
    let total = sftp
        .metadata(remote_path)
        .await
        .ok()
        .filter(|m| !m.is_dir() && !m.is_symlink())
        .map(|m| m.len())
        .unwrap_or(0);
    let existing = if resume {
        tokio::fs::metadata(local_path)
            .await
            .ok()
            .filter(|m| !m.is_dir() && !m.is_symlink())
            .map(|m| m.len())
    } else {
        None
    };
    let offset = resume_offset(existing, total);
    let mut src = sftp.open(remote_path).await?;
    if offset > 0 {
        src.seek(SeekFrom::Start(offset)).await?;
    }
    let mut dst = if offset > 0 {
        let mut f = tokio::fs::OpenOptions::new()
            .write(true)
            .open(local_path)
            .await
            .with_context(|| format!("无法写入本地文件: {local_path}"))?;
        f.seek(SeekFrom::Start(offset)).await?;
        f
    } else {
        tokio::fs::File::create(local_path)
            .await
            .with_context(|| format!("无法写入本地文件: {local_path}"))?
    };
    let mut buf = vec![0u8; TRANSFER_CHUNK];
    let mut transferred = offset;
    let mut cancelled = false;
    emitter.emit(base_done, transferred, rel);
    let result: Result<u64> = loop {
        if wait_if_paused(&mut cancel).await {
            cancelled = true;
            break Ok(transferred);
        }
        tokio::select! {
            biased;
            _ = wait_cancel(&mut cancel) => {
                cancelled = true;
                break Ok(transferred);
            }
            n = src.read(&mut buf) => {
                let n = n?;
                if n == 0 { break Ok(transferred); }
                tokio::select! {
                    biased;
                    _ = wait_cancel(&mut cancel) => {
                        cancelled = true;
                        break Ok(transferred);
                    }
                    r = dst.write_all(&buf[..n]) => r?,
                }
                transferred += n as u64;
                emitter.emit(base_done, transferred, rel);
            }
        }
    };
    if cancelled {
        drop(dst);
        let _ = tokio::fs::remove_file(local_path).await;
        Err(anyhow!(TransferCancelledError))
    } else {
        let flush_res = dst.flush().await;
        drop(dst);
        let _ = src.close().await;
        flush_res?;
        result.map(|_| transferred)
    }
}

/// 递归删除远端目录；用 symlink_metadata 避免跟随符号链接删除链接目标
fn remove_dir_recursive<'a>(
    sftp: &'a SftpSession,
    path: &'a str,
) -> impl std::future::Future<Output = Result<()>> + Send + 'a {
    Box::pin(async move {
        let mut children = Vec::new();
        for entry in sftp.read_dir(path).await? {
            let name = entry.file_name();
            if name == "." || name == ".." {
                continue;
            }
            children.push(remote_join(path, &name));
        }
        for child in children {
            match sftp.symlink_metadata(child.as_str()).await {
                Ok(meta) if meta.is_dir() => remove_dir_recursive(sftp, &child).await?,
                _ => sftp.remove_file(child.as_str()).await?,
            }
        }
        sftp.remove_dir(path).await?;
        Ok(())
    })
}

/// 真实 Linux SSH 主机 SFTP 读写联调（需通过环境变量提供目标与凭据）：
///   IRONSSH_TEST_HOST / IRONSSH_TEST_PORT(默认22) / IRONSSH_TEST_USER / IRONSSH_TEST_PASSWORD
/// 运行：cargo test real_sftp_read_write_roundtrip -- --nocapture
#[cfg(test)]
mod format_tests {
    use super::*;

    #[test]
    fn host_key_uses_openssh_port_format() {
        assert_eq!(store::host_key("10.10.10.181", 22), "10.10.10.181");
        assert_eq!(store::host_key("10.10.10.181", 2222), "[10.10.10.181]:2222");
    }

    #[test]
    fn pubkey_fingerprint_computes_sha256() {
        // 标准 ed25519 公钥行，OpenSSH 指纹应为固定值
        let line =
            "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAn0UjA0sI1pQv6Z0n2oR8P7IxNMr7W8yQ0b5n1xJ8mK test";
        let fp = pubkey_fingerprint(line).expect("应能解析公钥");
        assert!(fp.starts_with("SHA256:"), "指纹格式: {fp}");
        assert_eq!(
            fp.len(),
            7 + 43,
            "SHA256 base64 无 padding 应为 43 字符: {fp}"
        );
        assert!(pubkey_fingerprint("not-a-key").is_none());
    }

    #[test]
    fn bookmark_error_classifies_missing_and_permission() {
        assert_eq!(
            classify_bookmark_error(&"Client (Status { code: NoSuchFile })"),
            "not_found"
        );
        assert_eq!(
            classify_bookmark_error(&"Client (Status { code: PermissionDenied })"),
            "permission_denied"
        );
    }
}

#[cfg(test)]
mod sftp_integration_tests {
    use super::*;
    use std::env;
    use std::fs;

    #[tokio::test]
    #[ignore = "需要 IRONSSH_TEST_HOST/USER/PASSWORD，运行 cargo test --lib -- --ignored"]
    async fn real_sftp_read_write_roundtrip() {
        // 未配置真实主机时自动跳过，避免普通 cargo test 因缺凭据失败
        let (Ok(host), Ok(user), Ok(password)) = (
            env::var("IRONSSH_TEST_HOST"),
            env::var("IRONSSH_TEST_USER"),
            env::var("IRONSSH_TEST_PASSWORD"),
        ) else {
            eprintln!("SKIP: 未设置 IRONSSH_TEST_HOST/USER/PASSWORD，跳过真实主机联调");
            return;
        };
        let port: u16 = env::var("IRONSSH_TEST_PORT")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(22);

        let session = store::Session {
            id: "itest".into(),
            ip: host.clone(),
            name: "itest".into(),
            user: user.clone(),
            port,
            os_hint: None,
            nic: None,
            note: None,
            auth_type: Some("password".into()),
            key_path: None,
            password_saved: false,
            passphrase_saved: false,
            folder_id: None,
        };

        let mut config = Config::default();
        config.inactivity_timeout = None;
        let mut handle = client::connect(
            Arc::new(config),
            (host.as_str(), port),
            ClientHandler::permissive(),
        )
        .await
        .expect("TCP/SSH 握手失败");
        assert!(
            authenticate_with(&mut handle, &session, Some(&password), None)
                .await
                .expect("认证过程出错"),
            "密码认证失败"
        );
        println!("OK: 连接并密码认证成功 {user}@{host}:{port}");

        let (tx, _rx) = mpsc::unbounded_channel();
        let mgr = SshManager::new();
        mgr.active.lock().unwrap().insert(
            "itest".into(),
            Active {
                handle: Arc::new(handle),
                tx,
                conn_id: 0,
            },
        );
        let sid = "itest";

        let ts = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs();
        let dir_name = format!("ironssh_itest_{ts}");
        let base = format!("/tmp/{dir_name}");
        let local_dir = env::temp_dir().join(&dir_name);
        fs::create_dir_all(&local_dir).unwrap();
        let local_up = local_dir.join("upload.txt");
        let local_down = local_dir.join("download.txt");
        let payload = "ironssh sftp 联调测试\n第二行中文 ✓\nline3\n".repeat(64);
        fs::write(&local_up, &payload).unwrap();

        // 1. 列目录
        let tmp = mgr.sftp_list(sid, "/tmp").await.expect("列出 /tmp 失败");
        println!("OK: sftp_list /tmp -> {} 项", tmp.len());
        assert!(!tmp.iter().any(|e| e.name == dir_name), "测试目录已存在");

        // 2. 新建文件夹
        mgr.sftp_mkdir(sid, "/tmp", &dir_name)
            .await
            .expect("sftp_mkdir 失败");
        assert!(mgr
            .sftp_list(sid, "/tmp")
            .await
            .unwrap()
            .iter()
            .any(|e| e.name == dir_name && e.kind == "d"));
        println!("OK: sftp_mkdir -> {base}");

        // 3. 新建空文件
        mgr.sftp_create_file(sid, &base, "empty.txt")
            .await
            .expect("sftp_create_file 失败");
        let list = mgr.sftp_list(sid, &base).await.unwrap();
        assert!(list
            .iter()
            .any(|e| e.name == "empty.txt" && e.kind == "f" && e.size == "0B"));
        println!("OK: sftp_create_file -> empty.txt (0 B)");

        // 4. 上传
        let remote_up = format!("{base}/upload.txt");
        let n = mgr
            .sftp_upload(sid, local_up.to_str().unwrap(), &remote_up)
            .await
            .expect("sftp_upload 失败");
        assert_eq!(n as usize, payload.len(), "上传字节数不符");
        println!("OK: sftp_upload -> {} B", n);

        // 5. 下载并逐字节比对
        let n = mgr
            .sftp_download(sid, &remote_up, local_down.to_str().unwrap())
            .await
            .expect("sftp_download 失败");
        assert_eq!(n as usize, payload.len(), "下载字节数不符");
        assert_eq!(
            fs::read(&local_down).unwrap(),
            payload.as_bytes(),
            "下载内容不一致"
        );
        println!("OK: sftp_download -> {} B，内容逐字节一致", n);

        // 6. 重命名
        mgr.sftp_rename(sid, &remote_up, "renamed.txt")
            .await
            .expect("sftp_rename 失败");
        let list = mgr.sftp_list(sid, &base).await.unwrap();
        assert!(list.iter().any(|e| e.name == "renamed.txt"));
        assert!(!list.iter().any(|e| e.name == "upload.txt"));
        println!("OK: sftp_rename -> renamed.txt");

        // 7. 非法名称与根目录删除保护
        assert!(mgr.sftp_mkdir(sid, &base, "bad/name").await.is_err());
        assert!(mgr.sftp_delete(sid, "/", true).await.is_err());
        println!("OK: 非法名称与根目录删除保护生效");

        // 8. 建子目录 + 深层文件，用于验证递归删除
        let sub = format!("{base}/sub");
        mgr.sftp_mkdir(sid, &base, "sub").await.unwrap();
        mgr.sftp_create_file(sid, &sub, "deep.txt").await.unwrap();
        println!("OK: 子目录 {sub}/deep.txt 已创建");

        // 9. 删除单个文件
        mgr.sftp_delete(sid, &format!("{base}/renamed.txt"), false)
            .await
            .expect("sftp_delete 文件失败");
        assert!(!mgr
            .sftp_list(sid, &base)
            .await
            .unwrap()
            .iter()
            .any(|e| e.name == "renamed.txt"));
        println!("OK: sftp_delete 单文件");

        // 10. 递归删除目录（含 empty.txt 与 sub/deep.txt）
        mgr.sftp_delete(sid, &base, true)
            .await
            .expect("sftp_delete 递归目录失败");
        assert!(!mgr
            .sftp_list(sid, "/tmp")
            .await
            .unwrap()
            .iter()
            .any(|e| e.name == dir_name));
        println!("OK: sftp_delete 递归删除目录，远端无残留");

        let _ = mgr.disconnect(sid, 0);
        let _ = fs::remove_dir_all(&local_dir);
        println!("ALL PASSED");
    }

    /// 诊断：验证 SFTP 列表的 owner 能通过 /etc/passwd 还原为用户名:组名
    #[tokio::test]
    #[ignore = "需要 IRONSSH_TEST_HOST/USER/PASSWORD，运行 cargo test --lib -- --ignored"]
    async fn real_sftp_owner_resolves_names() {
        let (Ok(host), Ok(user), Ok(password)) = (
            env::var("IRONSSH_TEST_HOST"),
            env::var("IRONSSH_TEST_USER"),
            env::var("IRONSSH_TEST_PASSWORD"),
        ) else {
            eprintln!("SKIP: 未设置 IRONSSH_TEST_*，跳过 owner 解析联调");
            return;
        };
        let port: u16 = env::var("IRONSSH_TEST_PORT")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(22);
        let session = store::Session {
            id: "itest_owner".into(),
            ip: host.clone(),
            name: "itest_owner".into(),
            user: user.clone(),
            port,
            os_hint: None,
            nic: None,
            note: None,
            auth_type: Some("password".into()),
            key_path: None,
            password_saved: false,
            passphrase_saved: false,
            folder_id: None,
        };
        let mut config = Config::default();
        config.inactivity_timeout = None;
        let mut handle = client::connect(
            Arc::new(config),
            (host.as_str(), port),
            ClientHandler::permissive(),
        )
        .await
        .expect("TCP/SSH 握手失败");
        assert!(
            authenticate_with(&mut handle, &session, Some(&password), None)
                .await
                .expect("认证出错"),
            "密码认证失败"
        );
        let mgr = SshManager::new();
        let (tx, _rx) = mpsc::unbounded_channel();
        mgr.active.lock().unwrap().insert(
            "itest_owner".into(),
            Active {
                handle: Arc::new(handle),
                tx,
                conn_id: 0,
            },
        );
        let raw = mgr
            .exec_once(
                "itest_owner",
                "cat /etc/passwd 2>/dev/null; echo ===GROUPS===; cat /etc/group 2>/dev/null",
            )
            .await
            .expect("exec_once 失败");
        println!(
            "PASSWD_RAW_HEAD: {}",
            raw.lines().take(3).collect::<Vec<_>>().join(" | ")
        );
        let (uids, gids) = mgr.ensure_id_maps("itest_owner").await;
        println!(
            "UID_MAP_0: {:?}  GID_MAP_0: {:?}",
            uids.get(&0),
            gids.get(&0)
        );
        let list = mgr
            .sftp_list("itest_owner", "/root")
            .await
            .expect("sftp_list /root 失败");
        for e in list.iter().take(6) {
            println!("OWNER: {} -> {}", e.name, e.owner);
        }
        assert!(
            list.iter().any(|e| e.owner.contains("root")),
            "owner 未解析出 root"
        );
    }

    /// 验证分块传输的进度推送与中途取消（同样走环境变量，未配置则跳过）
    #[tokio::test]
    #[ignore = "需要 IRONSSH_TEST_HOST/USER/PASSWORD，运行 cargo test --lib -- --ignored"]
    async fn real_transfer_progress_and_cancel() {
        let (Ok(host), Ok(user), Ok(password)) = (
            env::var("IRONSSH_TEST_HOST"),
            env::var("IRONSSH_TEST_USER"),
            env::var("IRONSSH_TEST_PASSWORD"),
        ) else {
            eprintln!("SKIP: 未设置 IRONSSH_TEST_HOST/USER/PASSWORD，跳过进度与取消联调");
            return;
        };
        let port: u16 = env::var("IRONSSH_TEST_PORT")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(22);
        let session = store::Session {
            id: "itest2".into(),
            ip: host.clone(),
            name: "itest2".into(),
            user: user.clone(),
            port,
            os_hint: None,
            nic: None,
            note: None,
            auth_type: Some("password".into()),
            key_path: None,
            password_saved: false,
            passphrase_saved: false,
            folder_id: None,
        };
        let mut config = Config::default();
        config.inactivity_timeout = None;
        let mut handle = client::connect(
            Arc::new(config),
            (host.as_str(), port),
            ClientHandler::permissive(),
        )
        .await
        .expect("TCP/SSH 握手失败");
        assert!(
            authenticate_with(&mut handle, &session, Some(&password), None)
                .await
                .expect("认证过程出错")
        );
        let (tx, _rx) = mpsc::unbounded_channel();
        let mgr = SshManager::new();
        mgr.active.lock().unwrap().insert(
            "itest2".into(),
            Active {
                handle: Arc::new(handle),
                tx,
                conn_id: 0,
            },
        );
        let sid = "itest2";

        let ts = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs();
        let dir_name = format!("ironssh_itest_prog_{ts}");
        let base = format!("/tmp/{dir_name}");
        mgr.sftp_mkdir(sid, "/tmp", &dir_name).await.unwrap();
        let local_dir = env::temp_dir().join(&dir_name);
        fs::create_dir_all(&local_dir).unwrap();

        // 1) 进度推送：上传一个超过单块(64KB)的文件，校验 transferred 单调递增且最终等于 total
        let payload = "A".repeat(300_000);
        let local_up = local_dir.join("prog.txt");
        fs::write(&local_up, &payload).unwrap();
        let remote_up = format!("{base}/prog.txt");
        let (ptx, mut prx) = mpsc::unbounded_channel::<TransferProgress>();
        let sink: ProgressSink = Arc::new(move |p| {
            let _ = ptx.send(p);
        });
        let n = mgr
            .upload_inner(
                sid,
                local_up.to_str().unwrap(),
                &remote_up,
                false,
                Some(&sink),
                None,
            )
            .await
            .expect("带进度上传失败");
        assert_eq!(n as usize, payload.len());
        let mut events = Vec::new();
        while let Ok(p) = prx.try_recv() {
            events.push(p);
        }
        assert!(
            events.len() >= 2,
            "应产生多次分块进度事件，实际 {}",
            events.len()
        );
        assert!(
            events
                .windows(2)
                .all(|w| w[0].transferred <= w[1].transferred),
            "进度非单调"
        );
        assert_eq!(events.last().unwrap().transferred, payload.len() as u64);
        assert_eq!(events.last().unwrap().total, payload.len() as u64);
        println!(
            "OK: 进度推送 {} 次，最终 {}/{} B",
            events.len(),
            n,
            payload.len()
        );

        // 2) 中途取消：传大文件，延迟触发取消，校验报错且远端无半成品残留
        let big = vec![0x5Au8; 12 * 1024 * 1024];
        let local_big = local_dir.join("big.bin");
        fs::write(&local_big, &big).unwrap();
        let remote_big = format!("{base}/big.bin");
        let cancel_rx = mgr.register_control("itest-cancel");
        let mgr2 = Arc::new(mgr);
        let mgr_for_cancel = Arc::clone(&mgr2);
        let cancel_task = tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(120)).await;
            mgr_for_cancel.cancel_transfer("itest-cancel");
        });
        let res = mgr2
            .upload_inner(
                sid,
                local_big.to_str().unwrap(),
                &remote_big,
                false,
                None,
                Some(cancel_rx),
            )
            .await;
        cancel_task.await.unwrap();
        let err = res.expect_err("取消应当中断传输");
        assert!(
            err.to_string().contains("传输已取消"),
            "取消错误信息不符: {err}"
        );
        let list = mgr2.sftp_list(sid, &base).await.unwrap();
        assert!(
            !list.iter().any(|e| e.name == "big.bin"),
            "取消后远端不应残留半成品"
        );
        println!("OK: 中途取消生效，远端无半成品残留");

        let _ = mgr2.disconnect(sid, 0);
        let _ = fs::remove_dir_all(&local_dir);
        println!("ALL PASSED");
    }

    /// 诊断：验证 PTY shell 写入能否得到回显（定位真实模式终端无法输入）
    #[tokio::test]
    #[ignore = "需要 IRONSSH_TEST_HOST/USER/PASSWORD，运行 cargo test --lib -- --ignored"]
    async fn real_pty_write_echo() {
        let (Ok(host), Ok(user), Ok(password)) = (
            env::var("IRONSSH_TEST_HOST"),
            env::var("IRONSSH_TEST_USER"),
            env::var("IRONSSH_TEST_PASSWORD"),
        ) else {
            eprintln!("SKIP: 未设置 IRONSSH_TEST_*，跳过 PTY 写入诊断");
            return;
        };
        let port: u16 = env::var("IRONSSH_TEST_PORT")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(22);
        let session = store::Session {
            id: "itest_pty".into(),
            ip: host.clone(),
            name: "itest_pty".into(),
            user: user.clone(),
            port,
            os_hint: None,
            nic: None,
            note: None,
            auth_type: Some("password".into()),
            key_path: None,
            password_saved: false,
            passphrase_saved: false,
            folder_id: None,
        };
        let mut config = Config::default();
        config.inactivity_timeout = None;
        let mut handle = client::connect(
            Arc::new(config),
            (host.as_str(), port),
            ClientHandler::permissive(),
        )
        .await
        .expect("TCP/SSH 握手失败");
        assert!(
            authenticate_with(&mut handle, &session, Some(&password), None)
                .await
                .expect("认证出错")
        );
        let mut channel = handle
            .channel_open_session()
            .await
            .expect("channel_open_session 失败");
        channel
            .request_pty(false, "xterm-256color", 80, 24, 0, 0, &[])
            .await
            .expect("request_pty 失败");
        channel
            .exec(true, "bash -l")
            .await
            .expect("exec bash -l 失败");
        let (tx, mut rx) = mpsc::unbounded_channel::<ShellCmd>();
        let (out_tx, mut out_rx) = mpsc::unbounded_channel::<String>();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    Some(cmd) = rx.recv() => match cmd {
                        ShellCmd::Data(bytes) => {
                            println!("PTY_SEND: {:?}", String::from_utf8_lossy(&bytes));
                            if channel.data_bytes(bytes).await.is_err() { break; }
                        }
                        ShellCmd::Resize(c, r) => { let _ = channel.window_change(c, r, 0, 0).await; }
                        ShellCmd::Quit => break,
                    },
                    msg = channel.wait() => match msg {
                        Some(ChannelMsg::Data { data }) => {
                            let text = String::from_utf8_lossy(&data).into_owned();
                            println!("PTY_RECV: {:?}", text);
                            let _ = out_tx.send(text);
                        }
                        Some(ChannelMsg::ExitStatus { .. }) | None => { println!("PTY_EXIT"); break; }
                        _ => {}
                    }
                }
            }
        });
        tokio::time::sleep(std::time::Duration::from_millis(400)).await;
        tx.send(ShellCmd::Data(b"echo PING_MARKER_98765\n".to_vec()))
            .unwrap();
        let mut collected = String::new();
        let _ = tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while let Some(s) = out_rx.recv().await {
                collected.push_str(&s);
                if collected.contains("PING_MARKER_98765") {
                    break;
                }
            }
        })
        .await;
        println!("PTY_COLLECTED: {:?}", collected);
        assert!(
            collected.contains("PING_MARKER_98765"),
            "PTY 写入未得到回显"
        );
    }
}

/// 真实主机主机密钥校验闭环（需 IRONSSH_TEST_*）：
/// 伪造旧指纹 → check(changed) → trust 真实指纹 → check(known)
/// 全程备份并恢复 sessions.json 与 known_hosts 原文，不污染用户配置。
#[cfg(test)]
mod host_key_tests {
    use super::*;
    use std::env;
    use std::fs;

    #[tokio::test]
    #[ignore = "需要 IRONSSH_TEST_HOST/USER/PASSWORD，运行 cargo test --lib -- --ignored"]
    async fn real_host_key_check_and_trust() {
        let (Ok(host), Ok(user), Ok(_password)) = (
            env::var("IRONSSH_TEST_HOST"),
            env::var("IRONSSH_TEST_USER"),
            env::var("IRONSSH_TEST_PASSWORD"),
        ) else {
            eprintln!("SKIP: 未设置 IRONSSH_TEST_HOST/USER/PASSWORD");
            return;
        };
        let port: u16 = env::var("IRONSSH_TEST_PORT")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(22);

        let dir = dirs::config_dir().unwrap().join("iron-ssh");
        let sessions_path = dir.join("sessions.json");
        let kh_path = dir.join("known_hosts");
        let bak_sessions = fs::read(&sessions_path).ok();
        let bak_kh = fs::read(&kh_path).ok();

        let session = store::Session {
            id: "hk-itest".into(),
            ip: host.clone(),
            name: "hk-itest".into(),
            user: user.clone(),
            port,
            os_hint: None,
            nic: None,
            note: None,
            auth_type: None,
            key_path: None,
            password_saved: false,
            passphrase_saved: false,
            folder_id: None,
        };
        let mut sessions = store::load_sessions().unwrap_or_default();
        sessions.retain(|s| s.id != session.id);
        sessions.push(session.clone());
        store::save_sessions(&sessions).unwrap();

        let mgr = SshManager::new();
        let hk = store::host_key(&host, port);

        // 写入伪造的旧指纹，触发 changed 分支
        let fake_other =
            "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAn0UjA0sI1pQv6Z0n2oR8P7IxNMr7W8yQ0b5n1xJ8mK";
        store::trust_host_key(&hk, fake_other).unwrap();
        let changed = mgr.check_host_key(&session.id).await.unwrap();
        assert_eq!(changed.status, "changed", "伪造旧指纹应判定为 changed");
        assert!(changed.old_fingerprint.is_some());
        assert!(changed.current.fingerprint.starts_with("SHA256:"));

        // 接受新密钥后应变为 known
        mgr.trust_host_key(&hk, &changed.current.pubkey_line)
            .unwrap();
        let known = mgr.check_host_key(&session.id).await.unwrap();
        assert_eq!(known.status, "known", "信任后应判定为 known");
        assert_eq!(known.current.fingerprint, changed.current.fingerprint);

        // 完整恢复现场
        match bak_sessions {
            Some(b) => fs::write(&sessions_path, b).unwrap(),
            None => {
                let _ = fs::remove_file(&sessions_path);
            }
        }
        match bak_kh {
            Some(b) => fs::write(&kh_path, b).unwrap(),
            None => {
                let _ = fs::remove_file(&kh_path);
            }
        }
    }
}

#[cfg(test)]
#[path = "dir_transfer_tests.rs"]
mod dir_transfer_tests;
