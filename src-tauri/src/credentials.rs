//! 凭据存储：密码与私钥口令只存于内置密钥加密的本地凭据文件（vault.rs），
//! 绝不写入 sessions.json，也不访问系统钥匙串。

use anyhow::Result;

use crate::vault;

fn account(kind: &str, session_id: &str) -> String {
    format!("{kind}:{session_id}")
}

pub const KIND_PASSWORD: &str = "password";
pub const KIND_PASSPHRASE: &str = "passphrase";

pub fn set(kind: &str, session_id: &str, secret: &str) -> Result<()> {
    vault::set(&account(kind, session_id), secret)
}

pub fn get(kind: &str, session_id: &str) -> Result<Option<String>> {
    vault::get(&account(kind, session_id))
}

/// 复制凭据（用于「复制 / 粘贴」SSH 配置时让副本继承密码与私钥口令）
pub fn copy(kind: &str, from_id: &str, to_id: &str) -> Result<()> {
    if from_id == to_id {
        return Ok(());
    }
    if let Some(secret) = get(kind, from_id)? {
        set(kind, to_id, &secret)?;
    }
    Ok(())
}

pub fn delete(kind: &str, session_id: &str) -> Result<()> {
    vault::delete(&account(kind, session_id))
}
