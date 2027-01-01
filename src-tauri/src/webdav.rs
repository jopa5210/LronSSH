//! WebDAV 云端同步：同步会话列表、分组与加密凭据文件（云端只有密文）。
//! 逐实体三方合并策略（类 remotely-save）：以上次成功同步的完整快照为基线，
//! 对每条会话/分组/凭据按 id 分别比对「基线 / 本地 / 云端」：
//! - 单边变更直接采用，两台设备各自新增的条目都会保留；
//! - 双边都改同一条且内容不同时保留冲突副本（不覆盖任何一边的配置）；
//! - 删除通过基线对比正确传播，且「一边删除、一边修改」时保留修改方，避免丢数据。

use anyhow::{anyhow, Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use crate::store::{self, Folder, Session};
use crate::vault;

fn config_dir() -> Result<std::path::PathBuf> {
    let dir = dirs::config_dir()
        .context("无法定位用户配置目录")?
        .join("iron-ssh");
    std::fs::create_dir_all(&dir)?;
    Ok(dir)
}

fn config_file() -> Result<std::path::PathBuf> {
    Ok(config_dir()?.join("webdav_config.json"))
}

fn state_file() -> Result<std::path::PathBuf> {
    Ok(config_dir()?.join("sync_state.json"))
}

/// 冲突处理方式：人工逐条裁决（默认）或自动保留冲突副本
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ConflictPolicy {
    #[default]
    Ask,
    AutoCopy,
}

fn default_conflict_policy() -> ConflictPolicy {
    ConflictPolicy::Ask
}

/// 单条冲突的人工裁决选项
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(clippy::enum_variant_names)]
pub enum ConflictChoice {
    KeepLocal,
    KeepRemote,
    KeepBoth,
}

/// 一条待裁决的同步冲突（本地/云端双方内容，不含任何凭据明文）
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncConflict {
    /// 唯一键："session:<id>" / "folder:<id>" / "credential:<vaultKey>"
    pub key: String,
    /// session | folder | credential
    pub kind: String,
    /// 用于界面显示的条目名称
    pub name: String,
    /// both-modified（两端都改） | delete-vs-edit（一端删除一端修改）
    pub conflict_type: String,
    /// 上次成功同步的基线；null 表示基线中不存在（新增后冲突）
    pub base: Option<serde_json::Value>,
    /// 本地版本；null 表示本地已删除
    pub local: Option<serde_json::Value>,
    /// 云端版本；null 表示云端已删除
    pub remote: Option<serde_json::Value>,
}

/// 暂停同步时持久化的待裁决冲突（加密落盘）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingConflicts {
    pub detected_at: i64,
    /// 冲突检测时云端快照的标识，用于裁决前校验云端未再变化
    #[serde(default)]
    pub remote_updated_at: i64,
    #[serde(default)]
    pub remote_device_id: String,
    pub conflicts: Vec<SyncConflict>,
}

/// WebDAV 连接配置（落盘 webdav_config.json）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebdavConfig {
    #[serde(default)]
    pub enabled: bool,
    /// 同步文件的完整 URL，例如 https://dav.example.com/iron-ssh/sync.json
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub password: String,
    /// 是否自动双向同步（关闭时仅手动点「立即同步」）
    #[serde(default = "default_auto_sync")]
    pub auto_sync: bool,
    /// 自动轮询间隔（秒）
    #[serde(default = "default_interval")]
    pub interval_secs: u64,
    /// 同步冲突处理方式
    #[serde(default = "default_conflict_policy")]
    pub conflict_policy: ConflictPolicy,
}

fn default_auto_sync() -> bool {
    true
}
fn default_interval() -> u64 {
    60
}

impl Default for WebdavConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            url: String::new(),
            username: String::new(),
            password: String::new(),
            auto_sync: default_auto_sync(),
            interval_secs: default_interval(),
            conflict_policy: default_conflict_policy(),
        }
    }
}

/// 落盘配置永不保存 WebDAV 应用密码（只存加密凭据文件）
fn write_config_file(cfg: &WebdavConfig) -> Result<()> {
    let mut clean = cfg.clone();
    clean.password.clear();
    let text = serde_json::to_string_pretty(&clean)?;
    crate::safe_write::write_atomic(config_file()?, text)?;
    Ok(())
}

pub fn load_config() -> Result<WebdavConfig> {
    let path = config_file()?;
    let mut cfg: WebdavConfig = if path.exists() {
        serde_json::from_str(&std::fs::read_to_string(&path)?)?
    } else {
        WebdavConfig::default()
    };
    // 迁移旧版明文配置中的应用密码并清除明文
    if !cfg.password.is_empty() {
        vault::set(vault::WEBDAV_PASSWORD_KEY, &cfg.password)?;
        cfg.password.clear();
        write_config_file(&cfg)?;
    }
    if let Ok(Some(pw)) = vault::get(vault::WEBDAV_PASSWORD_KEY) {
        cfg.password = pw;
    }
    Ok(cfg)
}

pub fn save_config(cfg: &WebdavConfig) -> Result<()> {
    if !cfg.password.is_empty() {
        vault::set(vault::WEBDAV_PASSWORD_KEY, &cfg.password)?;
    }
    write_config_file(cfg)
}

/// 加密信封：云端同步文件与本地基线均只暴露格式版本、随机 nonce 与密文
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncEnvelope {
    pub version: u32,
    pub nonce: String,
    pub ciphertext: String,
}

/// 云端整包加密格式版本（1 为旧版明文混合格式，仅兼容读取）
const ENVELOPE_VERSION: u32 = 2;
/// 分别绑定云端同步包与本地基线，避免密文跨用途混用
const SYNC_AAD: &[u8] = b"iron-ssh-sync-v2";
const BASE_AAD: &[u8] = b"iron-ssh-sync-base-v2";
const CONFLICT_AAD: &[u8] = b"iron-ssh-sync-conflicts-v1";

/// 上次成功同步后三方共同认可的基线快照（三方合并的 common ancestor）
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncBase {
    #[serde(default)]
    pub sessions: Vec<Session>,
    #[serde(default)]
    pub folders: Vec<Folder>,
    #[serde(default)]
    pub vault: Option<vault::VaultFile>,
}

/// 本地同步基线状态（落盘 sync_state.json，基线以密文保存）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncState {
    pub device_id: String,
    /// 上次成功同步对应的时间戳（毫秒）
    pub last_sync_at: i64,
    /// 本地会话/分组最后修改时间（毫秒）
    pub local_updated_at: i64,
    /// 加密后的三方合并基线；旧版明文 base 在 load_state 时自动迁移
    #[serde(default)]
    pub encrypted_base: Option<SyncEnvelope>,
    /// 加密后的待人工裁决冲突清单（含会话字段，绝不落明文）
    #[serde(default)]
    pub encrypted_conflicts: Option<SyncEnvelope>,
    /// 仅用于读取旧版明文 base，序列化时不再输出
    #[serde(rename = "base", default, skip_serializing)]
    legacy_base: Option<SyncBase>,
    /// 运行时明文基线，不落盘
    #[serde(skip)]
    pub base: SyncBase,
    /// 运行时待裁决冲突，不落盘
    #[serde(skip)]
    pub pending_conflicts: Option<PendingConflicts>,
}

