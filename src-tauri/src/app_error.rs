//! IPC 错误边界：所有命令统一返回 `AppError`，前端按稳定错误码分流而非解析中文文案。

use serde::Serialize;
use std::fmt;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ErrorCode {
    /// 缺少密码或密码认证失败：前端应弹出登录密码窗口
    AuthPasswordRequired,
    /// SSH 会话尚未建立：SFTP / 监控类请求应短暂重试
    SessionNotConnected,
    /// 旧连接代次的输入/尺寸通知：前端静默忽略
    StaleConnection,
    /// 传输被用户取消：前端将传输记录标记为 cancelled
    TransferCancelled,
    /// 其它错误
    Internal,
}

#[derive(Debug, Serialize)]
pub struct AppError {
    pub code: ErrorCode,
    pub message: String,
}

impl fmt::Display for AppError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for AppError {}

/// 认证需要用户提供密码（未保存或认证失败）
#[derive(Debug, Clone)]
pub struct AuthPasswordError(pub String);

impl fmt::Display for AuthPasswordError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for AuthPasswordError {}

/// 请求到达时 SSH 会话尚未建立（握手中或已断开）
#[derive(Debug, Clone)]
pub struct SessionNotConnectedError(pub String);

impl fmt::Display for SessionNotConnectedError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "会话未连接: {}", self.0)
    }
}

impl std::error::Error for SessionNotConnectedError {}

/// 过期 conn_id 的输入/尺寸通知
#[derive(Debug, Clone)]
pub struct StaleConnectionError;

impl fmt::Display for StaleConnectionError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("连接已过期")
    }
}

impl std::error::Error for StaleConnectionError {}

/// 用户主动取消的文件传输
#[derive(Debug, Clone)]
pub struct TransferCancelledError;

impl fmt::Display for TransferCancelledError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("传输已取消")
    }
}

impl std::error::Error for TransferCancelledError {}

impl From<anyhow::Error> for AppError {
    fn from(err: anyhow::Error) -> Self {
        let code = if err.downcast_ref::<AuthPasswordError>().is_some() {
            ErrorCode::AuthPasswordRequired
        } else if err.downcast_ref::<SessionNotConnectedError>().is_some() {
            ErrorCode::SessionNotConnected
        } else if err.downcast_ref::<StaleConnectionError>().is_some() {
            ErrorCode::StaleConnection
        } else if err.downcast_ref::<TransferCancelledError>().is_some() {
            ErrorCode::TransferCancelled
        } else {
            ErrorCode::Internal
        };
        AppError {
            code,
            message: format!("{err:#}"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn error_code_is_stable_in_ipc_json() {
        let err: AppError = anyhow::Error::new(AuthPasswordError("未设置登录密码".into())).into();
        assert_eq!(err.code, ErrorCode::AuthPasswordRequired);
        let value = serde_json::to_value(&err).unwrap();
        assert_eq!(value["code"], "AUTH_PASSWORD_REQUIRED");
        assert_eq!(value["message"], "未设置登录密码");

        let err: AppError = anyhow::Error::new(SessionNotConnectedError("s-1".into())).into();
        assert_eq!(err.code, ErrorCode::SessionNotConnected);
        assert_eq!(
            serde_json::to_value(&err).unwrap()["code"],
            "SESSION_NOT_CONNECTED"
        );

        let err: AppError = anyhow::Error::new(StaleConnectionError).into();
        assert_eq!(err.code, ErrorCode::StaleConnection);
        assert_eq!(
            serde_json::to_value(&err).unwrap()["code"],
            "STALE_CONNECTION"
        );

        let err: AppError = anyhow::Error::new(TransferCancelledError).into();
        assert_eq!(err.code, ErrorCode::TransferCancelled);
        assert_eq!(
            serde_json::to_value(&err).unwrap()["code"],
            "TRANSFER_CANCELLED"
        );

        let err: AppError = anyhow::anyhow!("其它错误").into();
        assert_eq!(err.code, ErrorCode::Internal);
    }
}
