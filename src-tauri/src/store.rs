use crate::safe_write;
use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    pub id: String,
    pub ip: String,
    /// 连接名称（显示在标签上）；为空时由前端回退显示 IP
    #[serde(default)]
    pub name: String,
    pub user: String,
    pub port: u16,
    #[serde(default)]
    pub os_hint: Option<String>,
    #[serde(default)]
    pub nic: Option<String>,
    #[serde(default)]
    pub note: Option<String>,
    #[serde(default)]
    pub auth_type: Option<String>,
    #[serde(default)]
    pub key_path: Option<String>,
    #[serde(default)]
    pub password_saved: bool,
    #[serde(default)]
    pub passphrase_saved: bool,
    /// 所属文件夹 id；为空表示未分组
    #[serde(default)]
    pub folder_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Folder {
    pub id: String,
    pub name: String,
    /// 父目录 id；None 表示根目录。旧 folders.json 无此字段时兼容为根目录
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
}

fn sessions_file() -> Result<PathBuf> {
    let dir = dirs::config_dir()
        .context("无法定位用户配置目录")?
        .join("iron-ssh");
    fs::create_dir_all(&dir)?;
    Ok(dir.join("sessions.json"))
}

pub fn load_sessions() -> Result<Vec<Session>> {
    let path = sessions_file()?;
    if !path.exists() {
        let defaults = default_sessions();
        save_sessions(&defaults)?;
        return Ok(defaults);
    }
    let text = fs::read_to_string(&path)?;
    let mut list: Vec<Session> = serde_json::from_str(&text)?;
    let mut repaired = false;
    for s in &mut list {
        // 兼容旧配置：没有名称时用 IP 作为名称
        if s.name.trim().is_empty() {
            s.name = s.ip.clone();
        }
        // 与本地加密凭据文件核对「已保存」标记，避免旧版迁移或换机后误判
        if s.password_saved
            && !crate::vault::get(&format!("password:{}", s.id))
                .ok()
                .flatten()
                .is_some()
        {
            s.password_saved = false;
            repaired = true;
        }
        if s.passphrase_saved
            && !crate::vault::get(&format!("passphrase:{}", s.id))
                .ok()
                .flatten()
                .is_some()
        {
            s.passphrase_saved = false;
            repaired = true;
        }
    }
    if repaired {
        save_sessions(&list)?;
    }
    Ok(list)
}

pub fn save_sessions(sessions: &[Session]) -> Result<()> {
    let path = sessions_file()?;
    let text = serde_json::to_string_pretty(sessions)?;
    safe_write::write_atomic(path, text)?;
    Ok(())
}

/// 登录弹窗勾选「记住密码」并成功加密保存后，同步更新会话上的标记（供界面提示与云同步使用）
pub fn set_password_saved(session_id: &str, saved: bool) -> Result<()> {
    let mut sessions = load_sessions()?;
    let mut changed = false;
    for s in &mut sessions {
        if s.id == session_id && s.password_saved != saved {
            s.password_saved = saved;
            changed = true;
            break;
        }
    }
    if changed {
        save_sessions(&sessions)?;
        crate::webdav::mark_local_changed()?;
    }
    Ok(())
}

fn default_sessions() -> Vec<Session> {
    vec![
        Session {
            id: "s1".into(),
            ip: "10.10.10.181".into(),
            name: "主业务节点".into(),
            user: "root".into(),
            port: 22,
            os_hint: Some("Debian 12".into()),
            nic: None,
            note: Some("主业务节点".into()),
            auth_type: None,
            key_path: None,
            password_saved: false,
            passphrase_saved: false,
            folder_id: None,
        },
        Session {
            id: "s2".into(),
            ip: "10.10.10.182".into(),
            name: "数据库节点".into(),
            user: "root".into(),
            port: 22,
            os_hint: Some("Debian 12".into()),
            nic: None,
            note: Some("数据库节点".into()),
            auth_type: None,
            key_path: None,
            password_saved: false,
            passphrase_saved: false,
            folder_id: None,
        },
        Session {
            id: "s4".into(),
            ip: "192.168.5.10".into(),
            name: "本地测试机".into(),
            user: "jopa".into(),
            port: 22,
            os_hint: Some("Debian 12".into()),
            nic: None,
            note: Some("本地测试机".into()),
            auth_type: None,
            key_path: None,
            password_saved: false,
            passphrase_saved: false,
            folder_id: None,
        },
    ]
}

fn folders_file() -> Result<PathBuf> {
    let dir = dirs::config_dir()
        .context("无法定位用户配置目录")?
        .join("iron-ssh");
    fs::create_dir_all(&dir)?;
    Ok(dir.join("folders.json"))
}