impl SyncState {
    fn fresh() -> Self {
        Self {
            device_id: make_device_id(),
            last_sync_at: 0,
            local_updated_at: 0,
            encrypted_base: None,
            encrypted_conflicts: None,
            legacy_base: None,
            base: SyncBase::default(),
            pending_conflicts: None,
        }
    }
}

fn make_device_id() -> String {
    use std::collections::hash_map::RandomState;
    use std::hash::{BuildHasher, Hasher};
    let mut h = RandomState::new().build_hasher();
    if let Ok(n) = SystemTime::now().duration_since(UNIX_EPOCH) {
        h.write_u128(n.as_nanos());
    }
    h.write_u32(std::process::id());
    format!("{:016x}", h.finish())
}

/// 解析本地状态：支持加密基线 v2 与旧版明文 base（返回是否需要迁移）
fn decode_state(text: &str) -> Result<(SyncState, bool)> {
    let mut state: SyncState = serde_json::from_str(text)?;
    let mut migrated = false;
    if let Some(env) = state.encrypted_base.as_ref() {
        if env.version != ENVELOPE_VERSION {
            return Err(anyhow!("本地同步基线版本不受支持：{}", env.version));
        }
        let plain = vault::decrypt_bytes(&env.nonce, &env.ciphertext, BASE_AAD)
            .context("本地同步基线解密失败")?;
        state.base = serde_json::from_slice(&plain).context("本地同步基线格式无效")?;
        state.legacy_base = None;
    } else if let Some(legacy) = state.legacy_base.take() {
        state.base = legacy;
        migrated = true;
    }
    if let Some(env) = state.encrypted_conflicts.as_ref() {
        if env.version != ENVELOPE_VERSION {
            return Err(anyhow!("本地待裁决冲突版本不受支持：{}", env.version));
        }
        let plain = vault::decrypt_bytes(&env.nonce, &env.ciphertext, CONFLICT_AAD)
            .context("本地待裁决冲突解密失败")?;
        state.pending_conflicts =
            Some(serde_json::from_slice(&plain).context("本地待裁决冲突格式无效")?);
    }
    Ok((state, migrated))
}

fn encode_state(state: &SyncState) -> Result<String> {
    let mut out = state.clone();
    out.legacy_base = None;
    let plain = serde_json::to_vec(&state.base)?;
    let (nonce, ciphertext) = vault::encrypt_bytes(&plain, BASE_AAD)?;
    out.encrypted_base = Some(SyncEnvelope {
        version: ENVELOPE_VERSION,
        nonce,
        ciphertext,
    });
    out.encrypted_conflicts = match state.pending_conflicts.as_ref() {
        Some(pending) => {
            let plain = serde_json::to_vec(pending)?;
            let (nonce, ciphertext) = vault::encrypt_bytes(&plain, CONFLICT_AAD)?;
            Some(SyncEnvelope {
                version: ENVELOPE_VERSION,
                nonce,
                ciphertext,
            })
        }
        None => None,
    };
    Ok(serde_json::to_string_pretty(&out)?)
}

fn load_state() -> Result<SyncState> {
    let path = state_file()?;
    if !path.exists() {
        let s = SyncState::fresh();
        crate::safe_write::write_atomic(&path, encode_state(&s)?)?;
        return Ok(s);
    }
    let text = std::fs::read_to_string(&path)?;
    let (state, migrated) = decode_state(&text)?;
    if migrated {
        save_state(&state)?;
    }
    Ok(state)
}

fn save_state(state: &SyncState) -> Result<()> {
    crate::safe_write::write_atomic(state_file()?, encode_state(state)?)?;
    Ok(())
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 单调递增的时间戳：保证同一毫秒内的连续修改也能被识别为「较新」
fn bump_ms(prev: i64) -> i64 {
    now_ms().max(prev.saturating_add(1))
}

/// 本地会话或分组发生修改时调用，打上本地变更时间戳
pub fn mark_local_changed() -> Result<()> {
    let mut state = load_state()?;
    state.local_updated_at = bump_ms(state.local_updated_at.max(state.last_sync_at));
    save_state(&state)
}

/// 云端同步文件的内容
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncPayload {
    pub version: u32,
    /// 写入方的时间戳（毫秒）
    pub updated_at: i64,
    pub device_id: String,
    #[serde(default)]
    pub sessions: Vec<Session>,
    #[serde(default)]
    pub folders: Vec<Folder>,
    /// 加密后的凭据文件（云端只有密文）
    #[serde(default)]
    pub vault: Option<vault::VaultFile>,
}

/// 一次同步的结果，供前端刷新界面
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncResult {
    /// merged / conflict
    #[serde(default)]
    pub status: String,
    /// uploaded / downloaded / up-to-date / conflict
    pub action: String,
    /// 是否真的写入了本地文件或云端文件
    pub changed: bool,
    pub sessions: Vec<Session>,
    pub folders: Vec<Folder>,
    pub message: String,
    /// 待人工裁决的冲突（status=conflict 时非空）
    #[serde(default)]
    pub conflicts: Vec<SyncConflict>,
}

fn build_client(timeout_secs: u64) -> Result<reqwest::Client> {
    // WebDAV 同步直连目标服务器：忽略系统/环境变量代理（如 HTTP_PROXY/HTTPS_PROXY），
    // 避免代理 CONNECT 隧道在 TLS 握手阶段中断导致 "unexpected EOF during handshake"。
    reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(timeout_secs))
        .build()
        .context("创建 HTTP 客户端失败")
}

fn apply_auth(builder: reqwest::RequestBuilder, cfg: &WebdavConfig) -> reqwest::RequestBuilder {
    if !cfg.username.is_empty() {
        builder.basic_auth(&cfg.username, Some(&cfg.password))
    } else {
        builder
    }
}

/// 同步文件地址校验：必须 https 且指向具体文件，不能是 /dav/ 这类目录根地址
fn validate_sync_url(url: &str) -> Result<String> {
    let url = url.trim();
    if url.is_empty() {
        return Err(anyhow!("请先填写 WebDAV 同步文件地址"));
    }
    if !url.to_ascii_lowercase().starts_with("https://") {
        return Err(anyhow!(
            "同步地址必须使用 https://，避免应用密码与同步内容明文传输"
        ));
    }
    if url.ends_with('/') {
        return Err(anyhow!(
            "同步地址需指向具体文件（如 https://dav.jianguoyun.com/dav/IronSSH/sync.json），不能填目录根地址"
        ));
    }
    Ok(url.to_string())
}

/// 测试 WebDAV 连通性：2xx 或 404（文件尚未创建）都视为可达
pub async fn test_connection(cfg: &WebdavConfig) -> Result<String> {
    let url = validate_sync_url(&cfg.url)?;
    let client = build_client(10)?;
    let resp = apply_auth(client.get(&url), cfg)
        .send()
        .await
        .context("无法连接 WebDAV 服务器（检查地址 / 网络 / 证书）")?;
    let status = resp.status();
    if status.is_success() {
        return Ok("连接成功（云端已有同步文件）".into());
    }
    if status.as_u16() == 404 {
        return Ok("连接成功（云端暂无同步文件，首次同步将自动创建）".into());
    }
    if status.as_u16() == 401 {
        return Err(anyhow!(
            "认证失败（401）：用户名或应用密码不对，坚果云需填「应用密码」而非登录密码"
        ));
    }
    if status.as_u16() == 403 {
        return Err(anyhow!(
            "服务器拒绝访问（403 Forbidden）：若使用坚果云，请在网页端「账户信息 → 安全选项」关闭「微信二次验证」，并确认同步地址指向具体文件"
        ));
    }
    Err(anyhow!("服务器返回异常状态：{status}"))
}

