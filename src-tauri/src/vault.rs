//! 本地加密凭据文件（FinalShell 风格）：内置固定密钥 + AES-256-GCM。
//! 不访问系统钥匙串、无主密码、启动即用；本地与 WebDAV 云端都只存密文，
//! 另一台机器同步后可直接解开。
//!
//! 安全边界：加密密钥内置于程序，能防「直接打开配置文件看到明文密码」与日志/备份泄露，
//! 但拿到文件后逆向出密钥即可离线解密，安全性与 FinalShell 同级。

use aes_gcm::{
    aead::{Aead, KeyInit, Payload},
    Aes256Gcm, Nonce,
};
use anyhow::{anyhow, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use rand::{rngs::OsRng, RngCore};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};
use zeroize::Zeroize;

pub(crate) const VERSION: u32 = 2;
/// 固定内置密钥（32 字节）；编译期校验长度。换机云同步依赖两端密钥一致。
const KEY: &[u8; 32] = b"ironssh-vault-key-2026-fixed-32b";
const NONCE_LEN: usize = 12;

/// WebDAV 自身应用密码在密文中的键
pub const WEBDAV_PASSWORD_KEY: &str = "webdav:password";

/// 落盘格式：除版本号与时间戳外只有随机 nonce 与密文
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VaultFile {
    pub version: u32,
    /// 最后修改时间（毫秒），用于云同步较新者胜
    pub updated_at: i64,
    pub nonce: String,
    pub ciphertext: String,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct VaultData {
    #[serde(default)]
    entries: BTreeMap<String, String>,
}

impl Drop for VaultData {
    fn drop(&mut self) {
        for value in self.entries.values_mut() {
            value.zeroize();
        }
    }
}

/// 串行化文件读写，避免并发修改互相覆盖
static LOCK: Mutex<()> = Mutex::new(());

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn bump_ms(prev: i64) -> i64 {
    now_ms().max(prev.saturating_add(1))
}

fn vault_path() -> Result<PathBuf> {
    if let Ok(path) = std::env::var("IRONSSH_VAULT_PATH") {
        let path = PathBuf::from(path);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        return Ok(path);
    }
    let dir = dirs::config_dir()
        .context("无法定位用户配置目录")?
        .join("iron-ssh");
    fs::create_dir_all(&dir)?;
    Ok(dir.join("vault.json"))
}

fn read_file() -> Result<Option<VaultFile>> {
    let path = vault_path()?;
    if !path.exists() {
        return Ok(None);
    }
    let text = fs::read_to_string(&path)?;
    let value: serde_json::Value = serde_json::from_str(&text).context("凭据文件格式无效")?;
    // 旧版主密码密库无法用内置密钥解开，先备份保留，再重建新格式
    if value.get("version").and_then(|v| v.as_u64()) != Some(VERSION as u64)
        || value.get("salt").is_some()
    {
        let backup = path.with_file_name("vault.master-backup.json");
        if !backup.exists() {
            let _ = fs::copy(&path, &backup);
        }
        let fresh = VaultFile {
            version: VERSION,
            updated_at: now_ms(),
            nonce: String::new(),
            ciphertext: String::new(),
        };
        write_file(&fresh)?;
        return Ok(Some(fresh));
    }
    let file: VaultFile = serde_json::from_value(value).context("凭据文件格式无效")?;
    Ok(Some(file))
}

/// 原子写入 + 仅当前用户可读写（0600）
fn write_file(file: &VaultFile) -> Result<()> {
    let path = vault_path()?;
    let bytes = serde_json::to_vec_pretty(file)?;
    crate::safe_write::write_atomic(path, bytes)
}

/// 通用 AES-256-GCM 加密：返回 base64(nonce) 与 base64(ciphertext)。
/// aad 用于区分密文用途，防止不同数据块被混用；vault 自身保持空 AAD 以兼容既有文件。
pub(crate) fn encrypt_bytes(plaintext: &[u8], aad: &[u8]) -> Result<(String, String)> {
    let cipher = Aes256Gcm::new_from_slice(KEY).map_err(|e| anyhow!("初始化加密失败：{e}"))?;
    let mut nonce = [0u8; NONCE_LEN];
    OsRng.fill_bytes(&mut nonce);
    let ciphertext = cipher
        .encrypt(
            Nonce::from_slice(&nonce),
            Payload {
                msg: plaintext,
                aad,
            },
        )
        .map_err(|e| anyhow!("加密失败：{e}"))?;
    Ok((STANDARD.encode(nonce), STANDARD.encode(ciphertext)))
}

/// 通用 AES-256-GCM 解密，校验 nonce 长度与 GCM 认证标签
pub(crate) fn decrypt_bytes(nonce: &str, ciphertext: &str, aad: &[u8]) -> Result<Vec<u8>> {
    let nonce = STANDARD.decode(nonce).context("nonce 编码无效")?;
    if nonce.len() != NONCE_LEN {
        return Err(anyhow!("nonce 长度无效"));
    }
    let ciphertext = STANDARD.decode(ciphertext).context("密文编码无效")?;
    let cipher = Aes256Gcm::new_from_slice(KEY).map_err(|e| anyhow!("初始化解密失败：{e}"))?;
    cipher
        .decrypt(
            Nonce::from_slice(&nonce),
            Payload {
                msg: ciphertext.as_slice(),
                aad,
            },
        )
        .map_err(|_| anyhow!("密文已损坏或来自不兼容版本"))
}

fn encrypt_data(data: &VaultData) -> Result<(String, String)> {
    encrypt_bytes(&serde_json::to_vec(data)?, &[])
}

fn decrypt_file(file: &VaultFile) -> Result<VaultData> {
    let plaintext = decrypt_bytes(&file.nonce, &file.ciphertext, &[])
        .map_err(|e| anyhow!("凭据文件已损坏或来自不兼容版本：{e}"))?;
    let data: VaultData = serde_json::from_slice(&plaintext).context("凭据内容格式无效")?;
    Ok(data)
}

fn load_data() -> Result<(VaultFile, VaultData)> {
    match read_file()? {
        Some(file) => {
            let data = if file.ciphertext.is_empty() {
                VaultData::default()
            } else {
                decrypt_file(&file)?
            };
            Ok((file, data))
        }
        None => Ok((
            VaultFile {
                version: VERSION,
                updated_at: 0,
                nonce: String::new(),
                ciphertext: String::new(),
            },
            VaultData::default(),
        )),
    }
}

fn persist(file: &VaultFile, data: &VaultData) -> Result<()> {
    let (nonce, ciphertext) = encrypt_data(data)?;
    write_file(&VaultFile {
        version: VERSION,
        updated_at: bump_ms(file.updated_at),
        nonce,
        ciphertext,
    })
}

/// 导出本地密文文件，用于随会话配置一起上传
pub fn export_file() -> Option<VaultFile> {
    read_file().ok().flatten()
}

/// 导出指定会话的密码与私钥口令（重新加密为独立 VaultFile，不含 WebDAV 密码及其他会话凭据）
pub fn export_for_sessions(session_ids: &[String]) -> Result<Option<VaultFile>> {
    let _guard = LOCK.lock().map_err(|_| anyhow!("凭据文件锁异常"))?;
    let (file, data) = load_data()?;
    let wanted: std::collections::HashSet<&str> = session_ids.iter().map(|s| s.as_str()).collect();
    let mut out = VaultData::default();
    for (key, secret) in &data.entries {
        let Some((kind, sid)) = key.split_once(':') else {
            continue;
        };
        if (kind == "password" || kind == "passphrase") && wanted.contains(sid) {
            out.entries.insert(key.clone(), secret.clone());
        }
    }
    if out.entries.is_empty() {
        return Ok(None);
    }
    let (nonce, ciphertext) = encrypt_data(&out)?;
    Ok(Some(VaultFile {
        version: VERSION,
        updated_at: file.updated_at.max(now_ms()),
        nonce,
        ciphertext,
    }))
}

/// 导入配置 JSON 中的会话凭据：按 (旧会话 id, 新会话 id) 映射到新导入的会话，不覆盖本地已有条目
pub fn import_for_sessions(
    remote: Option<&VaultFile>,
    pairs: &[(String, String)],
) -> Result<usize> {
    let Some(remote) = remote else { return Ok(0) };
    if remote.version != VERSION {
        return Err(anyhow!("凭据版本不受支持：{}", remote.version));
    }
    let exported = decrypt_file(remote)?;
    if pairs.is_empty() {
        return Ok(0);
    }
    let id_map: std::collections::HashMap<&str, &str> = pairs
        .iter()
        .map(|(old, new)| (old.as_str(), new.as_str()))
        .collect();
    let _guard = LOCK.lock().map_err(|_| anyhow!("凭据文件锁异常"))?;
    let (file, mut data) = load_data()?;
    let mut count = 0;
    for (key, secret) in &exported.entries {
        let Some((kind, old_sid)) = key.split_once(':') else {
            continue;
        };
        if kind != "password" && kind != "passphrase" {
            continue;
        }
        if let Some(new_sid) = id_map.get(old_sid) {
            let target = format!("{kind}:{new_sid}");
            if let std::collections::btree_map::Entry::Vacant(e) = data.entries.entry(target) {
                e.insert(secret.clone());
                count += 1;
            }
        }
    }
    if count > 0 {
        persist(&file, &data)?;
    }
    Ok(count)
}

pub fn get(key: &str) -> Result<Option<String>> {
    let _guard = LOCK.lock().map_err(|_| anyhow!("凭据文件锁异常"))?;
    let (_, data) = load_data()?;
    Ok(data.entries.get(key).cloned())
}

pub fn set(key: &str, secret: &str) -> Result<()> {
    let _guard = LOCK.lock().map_err(|_| anyhow!("凭据文件锁异常"))?;
    let (file, mut data) = load_data()?;
    data.entries.insert(key.to_string(), secret.to_string());
    if let Err(e) = persist(&file, &data) {
        data.entries.remove(key);
        return Err(e);
    }
    Ok(())
}

pub fn delete(key: &str) -> Result<()> {
    let _guard = LOCK.lock().map_err(|_| anyhow!("凭据文件锁异常"))?;
    let (file, mut data) = load_data()?;
    let removed = data.entries.remove(key);
    if let Err(e) = persist(&file, &data) {
        if let Some(v) = removed {
            data.entries.insert(key.to_string(), v);
        }
        return Err(e);
    }
    Ok(())
}

/// 云同步拉取时导入远端密文：先验证能否解开，只接受比本地更新的版本
/// （三方合并已改用 merge_entries；保留供测试与旧调用方兼容）
#[cfg_attr(not(test), allow(dead_code))]
pub fn import_file(remote: Option<&VaultFile>) -> Result<bool> {
    let Some(remote) = remote else {
        return Ok(false);
    };
    if remote.version != VERSION {
        return Err(anyhow!("云端凭据版本不受支持：{}", remote.version));
    }
    if remote.ciphertext.is_empty() {
        return Ok(false);
    }
    // 先用内置密钥校验密文有效性，损坏或版本不匹配时不覆盖本地
    let _ = decrypt_file(remote)?;
    let _guard = LOCK.lock().map_err(|_| anyhow!("凭据文件锁异常"))?;
    let local_ts = read_file()?.as_ref().map(|f| f.updated_at).unwrap_or(0);
    if remote.updated_at <= local_ts {
        return Ok(false);
    }
    write_file(remote)?;
    Ok(true)
}

/// 解密 VaultFile 为条目表；空密文视为空表
pub(crate) fn entries_of(file: Option<&VaultFile>) -> Result<BTreeMap<String, String>> {
    let Some(file) = file else {
        return Ok(BTreeMap::new());
    };
    if file.version != VERSION {
        return Err(anyhow!("凭据版本不受支持：{}", file.version));
    }
    if file.ciphertext.is_empty() {
        return Ok(BTreeMap::new());
    }
    let mut data = decrypt_file(file)?;
    Ok(std::mem::take(&mut data.entries))
}

/// 读取本地密库的明文条目表（供三方合并判断本地是否有变化）
pub fn local_entries() -> Result<BTreeMap<String, String>> {
    let _guard = LOCK.lock().map_err(|_| anyhow!("凭据文件锁异常"))?;
    entries_of(read_file()?.as_ref())
}

/// 三方合并基线/本地/云端密库的条目表（按 key）。
/// 同一 key 双边都改且不同时取较新整包的值（key 唯一，无法保留两份）；
/// 其余情况保留所有非冲突条目，确保两台设备各自新增的密码不互相丢失。
pub fn merge_entries(
    base: Option<&VaultFile>,
    local: Option<&VaultFile>,
    remote: Option<&VaultFile>,
) -> Result<BTreeMap<String, String>> {
    let b = entries_of(base)?;
    let l = entries_of(local)?;
    let r = entries_of(remote)?;
    let local_newer =
        local.map(|f| f.updated_at).unwrap_or(0) >= remote.map(|f| f.updated_at).unwrap_or(0);
    let mut out = BTreeMap::new();
    let keys: std::collections::BTreeSet<&String> =
        b.keys().chain(l.keys()).chain(r.keys()).collect();
    for key in keys {
        let bv = b.get(key);
        let lv = l.get(key);
        let rv = r.get(key);
        let chosen = if lv == rv {
            lv.cloned()
        } else if lv == bv {
            rv.cloned()
        } else if rv == bv || local_newer {
            lv.cloned()
        } else {
            rv.cloned()
        };
        if let Some(v) = chosen {
            out.insert(key.clone(), v);
        }
    }
    Ok(out)
}

/// 将合并后的条目表加密写回本地，返回新的 VaultFile
pub fn write_merged(entries: &BTreeMap<String, String>, ts: i64) -> Result<VaultFile> {
    let _guard = LOCK.lock().map_err(|_| anyhow!("凭据文件锁异常"))?;
    let data = VaultData {
        entries: entries.clone(),
    };
    let (nonce, ciphertext) = encrypt_data(&data)?;
    let file = VaultFile {
        version: VERSION,
        updated_at: ts,
        nonce,
        ciphertext,
    };
    write_file(&file)?;
    Ok(file)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_credential_lifecycle() {
        let tmp = std::env::temp_dir().join(format!("ironssh-creds-test-{}", std::process::id()));
        let file = tmp.join("vault.json");
        let prev = std::env::var_os("IRONSSH_VAULT_PATH");
        std::env::set_var("IRONSSH_VAULT_PATH", &file);
        let _ = fs::remove_dir_all(&tmp);

        assert_eq!(get("password:s-1").unwrap(), None);
        set("password:s-1", "ssh-secret-1").unwrap();
        set(WEBDAV_PASSWORD_KEY, "webdav-app-pw").unwrap();
        assert_eq!(
            get("password:s-1").unwrap().as_deref(),
            Some("ssh-secret-1")
        );
        assert_eq!(
            get(WEBDAV_PASSWORD_KEY).unwrap().as_deref(),
            Some("webdav-app-pw")
        );

        // 落盘与导出内容均为密文，不含明文密码
        let raw = fs::read_to_string(&file).unwrap();
        assert!(!raw.contains("ssh-secret-1"));
        assert!(!raw.contains("webdav-app-pw"));
        let exported = export_file().unwrap();
        assert_eq!(exported.version, VERSION);

        // 损坏密文拒绝导入，不覆盖本地
        let mut bad = exported.clone();
        bad.ciphertext = STANDARD.encode(b"tampered-ciphertext-bytes");
        assert!(import_file(Some(&bad)).is_err());
        assert_eq!(
            get("password:s-1").unwrap().as_deref(),
            Some("ssh-secret-1")
        );

        // 较新版本可导入并解密，较旧版本不覆盖
        let mut newer = exported.clone();
        newer.updated_at = exported.updated_at + 100;
        assert!(import_file(Some(&newer)).unwrap());
        assert_eq!(
            get("password:s-1").unwrap().as_deref(),
            Some("ssh-secret-1")
        );
        assert!(!import_file(Some(&exported)).unwrap());

        // 配置导出只携带指定会话的凭据密文，导入时按旧→新会话 id 还原
        let exported_sessions = export_for_sessions(&["s-1".into()]).unwrap().unwrap();
        let exported_json = serde_json::to_string(&exported_sessions).unwrap();
        assert!(!exported_json.contains("ssh-secret-1"));
        assert!(!exported_json.contains("webdav-app-pw"));
        assert_eq!(
            import_for_sessions(Some(&exported_sessions), &[("s-1".into(), "s-99".into())])
                .unwrap(),
            1
        );
        assert_eq!(
            get("password:s-99").unwrap().as_deref(),
            Some("ssh-secret-1")
        );

        delete("password:s-1").unwrap();
        assert_eq!(get("password:s-1").unwrap(), None);
        assert_eq!(
            get(WEBDAV_PASSWORD_KEY).unwrap().as_deref(),
            Some("webdav-app-pw")
        );

        let _ = fs::remove_dir_all(&tmp);
        match prev {
            Some(v) => std::env::set_var("IRONSSH_VAULT_PATH", v),
            None => std::env::remove_var("IRONSSH_VAULT_PATH"),
        }
    }

    #[test]
    fn three_way_merge_keeps_both_sides_credentials() {
        let enc = |ts: i64, pairs: &[(&str, &str)]| {
            let mut d = VaultData::default();
            for (k, v) in pairs {
                d.entries.insert(k.to_string(), v.to_string());
            }
            let (nonce, ciphertext) = encrypt_data(&d).unwrap();
            VaultFile {
                version: VERSION,
                updated_at: ts,
                nonce,
                ciphertext,
            }
        };

        let base = enc(100, &[("password:s-1", "p1"), ("webdav:password", "wd")]);
        // 本地新增 s-2 密码，云端新增 s-3 密码
        let local = enc(
            200,
            &[
                ("password:s-1", "p1"),
                ("webdav:password", "wd"),
                ("password:s-2", "p2"),
            ],
        );
        let remote = enc(
            201,
            &[
                ("password:s-1", "p1"),
                ("webdav:password", "wd"),
                ("password:s-3", "p3"),
            ],
        );
        let merged = merge_entries(Some(&base), Some(&local), Some(&remote)).unwrap();
        assert_eq!(merged.get("password:s-2"), Some(&"p2".to_string()));
        assert_eq!(merged.get("password:s-3"), Some(&"p3".to_string()));
        assert_eq!(merged.get("webdav:password"), Some(&"wd".to_string()));
        assert_eq!(merged.len(), 4);
    }
}