/// 修复脏目录树：父目录不存在、指向自身或形成环时，重置为根目录
fn normalize_folders(list: &mut [Folder]) -> bool {
    use std::collections::{HashMap, HashSet};

    let total = list.len();
    let ids: HashSet<String> = list.iter().map(|f| f.id.clone()).collect();
    let parents: HashMap<String, Option<String>> = list
        .iter()
        .map(|f| (f.id.clone(), f.parent_id.clone()))
        .collect();
    let mut repaired = false;
    for f in list.iter_mut() {
        let Some(parent) = f.parent_id.clone() else {
            continue;
        };
        let mut ok = parent != f.id && ids.contains(&parent);
        if ok {
            // 沿父链上溯，超过目录总数仍未到根即存在环
            let mut cur = Some(parent);
            let mut steps = 0;
            while let Some(p) = cur {
                steps += 1;
                if steps > total {
                    ok = false;
                    break;
                }
                cur = parents.get(&p).cloned().flatten();
            }
        }
        if !ok {
            f.parent_id = None;
            repaired = true;
        }
    }
    repaired
}

pub fn load_folders() -> Result<Vec<Folder>> {
    let path = folders_file()?;
    if !path.exists() {
        return Ok(Vec::new());
    }
    let text = fs::read_to_string(&path)?;
    let mut list: Vec<Folder> = serde_json::from_str(&text)?;
    if normalize_folders(&mut list) {
        save_folders(&list)?;
    }
    Ok(list)
}

pub fn save_folders(folders: &[Folder]) -> Result<()> {
    let path = folders_file()?;
    let text = serde_json::to_string_pretty(folders)?;
    safe_write::write_atomic(path, text)?;
    Ok(())
}

/// SFTP 路径收藏：按主机 `ip:port@user` 隔离，仅本地保存，不参与 WebDAV 加密同步
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SftpBookmark {
    pub id: String,
    /// 规范化绝对路径（如 "/var/www/html"，根目录 "/"）
    pub path: String,
    /// 可选显示名；为空时前端回退为路径最后一段目录名
    #[serde(default)]
    pub label: Option<String>,
    pub created_at: u64,
}

pub type SftpBookmarks = std::collections::HashMap<String, Vec<SftpBookmark>>;

fn bookmarks_file() -> Result<PathBuf> {
    Ok(iron_config_dir()?.join("bookmarks.json"))
}

pub fn load_bookmarks() -> Result<SftpBookmarks> {
    let path = bookmarks_file()?;
    if !path.exists() {
        return Ok(SftpBookmarks::new());
    }
    let text = fs::read_to_string(&path)?;
    serde_json::from_str(&text).map_err(Into::into)
}

pub fn save_bookmarks(bookmarks: &SftpBookmarks) -> Result<()> {
    let path = bookmarks_file()?;
    let text = serde_json::to_string_pretty(bookmarks)?;
    safe_write::write_atomic(path, text)?;
    Ok(())
}

/// 一键重试所需的最小上下文；仅存本地 transfers.json，不进入云同步
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferRetryInfo {
    pub session_id: String,
    /// file / dir
    pub kind: String,
    /// 单文件上传=本地源文件；单文件下载=本地保存路径；目录上传=本地目录；目录下载=本地父目录
    pub local_path: String,
    /// 单文件上传=远端目标路径；单文件下载=远端源路径；目录上传=远端父目录；目录下载=远端目录
    pub remote_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conflict_mode: Option<String>,
}

/// 一条已结束的传输记录（永久保留，仅在用户点击「清空」时删除）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferRecord {
    pub id: String,
    /// upload / download
    pub direction: String,
    pub filename: String,
    /// success / failed / cancelled
    pub status: String,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry: Option<TransferRetryInfo>,
}

fn iron_config_dir() -> Result<PathBuf> {
    let dir = dirs::config_dir()
        .context("无法定位用户配置目录")?
        .join("iron-ssh");
    fs::create_dir_all(&dir)?;
    Ok(dir)
}

fn download_dir_file() -> Result<PathBuf> {
    Ok(iron_config_dir()?.join("download_dir.txt"))
}

fn transfers_file() -> Result<PathBuf> {
    Ok(iron_config_dir()?.join("transfers.json"))
}

/// 返回用户自定义的下载目录；未设置时返回 None（调用方回退系统下载目录）
pub fn load_download_dir() -> Result<Option<String>> {
    let path = download_dir_file()?;
    if !path.exists() {
        return Ok(None);
    }
    let text = fs::read_to_string(&path)?.trim().to_string();
    if text.is_empty() {
        Ok(None)
    } else {
        Ok(Some(text))
    }
}