async fn fetch_remote(client: &reqwest::Client, cfg: &WebdavConfig) -> Result<Option<SyncPayload>> {
    let url = validate_sync_url(&cfg.url)?;
    let resp = apply_auth(client.get(&url), cfg)
        .send()
        .await
        .context("拉取云端同步文件失败")?;
    let status = resp.status();
    if status.as_u16() == 404 {
        return Ok(None);
    }
    if !status.is_success() {
        return Err(anyhow!("拉取云端同步文件失败：{status}"));
    }
    let bytes = resp.bytes().await.context("读取云端响应失败")?;
    Ok(Some(decode_payload(&bytes)?))
}

/// 解码云端同步文件：v2 整包加密，v1 旧版明文混合格式仅兼容读取
fn decode_payload(bytes: &[u8]) -> Result<SyncPayload> {
    let value: serde_json::Value = serde_json::from_slice(bytes).context("云端同步文件格式无效")?;
    let version = value
        .get("version")
        .and_then(|v| v.as_u64())
        .and_then(|v| u32::try_from(v).ok())
        .unwrap_or(0);
    match version {
        ENVELOPE_VERSION => {
            let env: SyncEnvelope =
                serde_json::from_value(value).context("云端同步信封格式无效")?;
            let plain = vault::decrypt_bytes(&env.nonce, &env.ciphertext, SYNC_AAD)
                .context("云端同步文件解密失败（密文损坏或版本不兼容）")?;
            serde_json::from_slice(&plain).context("云端同步内容格式无效")
        }
        1 => serde_json::from_value(value).context("旧版云端同步文件格式无效"),
        other => Err(anyhow!("云端同步文件版本不受支持：{other}")),
    }
}

/// 逐级 MKCOL 创建同步文件所在的父目录（坚果云 PUT 不会自动建目录）
async fn ensure_parent_dirs(client: &reqwest::Client, cfg: &WebdavConfig, url: &str) {
    let Ok(parsed) = reqwest::Url::parse(url) else {
        return;
    };
    let segments: Vec<String> = parsed
        .path_segments()
        .map(|s| {
            s.filter(|seg| !seg.is_empty())
                .map(|s| s.to_string())
                .collect()
        })
        .unwrap_or_default();
    // 最后一段是文件名，前面的每一段都是目录
    if segments.len() < 2 {
        return;
    }
    let mut cur = format!("{}://{}/", parsed.scheme(), parsed.host_str().unwrap_or(""));
    if let Some(port) = parsed.port() {
        cur = format!(
            "{}://{}:{}/",
            parsed.scheme(),
            parsed.host_str().unwrap_or(""),
            port
        );
    }
    for seg in &segments[..segments.len() - 1] {
        cur.push_str(seg);
        cur.push('/');
        // 目录已存在（405/409）或无需创建时忽略，继续下一级
        let _ = apply_auth(
            client.request(reqwest::Method::from_bytes(b"MKCOL").unwrap(), &cur),
            cfg,
        )
        .send()
        .await;
    }
}

async fn push_remote(
    client: &reqwest::Client,
    cfg: &WebdavConfig,
    payload: &SyncPayload,
) -> Result<()> {
    let url = validate_sync_url(&cfg.url)?;
    ensure_parent_dirs(client, cfg, &url).await;
    let plain = serde_json::to_vec(payload)?;
    let (nonce, ciphertext) = vault::encrypt_bytes(&plain, SYNC_AAD)?;
    let envelope = SyncEnvelope {
        version: ENVELOPE_VERSION,
        nonce,
        ciphertext,
    };
    let body = serde_json::to_vec(&envelope)?;
    let resp = apply_auth(
        client
            .put(&url)
            .header("Content-Type", "application/json")
            .body(body),
        cfg,
    )
    .send()
    .await
    .context("上传云端同步文件失败")?;
    let status = resp.status();
    if !status.is_success() {
        return Err(anyhow!("上传云端同步文件失败：{status}"));
    }
    Ok(())
}

/// 整体应用云端快照：sessions 与 folders 任一写失败时，把已写部分恢复到应用前状态。
/// 写入/读取函数可注入，便于测试落盘失败与回滚分支。
fn apply_snapshot_with<S, F, LS, LF>(
    sessions: &[Session],
    folders: &[Folder],
    save_sessions_fn: S,
    save_folders_fn: F,
    load_sessions_fn: LS,
    load_folders_fn: LF,
) -> Result<()>
where
    S: Fn(&[Session]) -> Result<()>,
    F: Fn(&[Folder]) -> Result<()>,
    LS: Fn() -> Result<Vec<Session>>,
    LF: Fn() -> Result<Vec<Folder>>,
{
    let prev_sessions = load_sessions_fn()?;
    let prev_folders = load_folders_fn()?;
    if let Err(err) = save_sessions_fn(sessions).and_then(|_| save_folders_fn(folders)) {
        return match save_sessions_fn(&prev_sessions).and_then(|_| save_folders_fn(&prev_folders)) {
            Ok(()) => Err(err.context("应用云端快照失败，已回滚本地会话与分组")),
            Err(rb) => Err(err.context(format!("应用云端快照失败且回滚失败：{rb:#}"))),
        };
    }
    Ok(())
}

fn apply_local_snapshot(sessions: &[Session], folders: &[Folder]) -> Result<()> {
    apply_snapshot_with(
        sessions,
        folders,
        store::save_sessions,
        store::save_folders,
        store::load_sessions,
        store::load_folders,
    )
}

/// 三方合并结果：合并后的条目、冲突副本数量、以及「副本 id → 原 id」映射（用于复制凭据）
struct MergeOutcome<T> {
    items: Vec<T>,
    #[allow(dead_code)]
    conflicts: usize,
    /// (冲突副本的新 id, 来源条目原 id)
    conflict_pairs: Vec<(String, String)>,
}

/// 生成不重复的冲突副本 id
fn conflict_id(seed: &mut i64, tag: &str) -> String {
    *seed = bump_ms(*seed);
    format!("{}-conflict-{:x}", tag, *seed)
}

/// 三方合并列表顺序：谁改了顺序听谁的，双边都改则本地优先并追加云端新增项。
/// 仅调整顺序（不改任何实体字段）也必须被保留，否则自动同步会把用户刚拖好的顺序打回按 id 排序。
fn merge_order(base: &[String], local: &[String], remote: &[String]) -> Vec<String> {
    let local_changed = local != base;
    let primary: &[String] = if local_changed { local } else { remote };
    let secondary: &[String] = if local_changed { remote } else { local };
    let mut order: Vec<String> = Vec::new();
    let mut seen = BTreeSet::new();
    for id in primary.iter().chain(secondary.iter()).chain(base.iter()) {
        if seen.insert(id.clone()) {
            order.push(id.clone());
        }
    }
    order
}

/// 按 id 对基线/本地/云端做三方合并。
/// - 仅单边变更：直接采用该边（含新增、删除与列表顺序调整）
/// - 双边一致：直接采用
/// - 真冲突（双边都改且不同 / 一边删除一边修改）：记录到 detected，由人工裁决或「自动保留副本」策略决定
#[allow(clippy::too_many_arguments)]
fn merge_three_way<T, FId, FName, FCloneWith>(
    base: &[T],
    local: &[T],
    remote: &[T],
    kind: &str,
    policy: ConflictPolicy,
    decisions: &BTreeMap<String, ConflictChoice>,
    detected: &mut Vec<SyncConflict>,
    id_of: FId,
    name_of: FName,
    clone_with: FCloneWith,
    seed: &mut i64,
) -> MergeOutcome<T>
where
    T: Clone + PartialEq + Serialize,
    FId: Fn(&T) -> &str,
    FName: Fn(&T) -> &str,
    FCloneWith: Fn(&T, String, String) -> T,
{
    fn index_by_id<'a, T: 'a, F: Fn(&T) -> &str>(
        list: &'a [T],
        id_of: &F,
    ) -> BTreeMap<String, &'a T> {
        let mut m = BTreeMap::new();
        for item in list {
            m.insert(id_of(item).to_string(), item);
        }
        m
    }
    let b = index_by_id(base, &id_of);
    let l = index_by_id(local, &id_of);
    let r = index_by_id(remote, &id_of);
    let base_order: Vec<String> = base.iter().map(|x| id_of(x).to_string()).collect();
    let local_order: Vec<String> = local.iter().map(|x| id_of(x).to_string()).collect();
    let remote_order: Vec<String> = remote.iter().map(|x| id_of(x).to_string()).collect();
    let ids = merge_order(&base_order, &local_order, &remote_order);

    let mut items: Vec<T> = Vec::new();
    let mut conflicts = 0usize;
    let mut conflict_pairs: Vec<(String, String)> = Vec::new();

    for id in ids {
        let bv = b.get(&id).copied();
        let lv = l.get(&id).copied();
        let rv = r.get(&id).copied();
        let local_changed = lv != bv;
        let remote_changed = rv != bv;

        let chosen = if lv == rv {
            // 两边一致（含都删除）
            lv.cloned()
        } else if local_changed && !remote_changed {
            // 仅本地变（新增/修改/删除）
            lv.cloned()
        } else if remote_changed && !local_changed {
            // 仅云端变（新增/修改/删除）
            rv.cloned()
        } else {
            // 真冲突：记录详情供人工裁决；未裁决时按「两者都保留」生成候选结果，上层会暂停落盘
            conflicts += 1;
            let key = format!("{kind}:{id}");
            let conflict_type = if lv.is_some() && rv.is_some() {
                "both-modified"
            } else {
                "delete-vs-edit"
            };
            detected.push(SyncConflict {
                key: key.clone(),
                kind: kind.to_string(),
                name: name_of(lv.or(rv).or(bv).unwrap()).to_string(),
                conflict_type: conflict_type.to_string(),
                base: bv.map(|v| serde_json::to_value(v).unwrap_or_default()),
                local: lv.map(|v| serde_json::to_value(v).unwrap_or_default()),
                remote: rv.map(|v| serde_json::to_value(v).unwrap_or_default()),
            });
            let choice = match policy {
                ConflictPolicy::AutoCopy => ConflictChoice::KeepBoth,
                ConflictPolicy::Ask => decisions
                    .get(&key)
                    .copied()
                    .unwrap_or(ConflictChoice::KeepBoth),
            };
            match choice {
                ConflictChoice::KeepLocal => lv.cloned(),
                ConflictChoice::KeepRemote => rv.cloned(),
                ConflictChoice::KeepBoth => {
                    if let (Some(l_item), Some(r_item)) = (lv, rv) {
                        let new_id = conflict_id(seed, id_of(r_item));
                        let id_of_local = id_of(l_item).to_string();
                        let copy = clone_with(r_item, new_id.clone(), id_of_local.clone());
                        conflict_pairs.push((new_id, id_of_local));
                        items.push(copy);
                        Some(l_item.clone())
                    } else {
                        // 一边删除、一边修改：无法保留「已删除」副本，退化为保留修改方
                        lv.or(rv).cloned()
                    }
                }
            }
        };
        if let Some(item) = chosen {
            items.push(item);
        }
    }
    MergeOutcome {
        items,
        conflicts,
        conflict_pairs,
    }
}

/// 凭据条目三方合并：与 vault::merge_entries 一致，但把「同一 key 两端都改且不同」纳入人工裁决。
/// 出站结构只包含「有无已保存凭据」，绝不携带密码或口令明文。
fn merge_vault_with_conflicts(
    base_vault: Option<&vault::VaultFile>,
    local_vault: Option<&vault::VaultFile>,
    remote_vault: Option<&vault::VaultFile>,
    session_names: &BTreeMap<String, String>,
    policy: ConflictPolicy,
    decisions: &BTreeMap<String, ConflictChoice>,
    detected: &mut Vec<SyncConflict>,
) -> Result<BTreeMap<String, String>> {
    let b = vault::entries_of(base_vault)?;
    let l = vault::entries_of(local_vault)?;
    let r = vault::entries_of(remote_vault)?;
    let local_newer = local_vault.map(|f| f.updated_at).unwrap_or(0)
        >= remote_vault.map(|f| f.updated_at).unwrap_or(0);
    let keys: BTreeSet<&String> = b.keys().chain(l.keys()).chain(r.keys()).collect();
    let mut out = BTreeMap::new();
    for key in keys {
        let bv = b.get(key);
        let lv = l.get(key);
        let rv = r.get(key);
        let default_value = if lv == rv {
            lv.cloned()
        } else if lv == bv {
            rv.cloned()
        } else if rv == bv || local_newer {
            lv.cloned()
        } else {
            rv.cloned()
        };
        let chosen = if lv == rv || lv == bv || rv == bv {
            default_value
        } else {
            let conflict_key = format!("credential:{key}");
            let (label, sid) = match key.split_once(':') {
                Some(("password", sid)) => ("登录密码", sid),
                Some(("passphrase", sid)) => ("私钥口令", sid),
                _ => ("凭据", key.as_str()),
            };
            let name = match session_names.get(sid) {
                Some(s) => format!("{s} · {label}"),
                None => format!("{label}（{sid}）"),
            };
            detected.push(SyncConflict {
                key: conflict_key.clone(),
                kind: "credential".into(),
                name,
                conflict_type: "both-modified".into(),
                base: bv.map(|_| serde_json::json!({ "saved": true })),
                local: lv.map(|_| serde_json::json!({ "saved": true })),
                remote: rv.map(|_| serde_json::json!({ "saved": true })),
            });
            match policy {
                ConflictPolicy::AutoCopy => default_value,
                ConflictPolicy::Ask => match decisions.get(&conflict_key) {
                    Some(ConflictChoice::KeepLocal) => lv.cloned(),
                    Some(ConflictChoice::KeepRemote) => rv.cloned(),
                    _ => default_value,
                },
            }
        };
        if let Some(v) = chosen {
            out.insert(key.clone(), v);
        }
    }
    Ok(out)
}