pub fn save_download_dir(dir: &str) -> Result<()> {
    let path = download_dir_file()?;
    safe_write::write_atomic(path, dir)?;
    Ok(())
}

pub fn load_transfers() -> Result<Vec<TransferRecord>> {
    let path = transfers_file()?;
    if !path.exists() {
        return Ok(Vec::new());
    }
    let text = fs::read_to_string(&path)?;
    let list: Vec<TransferRecord> = serde_json::from_str(&text)?;
    Ok(list)
}

pub fn save_transfers(records: &[TransferRecord]) -> Result<()> {
    let path = transfers_file()?;
    let text = serde_json::to_string_pretty(records)?;
    safe_write::write_atomic(path, text)?;
    Ok(())
}

/// 生成 OpenSSH known_hosts 的主机键：22 端口直接写 host，其余端口用 [host]:port
pub fn host_key(host: &str, port: u16) -> String {
    if port == 22 {
        host.to_string()
    } else {
        format!("[{host}]:{port}")
    }
}

fn known_hosts_file() -> Result<PathBuf> {
    Ok(iron_config_dir()?.join("known_hosts"))
}

/// 应用功能设置（落盘 settings.json，与 sessions.json 同目录，天然跨平台）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    /// 保活心跳间隔（秒），0 表示关闭
    #[serde(default)]
    pub keepalive: u64,
    /// 连接超时（秒）
    #[serde(default = "default_connect_timeout")]
    pub connect_timeout: u64,
    /// 断线自动重连
    #[serde(default)]
    pub auto_reconnect: bool,
    /// 同名文件冲突策略：overwrite / skip / ask
    #[serde(default = "default_conflict")]
    pub conflict: String,
    /// SFTP 显示隐藏文件（. 开头）
    #[serde(default = "default_show_hidden")]
    pub show_hidden: bool,
    /// 终端回滚行数
    #[serde(default = "default_scrollback")]
    pub scrollback: u32,
    /// 终端左键选中即复制、右键点击粘贴（X11/PuTTY 风格）
    #[serde(default = "default_terminal_mouse_copy_paste")]
    pub terminal_mouse_copy_paste: bool,
}

fn default_connect_timeout() -> u64 {
    15
}
fn default_conflict() -> String {
    "overwrite".into()
}
fn default_show_hidden() -> bool {
    true
}
fn default_scrollback() -> u32 {
    5000
}
fn default_terminal_mouse_copy_paste() -> bool {
    true
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            keepalive: 0,
            connect_timeout: default_connect_timeout(),
            auto_reconnect: false,
            conflict: default_conflict(),
            show_hidden: default_show_hidden(),
            scrollback: default_scrollback(),
            terminal_mouse_copy_paste: default_terminal_mouse_copy_paste(),
        }
    }
}

fn settings_file() -> Result<PathBuf> {
    Ok(iron_config_dir()?.join("settings.json"))
}

pub fn load_settings() -> Result<Settings> {
    let path = settings_file()?;
    if !path.exists() {
        return Ok(Settings::default());
    }
    let text = fs::read_to_string(&path)?;
    serde_json::from_str(&text).map_err(Into::into)
}

pub fn save_settings(settings: &Settings) -> Result<()> {
    let path = settings_file()?;
    let text = serde_json::to_string_pretty(settings)?;
    safe_write::write_atomic(path, text)?;
    Ok(())
}

/// 读取全部 known_hosts 条目，返回 (host_key, 公钥行 "ssh-ed25519 AAAA...")
fn load_known_hosts() -> Result<Vec<(String, String)>> {
    let path = known_hosts_file()?;
    if !path.exists() {
        return Ok(Vec::new());
    }
    let text = fs::read_to_string(&path)?;
    let mut out = Vec::new();
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let mut parts = line.split_whitespace();
        let (Some(hk), Some(algo), Some(blob)) = (parts.next(), parts.next(), parts.next()) else {
            continue;
        };
        out.push((hk.to_string(), format!("{algo} {blob}")));
    }
    Ok(out)
}

/// 查询指定主机已保存的公钥行；未记录返回 None
pub fn lookup_host_key(key: &str) -> Result<Option<String>> {
    Ok(load_known_hosts()?
        .into_iter()
        .find(|(k, _)| k == key)
        .map(|(_, v)| v))
}