/// 为冲突副本复制凭据库条目（password:<id> / passphrase:<id>）
fn clone_conflict_credentials(entries: &mut BTreeMap<String, String>, pairs: &[(String, String)]) {
    for (new_id, old_id) in pairs {
        for prefix in ["password", "passphrase"] {
            let src = format!("{}:{}", prefix, old_id);
            if let Some(secret) = entries.get(&src).cloned() {
                entries.insert(format!("{}:{}", prefix, new_id), secret);
            }
        }
    }
}

/// 读取当前待人工裁决的冲突清单
pub fn get_pending_conflicts() -> Result<Vec<SyncConflict>> {
    Ok(load_state()?
        .pending_conflicts
        .map(|p| p.conflicts)
        .unwrap_or_default())
}

fn conflict_result(state: &SyncState) -> Result<SyncResult> {
    let conflicts = state
        .pending_conflicts
        .as_ref()
        .map(|p| p.conflicts.clone())
        .unwrap_or_default();
    Ok(SyncResult {
        status: "conflict".into(),
        action: "conflict".into(),
        changed: false,
        sessions: store::load_sessions()?,
        folders: store::load_folders()?,
        message: format!(
            "发现 {} 处同步冲突，已暂停同步，等待人工裁决",
            conflicts.len()
        ),
        conflicts,
    })
}

/// 执行一次逐实体三方合并同步，返回最新的会话与分组（调用方据此刷新界面）
pub async fn sync_once(cfg: &WebdavConfig) -> Result<SyncResult> {
    sync_with_decisions(cfg, None).await
}

/// 按用户逐条裁决继续同步；裁决覆盖所有待处理冲突后才写本地与云端
pub async fn resolve_conflicts(
    cfg: &WebdavConfig,
    decisions: BTreeMap<String, ConflictChoice>,
) -> Result<SyncResult> {
    if decisions.is_empty() {
        return Err(anyhow!("请至少选择一项冲突处理方式"));
    }
    sync_with_decisions(cfg, Some(decisions)).await
}

async fn sync_with_decisions(
    cfg: &WebdavConfig,
    decisions: Option<BTreeMap<String, ConflictChoice>>,
) -> Result<SyncResult> {
    validate_sync_url(&cfg.url)?;
    let client = build_client(15)?;
    let mut state = load_state()?;
    let device_id = state.device_id.clone();

    // 已有待裁决冲突且仍为人工裁决模式：直接返回清单，避免轮询反复请求或偷偷推送覆盖
    if decisions.is_none()
        && cfg.conflict_policy == ConflictPolicy::Ask
        && state.pending_conflicts.is_some()
    {
        return conflict_result(&state);
    }
    let mut decisions = match decisions {
        Some(d) => {
            let pending = state
                .pending_conflicts
                .as_ref()
                .ok_or_else(|| anyhow!("当前没有待处理的同步冲突"))?;
            let missing = pending
                .conflicts
                .iter()
                .filter(|c| !d.contains_key(&c.key))
                .count();
            if missing > 0 {
                return Err(anyhow!("还有 {missing} 处冲突未选择处理方式"));
            }
            d
        }
        None => BTreeMap::new(),
    };

    let remote = fetch_remote(&client, cfg).await?;

    let local_sessions = store::load_sessions()?;
    let local_folders = store::load_folders()?;
    let local_vault = vault::export_file();
    let local_entries = vault::local_entries()?;
    let local_vault_ts = local_vault.as_ref().map(|v| v.updated_at).unwrap_or(0);
    let remote_vault = remote.as_ref().and_then(|r| r.vault.clone());
    let remote_vault_ts = remote_vault.as_ref().map(|v| v.updated_at).unwrap_or(0);
    let remote_ts = remote.as_ref().map(|r| r.updated_at).unwrap_or(0);
    let remote_device_id = remote.as_ref().map(|r| r.device_id.as_str()).unwrap_or("");
    // 等待裁决期间若云端又被其他设备更新，丢弃本次裁决并重新检测冲突，避免基于旧内容覆盖新改动
    if !decisions.is_empty() {
        if let Some(pending) = state.pending_conflicts.as_ref() {
            if remote_ts != pending.remote_updated_at
                || remote_device_id != pending.remote_device_id
            {
                decisions.clear();
            }
        }
    }

    let r_sessions = remote
        .as_ref()
        .map(|r| r.sessions.clone())
        .unwrap_or_default();
    let r_folders = remote
        .as_ref()
        .map(|r| r.folders.clone())
        .unwrap_or_default();
    let base = state.base.clone();

    // 本轮统一生效时间戳（单调递增）
    let ts = bump_ms(
        state
            .last_sync_at
            .max(state.local_updated_at)
            .max(local_vault_ts)
            .max(remote_ts)
            .max(remote_vault_ts),
    );
    let mut seed = ts;
    let mut detected: Vec<SyncConflict> = Vec::new();

    // 1) 会话按 id 三方合并；冲突时按策略或人工裁决决定
    let session_merge = merge_three_way(
        &base.sessions,
        &local_sessions,
        &r_sessions,
        "session",
        cfg.conflict_policy,
        &decisions,
        &mut detected,
        |s| s.id.as_str(),
        |s| s.name.as_str(),
        |remote_s, new_id, _old_id| {
            let mut copy = remote_s.clone();
            copy.id = new_id;
            copy.name = format!("{} (冲突副本)", remote_s.name);
            copy
        },
        &mut seed,
    );

    // 2) 分组三方合并
    let folder_merge = merge_three_way(
        &base.folders,
        &local_folders,
        &r_folders,
        "folder",
        cfg.conflict_policy,
        &decisions,
        &mut detected,
        |f| f.id.as_str(),
        |f| f.name.as_str(),
        |remote_f, new_id, _old_id| {
            let mut copy = remote_f.clone();
            copy.id = new_id;
            copy.name = format!("{} (冲突副本)", remote_f.name);
            copy
        },
        &mut seed,
    );

    let final_sessions = session_merge.items;
    let final_folders = folder_merge.items;

    // 3) 加密凭据逐条目三方合并，并为会话冲突副本复制对应凭据
    let session_names: BTreeMap<String, String> = final_sessions
        .iter()
        .map(|s| (s.id.clone(), s.name.clone()))
        .collect();
    let mut merged_entries = merge_vault_with_conflicts(
        base.vault.as_ref(),
        local_vault.as_ref(),
        remote_vault.as_ref(),
        &session_names,
        cfg.conflict_policy,
        &decisions,
        &mut detected,
    )?;
    clone_conflict_credentials(&mut merged_entries, &session_merge.conflict_pairs);

    let remote_entries = vault::merge_entries(None, None, remote_vault.as_ref())?;
    let vault_local_changed = merged_entries != local_entries;
    let vault_remote_changed = merged_entries != remote_entries;
    // 仅在条目内容真有变化时重新加密写回（避免随机 nonce 造成的无谓来回推送）
    let final_vault = if vault_local_changed || vault_remote_changed {
        Some(vault::write_merged(&merged_entries, ts)?)
    } else {
        local_vault.clone()
    };

    // 人工裁决模式：有未决冲突时暂停落盘与推送，并把冲突清单加密保存，等待用户裁决
    if cfg.conflict_policy == ConflictPolicy::Ask && !detected.is_empty() {
        state.pending_conflicts = Some(PendingConflicts {
            detected_at: ts,
            remote_updated_at: remote_ts,
            remote_device_id: remote_device_id.to_string(),
            conflicts: detected.clone(),
        });
        save_state(&state)?;
        return Ok(SyncResult {
            status: "conflict".into(),
            action: "conflict".into(),
            changed: false,
            sessions: local_sessions,
            folders: local_folders,
            message: format!(
                "发现 {} 处同步冲突，已暂停同步，等待人工裁决",
                detected.len()
            ),
            conflicts: detected,
        });
    }

    // 4) 判定本地/云端各自是否需要更新
    let local_sessions_changed = final_sessions != local_sessions;
    let local_folders_changed = final_folders != local_folders;
    let local_changed = local_sessions_changed || local_folders_changed || vault_local_changed;
    let remote_changed = final_sessions != r_sessions
        || final_folders != r_folders
        || vault_remote_changed
        || remote.is_none();

    if local_sessions_changed || local_folders_changed {
        apply_local_snapshot(&final_sessions, &final_folders)?;
    }
    if remote_changed {
        let payload = SyncPayload {
            version: 1,
            updated_at: ts,
            device_id: device_id.clone(),
            sessions: final_sessions.clone(),
            folders: final_folders.clone(),
            vault: final_vault.clone(),
        };
        push_remote(&client, cfg, &payload).await?;
    }

    // 5) 把三方共同基线更新为本次合并结果，供下一轮继续三方合并
    state.base = SyncBase {
        sessions: final_sessions.clone(),
        folders: final_folders.clone(),
        vault: final_vault.clone(),
    };
    state.last_sync_at = ts;
    state.local_updated_at = ts;
    state.pending_conflicts = None;
    save_state(&state)?;

    let conflicts = detected.len();
    let (action, message) = if !local_changed && !remote_changed {
        ("up-to-date".to_string(), "已是最新".to_string())
    } else {
        let action = if local_changed {
            "downloaded"
        } else {
            "uploaded"
        };
        let message = if decisions.is_empty() && conflicts > 0 {
            format!("已智能合并，保留 {conflicts} 处冲突副本（未覆盖任何配置）")
        } else if !decisions.is_empty() {
            format!("已按裁决完成同步，处理 {} 处冲突", detected.len())
        } else if local_changed && remote_changed {
            "已双向合并本地与云端配置".to_string()
        } else if local_changed {
            "已从云端合并最新配置".to_string()
        } else {
            "已将本地配置合并到云端".to_string()
        };
        (action.to_string(), message)
    };

    Ok(SyncResult {
        status: "merged".into(),
        action,
        changed: local_changed || remote_changed,
        sessions: final_sessions,
        folders: final_folders,
        message,
        conflicts: vec![],
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_defaults_and_roundtrip() {
        let cfg = WebdavConfig::default();
        assert!(!cfg.enabled);
        assert!(cfg.auto_sync);
        assert_eq!(cfg.interval_secs, 60);
        let json = serde_json::to_string(&cfg).unwrap();
        let back: WebdavConfig = serde_json::from_str(&json).unwrap();
        assert_eq!(back.interval_secs, 60);
    }

    #[test]
    fn bump_ms_is_strictly_greater() {
        let prev = now_ms();
        assert!(bump_ms(prev) > prev);
    }

    fn sample_session(id: &str) -> Session {
        Session {
            id: id.into(),
            ip: "127.0.0.1".into(),
            name: id.into(),
            user: "root".into(),
            port: 22,
            os_hint: None,
            nic: None,
            note: None,
            auth_type: None,
            key_path: None,
            password_saved: false,
            passphrase_saved: false,
            folder_id: None,
        }
    }

    fn merge_sessions(
        base: &[Session],
        local: &[Session],
        remote: &[Session],
    ) -> MergeOutcome<Session> {
        merge_sessions_with(
            base,
            local,
            remote,
            ConflictPolicy::AutoCopy,
            &BTreeMap::new(),
            &mut Vec::new(),
        )
    }

    fn merge_sessions_with(
        base: &[Session],
        local: &[Session],
        remote: &[Session],
        policy: ConflictPolicy,
        decisions: &BTreeMap<String, ConflictChoice>,
        detected: &mut Vec<SyncConflict>,
    ) -> MergeOutcome<Session> {
        let mut seed = now_ms();
        merge_three_way(
            base,
            local,
            remote,
            "session",
            policy,
            decisions,
            detected,
            |s| s.id.as_str(),
            |s| s.name.as_str(),
            |r, new_id, _| {
                let mut c = r.clone();
                c.id = new_id;
                c.name = format!("{} (冲突副本)", r.name);
                c
            },
            &mut seed,
        )
    }

    #[test]
    fn merge_preserves_local_reorder_only_change() {
        // 仅拖动调整顺序（实体字段完全不变）：自动同步不得把顺序打回基线/云端
        let base = vec![
            sample_session("a"),
            sample_session("b"),
            sample_session("c"),
        ];
        let local = vec![
            sample_session("c"),
            sample_session("a"),
            sample_session("b"),
        ];
        let out = merge_sessions(&base, &local, &base);
        assert_eq!(out.conflicts, 0);
        let ids: Vec<&str> = out.items.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(ids, vec!["c", "a", "b"]);
    }

    #[test]
    fn merge_preserves_remote_reorder_only_change() {
        let base = vec![sample_session("a"), sample_session("b")];
        let remote = vec![sample_session("b"), sample_session("a")];
        let out = merge_sessions(&base, &base, &remote);
        assert_eq!(out.conflicts, 0);
        let ids: Vec<&str> = out.items.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(ids, vec!["b", "a"]);
    }

    #[test]
    fn merge_keeps_both_sides_additions() {
        // 用户场景：本地与云端各自新增会话，合并后应全部保留，互不覆盖
        let base = vec![sample_session("base")];
        let local = vec![sample_session("base"), sample_session("local-new")];
        let remote = vec![sample_session("base"), sample_session("remote-new")];
        let out = merge_sessions(&base, &local, &remote);
        let ids: Vec<&str> = out.items.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(ids, vec!["base", "local-new", "remote-new"]);
        assert_eq!(out.conflicts, 0);
    }

    #[test]
    fn merge_single_side_edit_and_delete() {
        let base = vec![
            sample_session("a"),
            sample_session("b"),
            sample_session("c"),
        ];
        let mut local = base.clone();
        local[0].name = "local-edited".into(); // 本地改 a
        local.remove(2); // 本地删 c
        let mut remote = base.clone();
        remote[1].name = "remote-edited".into(); // 云端改 b
        let out = merge_sessions(&base, &local, &remote);
        assert_eq!(out.conflicts, 0);
        let m: std::collections::BTreeMap<&str, &str> = out
            .items
            .iter()
            .map(|s| (s.id.as_str(), s.name.as_str()))
            .collect();
        assert_eq!(m.get("a"), Some(&"local-edited"));
        assert_eq!(m.get("b"), Some(&"remote-edited"));
        assert_eq!(m.get("c"), None);
    }

    #[test]
    fn merge_conflict_keeps_conflict_copy() {
        // 双边都改同一条且不同 → B 策略：本地为主，云端另存冲突副本，不丢数据
        let base = vec![sample_session("x")];
        let mut local = base.clone();
        local[0].name = "local-version".into();
        let mut remote = base.clone();
        remote[0].name = "remote-version".into();
        let out = merge_sessions(&base, &local, &remote);
        assert_eq!(out.conflicts, 1);
        assert_eq!(out.items.len(), 2);
        assert!(out.items.iter().any(|s| s.name == "local-version"));
        assert!(out
            .items
            .iter()
            .any(|s| s.name == "remote-version (冲突副本)"));
        assert_eq!(out.conflict_pairs.len(), 1);
    }

    #[test]
    fn merge_delete_vs_edit_keeps_modified() {
        // 一边删除、一边修改 → 保留修改方，避免误删数据
        let base = vec![sample_session("d"), sample_session("e")];
        let local = vec![sample_session("e")]; // 本地删 d
        let mut remote = base.clone();
        remote[0].name = "remote-edited-d".into(); // 云端改 d
        let out = merge_sessions(&base, &local, &remote);
        assert_eq!(out.conflicts, 1);
        assert!(out
            .items
            .iter()
            .any(|s| s.id == "d" && s.name == "remote-edited-d"));
        assert!(out.items.iter().any(|s| s.id == "e"));
    }

    #[test]
    fn clone_conflict_credentials_copies_password() {
        let mut entries = BTreeMap::new();
        entries.insert("password:s-1".into(), "secret".into());
        entries.insert("passphrase:s-1".into(), "phrase".into());
        clone_conflict_credentials(&mut entries, &[("s-1-conflict-abc".into(), "s-1".into())]);
        assert_eq!(
            entries.get("password:s-1-conflict-abc"),
            Some(&"secret".to_string())
        );
        assert_eq!(
            entries.get("passphrase:s-1-conflict-abc"),
            Some(&"phrase".to_string())
        );
    }

    #[test]
    fn snapshot_rolls_back_when_folders_write_fails() {
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc, Mutex,
        };
        let cur_s = vec![sample_session("old")];
        let cur_f = vec![Folder {
            id: "f1".into(),
            name: "old".into(),
            parent_id: None,
        }];
        let mem_s = Arc::new(Mutex::new(cur_s.clone()));
        let mem_f = Arc::new(Mutex::new(cur_f.clone()));
        let ws = mem_s.clone();
        let wf = mem_f.clone();
        let ls = mem_s.clone();
        let lf = mem_f.clone();
        let fail_once = AtomicUsize::new(0);
        let err = apply_snapshot_with(
            &[sample_session("new")],
            &[Folder {
                id: "f2".into(),
                name: "new".into(),
                parent_id: None,
            }],
            move |v| {
                *ws.lock().unwrap() = v.to_vec();
                Ok(())
            },
            move |v| {
                if fail_once.fetch_add(1, Ordering::SeqCst) == 0 {
                    anyhow::bail!("模拟分组写入失败")
                }
                *wf.lock().unwrap() = v.to_vec();
                Ok(())
            },
            move || Ok(ls.lock().unwrap().clone()),
            move || Ok(lf.lock().unwrap().clone()),
        )
        .unwrap_err();
        assert!(format!("{err:#}").contains("已回滚"));
        assert_eq!(*mem_s.lock().unwrap(), cur_s);
        assert_eq!(*mem_f.lock().unwrap(), cur_f);
    }

    #[test]
    fn snapshot_reports_when_rollback_also_fails() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let calls = AtomicUsize::new(0);
        let err = apply_snapshot_with(
            &[sample_session("new")],
            &[],
            |_| Ok(()),
            |_| anyhow::bail!("分组写入失败"),
            || Ok(vec![sample_session("old")]),
            || {
                if calls.fetch_add(1, Ordering::SeqCst) == 0 {
                    Ok(vec![])
                } else {
                    anyhow::bail!("回滚读取也失败")
                }
            },
        )
        .unwrap_err();
        assert!(format!("{err:#}").contains("回滚失败"));
    }

    #[test]
    fn validate_sync_url_requires_https_and_file_path() {
        assert!(validate_sync_url("https://dav.example.com/iron-ssh/sync.json").is_ok());
        assert!(validate_sync_url("http://dav.example.com/iron-ssh/sync.json").is_err());
        assert!(validate_sync_url("https://dav.example.com/dav/").is_err());
    }

    fn sample_payload() -> SyncPayload {
        let mut s = sample_session("s-secret-mark");
        s.ip = "10.10.10.181".into();
        s.note = Some("机密备注标记".into());
        SyncPayload {
            version: 1,
            updated_at: 1_700_000_000_000,
            device_id: "device-secret-mark".into(),
            sessions: vec![s],
            folders: vec![],
            vault: None,
        }
    }

    /// 按 push_remote 同样的方式生成云端明文信封字节
    fn envelope_bytes(payload: &SyncPayload, aad: &[u8]) -> Vec<u8> {
        let plain = serde_json::to_vec(payload).unwrap();
        let (nonce, ciphertext) = vault::encrypt_bytes(&plain, aad).unwrap();
        let env = SyncEnvelope {
            version: ENVELOPE_VERSION,
            nonce,
            ciphertext,
        };
        serde_json::to_vec(&env).unwrap()
    }

    #[test]
    fn sync_envelope_hides_all_fields_and_roundtrips() {
        let payload = sample_payload();
        let bytes = envelope_bytes(&payload, SYNC_AAD);
        let text = String::from_utf8(bytes.clone()).unwrap();
        assert!(!text.contains("10.10.10.181"));
        assert!(!text.contains("机密备注标记"));
        assert!(!text.contains("device-secret-mark"));
        assert!(!text.contains("s-secret-mark"));
        assert_eq!(decode_payload(&bytes).unwrap().sessions, payload.sessions);
        assert_eq!(decode_payload(&bytes).unwrap().device_id, payload.device_id);

        // AAD 错配应拒绝
        let wrong_aad = envelope_bytes(&payload, BASE_AAD);
        assert!(decode_payload(&wrong_aad).is_err());

        // 密文被篡改应拒绝
        use base64::{engine::general_purpose::STANDARD, Engine as _};
        let mut env: SyncEnvelope = serde_json::from_slice(&bytes).unwrap();
        let mut raw = STANDARD.decode(&env.ciphertext).unwrap();
        raw[0] ^= 0x01;
        env.ciphertext = STANDARD.encode(raw);
        let tampered = serde_json::to_vec(&env).unwrap();
        assert!(decode_payload(&tampered).is_err());

        // 未知版本应明确报错
        let unknown = br#"{"version":99,"nonce":"","ciphertext":""}"#;
        assert!(format!("{:#}", decode_payload(unknown).unwrap_err()).contains("版本不受支持"));
    }

    #[test]
    fn decode_payload_still_reads_legacy_v1_plaintext() {
        let bytes = serde_json::to_vec(&sample_payload()).unwrap();
        let back = decode_payload(&bytes).unwrap();
        assert_eq!(back.version, 1);
        assert_eq!(back.sessions[0].ip, "10.10.10.181");
    }

    #[test]
    fn sync_state_encrypts_base_and_migrates_legacy() {
        let mut state = SyncState::fresh();
        state.base = SyncBase {
            sessions: vec![sample_session("s-base-mark")],
            folders: vec![],
            vault: None,
        };
        let text = encode_state(&state).unwrap();
        assert!(!text.contains("s-base-mark"));
        assert!(!text.contains("127.0.0.1"));
        assert!(!text.contains("\"base\""));
        let (back, migrated) = decode_state(&text).unwrap();
        assert!(!migrated);
        assert_eq!(back.base.sessions, state.base.sessions);

        // 旧版明文 base 应能读入并触发迁移
        let legacy = format!(
            r#"{{"deviceId":"d1","lastSyncAt":1,"localUpdatedAt":1,"base":{}}}"#,
            serde_json::to_string(&state.base).unwrap()
        );
        let (migrated_state, needs_migrate) = decode_state(&legacy).unwrap();
        assert!(needs_migrate);
        assert_eq!(migrated_state.base.sessions, state.base.sessions);
        assert!(!encode_state(&migrated_state).unwrap().contains("\"base\""));
    }

    #[test]
    fn ask_policy_collects_conflict_details_and_applies_decisions() {
        let base = vec![sample_session("x")];
        let mut local = base.clone();
        local[0].name = "local-version".into();
        local[0].ip = "10.0.0.1".into();
        let mut remote = base.clone();
        remote[0].name = "remote-version".into();
        remote[0].ip = "10.0.0.2".into();

        let mut detected = Vec::new();
        let out = merge_sessions_with(
            &base,
            &local,
            &remote,
            ConflictPolicy::Ask,
            &BTreeMap::new(),
            &mut detected,
        );
        assert_eq!(detected.len(), 1);
        assert_eq!(detected[0].key, "session:x");
        assert_eq!(detected[0].kind, "session");
        assert_eq!(detected[0].conflict_type, "both-modified");
        assert_eq!(detected[0].local.as_ref().unwrap()["ip"], "10.0.0.1");
        assert_eq!(detected[0].remote.as_ref().unwrap()["ip"], "10.0.0.2");
        // 未裁决时候选结果仍保留两边，但上层会暂停落盘
        assert_eq!(out.items.len(), 2);

        let mut decisions = BTreeMap::new();
        decisions.insert("session:x".into(), ConflictChoice::KeepLocal);
        let mut detected = Vec::new();
        let out = merge_sessions_with(
            &base,
            &local,
            &remote,
            ConflictPolicy::Ask,
            &decisions,
            &mut detected,
        );
        assert_eq!(out.items.len(), 1);
        assert_eq!(out.items[0].name, "local-version");
        assert_eq!(out.items[0].ip, "10.0.0.1");
        assert_eq!(detected.len(), 1);

        decisions.insert("session:x".into(), ConflictChoice::KeepRemote);
        let out = merge_sessions_with(
            &base,
            &local,
            &remote,
            ConflictPolicy::Ask,
            &decisions,
            &mut Vec::new(),
        );
        assert_eq!(out.items.len(), 1);
        assert_eq!(out.items[0].name, "remote-version");
        assert_eq!(out.items[0].ip, "10.0.0.2");
    }

    #[test]
    fn ask_policy_delete_vs_edit_can_choose_deletion() {
        let base = vec![sample_session("d"), sample_session("e")];
        let local = vec![sample_session("e")];
        let mut remote = base.clone();
        remote[0].name = "remote-edited-d".into();

        let mut decisions = BTreeMap::new();
        decisions.insert("session:d".into(), ConflictChoice::KeepLocal);
        let out = merge_sessions_with(
            &base,
            &local,
            &remote,
            ConflictPolicy::Ask,
            &decisions,
            &mut Vec::new(),
        );
        assert!(!out.items.iter().any(|s| s.id == "d"));

        decisions.insert("session:d".into(), ConflictChoice::KeepRemote);
        let out = merge_sessions_with(
            &base,
            &local,
            &remote,
            ConflictPolicy::Ask,
            &decisions,
            &mut Vec::new(),
        );
        assert!(out
            .items
            .iter()
            .any(|s| s.id == "d" && s.name == "remote-edited-d"));
    }

    #[test]
    fn pending_conflicts_are_encrypted_at_rest() {
        let mut state = SyncState::fresh();
        let mut s = sample_session("s-conflict-mark");
        s.ip = "10.20.30.40".into();
        s.note = Some("待裁决机密备注".into());
        state.pending_conflicts = Some(PendingConflicts {
            detected_at: 1_700_000_000_000,
            remote_updated_at: 1_699_999_999_999,
            remote_device_id: "other-device".into(),
            conflicts: vec![SyncConflict {
                key: "session:s-conflict-mark".into(),
                kind: "session".into(),
                name: s.name.clone(),
                conflict_type: "both-modified".into(),
                base: None,
                local: Some(serde_json::to_value(&s).unwrap()),
                remote: None,
            }],
        });
        let text = encode_state(&state).unwrap();
        assert!(!text.contains("10.20.30.40"));
        assert!(!text.contains("待裁决机密备注"));
        assert!(!text.contains("s-conflict-mark"));
        let (back, migrated) = decode_state(&text).unwrap();
        assert!(!migrated);
        assert_eq!(
            back.pending_conflicts.unwrap().conflicts,
            state.pending_conflicts.unwrap().conflicts
        );
    }

    fn sample_vault_file(entries: &[(&str, &str)], ts: i64) -> vault::VaultFile {
        let map: BTreeMap<&str, &str> = entries.iter().copied().collect();
        let plain = serde_json::to_vec(&serde_json::json!({ "entries": map })).unwrap();
        let (nonce, ciphertext) = vault::encrypt_bytes(&plain, &[]).unwrap();
        vault::VaultFile {
            version: vault::VERSION,
            updated_at: ts,
            nonce,
            ciphertext,
        }
    }

    #[test]
    fn credential_conflicts_are_detected_and_resolved_without_plaintext() {
        let base = Some(sample_vault_file(&[("password:s-1", "base-pw")], 100));
        let local = Some(sample_vault_file(
            &[("password:s-1", "local-secret-pw")],
            200,
        ));
        let remote = Some(sample_vault_file(
            &[("password:s-1", "remote-secret-pw")],
            300,
        ));
        let mut names = BTreeMap::new();
        names.insert("s-1".into(), "生产机".into());

        let mut detected = Vec::new();
        let empty = BTreeMap::new();
        let out = merge_vault_with_conflicts(
            base.as_ref(),
            local.as_ref(),
            remote.as_ref(),
            &names,
            ConflictPolicy::Ask,
            &empty,
            &mut detected,
        )
        .unwrap();
        assert_eq!(detected.len(), 1);
        assert_eq!(detected[0].key, "credential:password:s-1");
        assert_eq!(detected[0].name, "生产机 · 登录密码");
        let text = serde_json::to_string(&detected).unwrap();
        assert!(!text.contains("local-secret-pw"));
        assert!(!text.contains("remote-secret-pw"));
        assert_eq!(
            out.get("password:s-1").map(String::as_str),
            Some("remote-secret-pw")
        );

        let mut decisions = BTreeMap::new();
        decisions.insert("credential:password:s-1".into(), ConflictChoice::KeepLocal);
        let out = merge_vault_with_conflicts(
            base.as_ref(),
            local.as_ref(),
            remote.as_ref(),
            &names,
            ConflictPolicy::Ask,
            &decisions,
            &mut Vec::new(),
        )
        .unwrap();
        assert_eq!(
            out.get("password:s-1").map(String::as_str),
            Some("local-secret-pw")
        );
    }
}