/// 写入或更新指定主机的公钥行，保留其他主机记录
pub fn trust_host_key(key: &str, pubkey_line: &str) -> Result<()> {
    let entries = load_known_hosts()?;
    let mut lines: Vec<String> = Vec::new();
    let mut replaced = false;
    for (k, v) in entries {
        if k == key {
            if !replaced {
                lines.push(format!("{key} {pubkey_line}"));
                replaced = true;
            }
        } else {
            lines.push(format!("{k} {v}"));
        }
    }
    if !replaced {
        lines.push(format!("{key} {pubkey_line}"));
    }
    safe_write::write_atomic(known_hosts_file()?, format!("{}\n", lines.join("\n")))?;
    Ok(())
}

/// 列出所有已信任主机（用于设置面板的安全分组）
pub fn list_known_hosts() -> Result<Vec<(String, String)>> {
    load_known_hosts()
}

/// 删除指定主机的信任记录；返回是否确实删除了条目
pub fn remove_known_host(key: &str) -> Result<bool> {
    let entries = load_known_hosts()?;
    let before = entries.len();
    let lines: Vec<String> = entries
        .into_iter()
        .filter(|(k, _)| k != key)
        .map(|(k, v)| format!("{k} {v}"))
        .collect();
    if lines.len() == before {
        return Ok(false);
    }
    let content = if lines.is_empty() {
        String::new()
    } else {
        format!("{}\n", lines.join("\n"))
    };
    safe_write::write_atomic(known_hosts_file()?, content)?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder(id: &str, name: &str, parent: Option<&str>) -> Folder {
        Folder {
            id: id.into(),
            name: name.into(),
            parent_id: parent.map(str::to_string),
        }
    }

    #[test]
    fn folder_deserializes_legacy_without_parent_id() {
        let list: Vec<Folder> = serde_json::from_str(r#"[{"id":"f1","name":"生产环境"}]"#).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].parent_id, None);
        // 旧平铺目录序列化时不新增 parentId 字段，保持向后兼容
        let text = serde_json::to_string(&list).unwrap();
        assert!(!text.contains("parentId"));
    }

    #[test]
    fn folder_roundtrip_with_parent_id() {
        let list = vec![
            folder("f1", "一期", None),
            folder("f2", "华东", Some("f1")),
            folder("f3", "主机A", Some("f2")),
        ];
        let text = serde_json::to_string(&list).unwrap();
        let back: Vec<Folder> = serde_json::from_str(&text).unwrap();
        assert_eq!(back, list);
    }

    #[test]
    fn transfer_record_roundtrip_retry_and_legacy_without_retry() {
        let legacy: Vec<TransferRecord> = serde_json::from_str(
            r#"[{"id":"t1","direction":"upload","filename":"a.bin","status":"failed","error":"断连"}]"#,
        )
        .unwrap();
        assert_eq!(legacy[0].retry, None);
        assert!(!serde_json::to_string(&legacy).unwrap().contains("retry"));

        let rec = TransferRecord {
            id: "t2".into(),
            direction: "download".into(),
            filename: "b.bin".into(),
            status: "failed".into(),
            error: Some("断连".into()),
            retry: Some(TransferRetryInfo {
                session_id: "s1".into(),
                kind: "file".into(),
                local_path: "/tmp/b.bin".into(),
                remote_path: "/var/b.bin".into(),
                conflict_mode: None,
            }),
        };
        let text = serde_json::to_string(&vec![rec.clone()]).unwrap();
        assert!(text.contains("\"sessionId\":\"s1\""));
        let back: Vec<TransferRecord> = serde_json::from_str(&text).unwrap();
        assert_eq!(back[0].retry.as_ref().unwrap().session_id, "s1");
        assert_eq!(back[0].retry.as_ref().unwrap().local_path, "/tmp/b.bin");
    }

    #[test]
    fn normalize_folders_repairs_missing_parent_and_cycles() {
        let mut list = vec![
            folder("f1", "A", Some("f1")), // 自环
            folder("f2", "B", Some("f3")), // 与 f3 成环
            folder("f3", "C", Some("f2")),
            folder("f4", "D", Some("missing")), // 指向不存在目录
            folder("f5", "E", None),
            folder("f6", "F", Some("f5")), // 合法
        ];
        assert!(normalize_folders(&mut list));
        assert_eq!(list[0].parent_id, None);
        assert_eq!(list[1].parent_id, None);
        assert_eq!(list[2].parent_id, None);
        assert_eq!(list[3].parent_id, None);
        assert_eq!(list[4].parent_id, None);
        assert_eq!(list[5].parent_id.as_deref(), Some("f5"));
        assert!(!normalize_folders(&mut list));
    }
}
