mod app_error;
mod clipboard;
mod credentials;
#[cfg(target_os = "macos")]
mod macos_zoom;
mod metrics;
mod safe_write;
mod ssh;
mod store;
mod vault;
mod webdav;

use anyhow::Context;
use app_error::AppError;
use std::sync::Arc;
use tauri::ipc::Channel;
use tauri::State;

pub struct AppState {
    pub ssh: Arc<ssh::SshManager>,
}

#[tauri::command]
async fn credential_set(
    session_id: String,
    kind: String,
    secret: String,
) -> Result<Option<String>, AppError> {
    credentials::set(&kind, &session_id, &secret)?;
    Ok(None)
}

#[tauri::command]
async fn credential_copy(
    from_session_id: String,
    to_session_id: String,
    kind: String,
) -> Result<(), AppError> {
    Ok(credentials::copy(&kind, &from_session_id, &to_session_id)?)
}

/// 读取指定会话的已保存凭据（供「复制 SSH 配置时附带密码」使用）
#[tauri::command]
async fn credential_get(session_id: String, kind: String) -> Result<Option<String>, AppError> {
    Ok(credentials::get(&kind, &session_id)?)
}

#[tauri::command]
async fn credential_delete(session_id: String, kind: String) -> Result<(), AppError> {
    Ok(credentials::delete(&kind, &session_id)?)
}

/// 导出指定会话的加密凭据，随会话配置 JSON 一起保存（密文，不含明文密码）
#[tauri::command]
async fn config_export_credentials(
    session_ids: Vec<String>,
) -> Result<Option<vault::VaultFile>, AppError> {
    Ok(vault::export_for_sessions(&session_ids)?)
}

/// 导入会话配置 JSON 中的加密凭据，按旧→新会话 id 还原到新导入的会话
#[tauri::command]
async fn config_import_credentials(
    vault_file: Option<vault::VaultFile>,
    pairs: Vec<(String, String)>,
) -> Result<usize, AppError> {
    Ok(vault::import_for_sessions(vault_file.as_ref(), &pairs)?)
}

#[tauri::command]
async fn test_connection(
    session: store::Session,
    password: Option<String>,
    passphrase: Option<String>,
) -> Result<String, AppError> {
    Ok(ssh::test_connection(&session, password, passphrase).await?)
}

#[tauri::command]
async fn list_sessions() -> Result<Vec<store::Session>, AppError> {
    Ok(store::load_sessions()?)
}

#[tauri::command]
async fn save_sessions(sessions: Vec<store::Session>) -> Result<(), AppError> {
    store::save_sessions(&sessions)?;
    webdav::mark_local_changed()?;
    Ok(())
}

#[tauri::command]
async fn list_folders() -> Result<Vec<store::Folder>, AppError> {
    Ok(store::load_folders()?)
}

#[tauri::command]
async fn save_folders(folders: Vec<store::Folder>) -> Result<(), AppError> {
    store::save_folders(&folders)?;
    webdav::mark_local_changed()?;
    Ok(())
}

/// 返回当前编译/运行平台，供前端自绘标题栏按平台套用样式与按钮规格
#[tauri::command]
fn app_platform() -> &'static str {
    std::env::consts::OS
}

/// 版本号兜底：与 Cargo.toml 保持一致，避免前端 getVersion() 权限/环境异常时标题栏缺版本号
#[tauri::command]
fn app_version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

/// macOS 自绘标题栏双击：复用 macos_zoom 的平滑放大 / 还原动画
#[tauri::command]
fn window_zoom(window: tauri::Window) {
    #[cfg(target_os = "macos")]
    {
        if let Ok(ns_window) = window.ns_window() {
            unsafe { macos_zoom::zoom_from_command(ns_window) };
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = window;
}

#[tauri::command]
fn read_text_file(path: String) -> Result<String, AppError> {
    Ok(std::fs::read_to_string(&path).context("读取文件失败")?)
}

#[tauri::command]
fn write_text_file(path: String, content: String) -> Result<(), AppError> {
    Ok(safe_write::write_atomic(&path, content).context("写入文件失败")?)
}

/// 探测远端主机密钥并与 known_hosts 比对：返回 known / new / changed
#[tauri::command]
async fn ssh_check_host_key(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<ssh::HostKeyCheck, AppError> {
    Ok(state.ssh.check_host_key(&session_id).await?)
}

/// 用户确认后写入 / 更新 known_hosts
#[tauri::command]
async fn ssh_trust_host_key(
    state: State<'_, AppState>,
    host_key: String,
    pubkey_line: String,
) -> Result<(), AppError> {
    Ok(state.ssh.trust_host_key(&host_key, &pubkey_line)?)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)] // Tauri 命令参数由前端 invoke 传入，保持调用签名稳定
async fn ssh_connect(
    state: State<'_, AppState>,
    session_id: String,
    conn_id: u64,
    on_data: Channel<String>,
    on_state: Channel<String>,
    cols: u32,
    rows: u32,
    password: Option<String>,
    remember_password: bool,
) -> Result<(), AppError> {
    state
        .ssh
        .connect(
            session_id,
            conn_id,
            on_data,
            on_state,
            cols,
            rows,
            password,
            remember_password,
        )
        .await?;
    Ok(())
}

#[tauri::command]
async fn ssh_write(
    state: State<'_, AppState>,
    session_id: String,
    conn_id: u64,
    data: String,
) -> Result<(), AppError> {
    Ok(state.ssh.write(&session_id, conn_id, data)?)
}

#[tauri::command]
async fn ssh_resize(
    state: State<'_, AppState>,
    session_id: String,
    conn_id: u64,
    cols: u32,
    rows: u32,
) -> Result<(), AppError> {
    Ok(state.ssh.resize(&session_id, conn_id, cols, rows)?)
}

#[tauri::command]
async fn ssh_disconnect(
    state: State<'_, AppState>,
    session_id: String,
    conn_id: u64,
) -> Result<(), AppError> {
    Ok(state.ssh.disconnect(&session_id, conn_id)?)
}

#[tauri::command]
async fn get_metrics(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<metrics::SystemMetrics, AppError> {
    Ok(state.ssh.get_metrics(&session_id).await?)
}

#[tauri::command]
async fn get_system_info(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<metrics::SystemInfo, AppError> {
    Ok(state.ssh.get_system_info(&session_id).await?)
}

#[tauri::command]
async fn get_system_info_dynamic(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<metrics::SystemInfoDynamic, AppError> {
    Ok(state.ssh.get_system_info_dynamic(&session_id).await?)
}

#[tauri::command]
async fn get_process_network(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<metrics::ProcessNetworkSnapshot, AppError> {
    Ok(state.ssh.get_process_network(&session_id).await?)
}

#[tauri::command]
async fn get_process_detail(
    state: State<'_, AppState>,
    session_id: String,
    pid: u32,
) -> Result<metrics::ProcessDetail, AppError> {
    Ok(state.ssh.get_process_detail(&session_id, pid).await?)
}

#[tauri::command]
async fn kill_process(
    state: State<'_, AppState>,
    session_id: String,
    pid: u32,
    force: bool,
) -> Result<(), AppError> {
    Ok(state.ssh.kill_process(&session_id, pid, force).await?)
}

#[tauri::command]
async fn sftp_list(
    state: State<'_, AppState>,
    session_id: String,
    path: String,
    refresh: Option<bool>,
) -> Result<Vec<ssh::SftpEntry>, AppError> {
    let _ = refresh;
    Ok(state.ssh.sftp_list(&session_id, &path).await?)
}

#[tauri::command]
async fn sftp_mkdir(
    state: State<'_, AppState>,
    session_id: String,
    parent: String,
    name: String,
) -> Result<(), AppError> {
    Ok(state.ssh.sftp_mkdir(&session_id, &parent, &name).await?)
}

#[tauri::command]
async fn sftp_create_file(
    state: State<'_, AppState>,
    session_id: String,
    parent: String,
    name: String,
) -> Result<(), AppError> {
    Ok(state
        .ssh
        .sftp_create_file(&session_id, &parent, &name)
        .await?)
}

#[tauri::command]
async fn sftp_rename(
    state: State<'_, AppState>,
    session_id: String,
    old_path: String,
    new_name: String,
) -> Result<(), AppError> {
    Ok(state
        .ssh
        .sftp_rename(&session_id, &old_path, &new_name)
        .await?)
}

#[tauri::command]
async fn sftp_move(
    state: State<'_, AppState>,
    session_id: String,
    old_path: String,
    target_dir: String,
) -> Result<(), AppError> {
    Ok(state
        .ssh
        .sftp_move(&session_id, &old_path, &target_dir)
        .await?)
}

#[tauri::command]
async fn sftp_delete(
    state: State<'_, AppState>,
    session_id: String,
    path: String,
    is_dir: bool,
) -> Result<(), AppError> {
    Ok(state.ssh.sftp_delete(&session_id, &path, is_dir).await?)
}

#[tauri::command]
async fn sftp_upload(
    state: State<'_, AppState>,
    session_id: String,
    local_path: String,
    remote_path: String,
    transfer_id: String,
    resume: Option<bool>,
    on_progress: Channel<ssh::TransferProgress>,
) -> Result<u64, AppError> {
    Ok(state
        .ssh
        .sftp_upload_with_progress(
            &session_id,
            &local_path,
            &remote_path,
            &transfer_id,
            resume.unwrap_or(false),
            on_progress,
        )
        .await?)
}

#[tauri::command]
async fn sftp_download(
    state: State<'_, AppState>,
    session_id: String,
    remote_path: String,
    local_path: String,
    transfer_id: String,
    resume: Option<bool>,
    on_progress: Channel<ssh::TransferProgress>,
) -> Result<u64, AppError> {
    Ok(state
        .ssh
        .sftp_download_with_progress(
            &session_id,
            &remote_path,
            &local_path,
            &transfer_id,
            resume.unwrap_or(false),
            on_progress,
        )
        .await?)
}

#[tauri::command]
async fn sftp_upload_dir(
    state: State<'_, AppState>,
    session_id: String,
    local_dir: String,
    remote_dir: String,
    conflict_mode: String,
    transfer_id: String,
    on_progress: Channel<ssh::TransferProgress>,
) -> Result<ssh::DirTransferResult, AppError> {
    Ok(state
        .ssh
        .sftp_upload_dir(
            &session_id,
            &local_dir,
            &remote_dir,
            ssh::DirConflictMode::parse(&conflict_mode)?,
            &transfer_id,
            on_progress,
        )
        .await?)
}

#[tauri::command]
async fn sftp_download_dir(
    state: State<'_, AppState>,
    session_id: String,
    remote_dir: String,
    local_parent: String,
    conflict_mode: String,
    transfer_id: String,
    on_progress: Channel<ssh::TransferProgress>,
) -> Result<ssh::DirTransferResult, AppError> {
    Ok(state
        .ssh
        .sftp_download_dir(
            &session_id,
            &remote_dir,
            &local_parent,
            ssh::DirConflictMode::parse(&conflict_mode)?,
            &transfer_id,
            on_progress,
        )
        .await?)
}

#[tauri::command]
fn local_path_kind(path: String) -> Result<String, AppError> {
    Ok(ssh::local_path_kind(&path)?)
}

#[tauri::command]
async fn sftp_file_stat(
    state: State<'_, AppState>,
    session_id: String,
    remote_path: String,
) -> Result<ssh::RemoteFileStat, AppError> {
    Ok(state.ssh.sftp_file_stat(&session_id, &remote_path).await?)
}

#[tauri::command]
async fn sftp_read_text(
    state: State<'_, AppState>,
    session_id: String,
    remote_path: String,
) -> Result<String, AppError> {
    Ok(state.ssh.sftp_read_text(&session_id, &remote_path).await?)
}

#[tauri::command]
async fn sftp_write_text(
    state: State<'_, AppState>,
    session_id: String,
    remote_path: String,
    content: String,
) -> Result<(), AppError> {
    Ok(state
        .ssh
        .sftp_write_text(&session_id, &remote_path, &content)
        .await?)
}

#[tauri::command]
async fn sftp_cancel(state: State<'_, AppState>, transfer_id: String) -> Result<(), AppError> {
    state.ssh.cancel_transfer(&transfer_id);
    Ok(())
}

#[tauri::command]
async fn sftp_set_paused(
    state: State<'_, AppState>,
    transfer_id: String,
    paused: bool,
) -> Result<(), AppError> {
    state.ssh.set_paused(&transfer_id, paused);
    Ok(())
}

/// 返回当前下载保存目录：优先用户自定义，否则系统下载目录
#[tauri::command]
fn get_download_dir() -> Result<String, AppError> {
    match store::load_download_dir()? {
        Some(dir) => Ok(dir),
        None => Ok(dirs::download_dir()
            .context("无法定位系统下载目录")?
            .to_string_lossy()
            .into_owned()),
    }
}

#[tauri::command]
fn set_download_dir(path: String) -> Result<(), AppError> {
    Ok(store::save_download_dir(&path)?)
}

/// 将文件名拼接到当前下载目录，返回跨平台正确的本地绝对路径
#[tauri::command]
fn join_download_path(file_name: String) -> Result<String, AppError> {
    let dir = get_download_dir()?;
    Ok(std::path::Path::new(&dir)
        .join(&file_name)
        .to_string_lossy()
        .into_owned())
}

/// 用系统文件管理器打开指定目录（跨平台，无需额外插件权限）
#[tauri::command]
fn open_download_dir(path: String) -> Result<(), AppError> {
    #[cfg(target_os = "windows")]
    let result = std::process::Command::new("explorer").arg(&path).spawn();
    #[cfg(target_os = "macos")]
    let result = std::process::Command::new("open").arg(&path).spawn();
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    let result = std::process::Command::new("xdg-open").arg(&path).spawn();
    result.context("无法打开目录")?;
    Ok(())
}

#[tauri::command]
fn load_transfer_records() -> Result<Vec<store::TransferRecord>, AppError> {
    Ok(store::load_transfers()?)
}

#[tauri::command]
fn save_transfer_records(records: Vec<store::TransferRecord>) -> Result<(), AppError> {
    Ok(store::save_transfers(&records)?)
}

// ---------- 设置与安全：功能设置 / 已信任主机管理 ----------

#[tauri::command]
fn load_settings() -> Result<store::Settings, AppError> {
    Ok(store::load_settings()?)
}

#[tauri::command]
fn save_settings(settings: store::Settings) -> Result<(), AppError> {
    Ok(store::save_settings(&settings)?)
}

#[tauri::command]
fn list_known_hosts() -> Result<Vec<(String, String)>, AppError> {
    Ok(store::list_known_hosts()?)
}

#[tauri::command]
fn remove_known_host(host_key: String) -> Result<bool, AppError> {
    Ok(store::remove_known_host(&host_key)?)
}

#[tauri::command]
async fn sftp_exists(
    state: State<'_, AppState>,
    session_id: String,
    remote_path: String,
) -> Result<bool, AppError> {
    Ok(state.ssh.sftp_exists(&session_id, &remote_path).await?)
}

#[tauri::command]
fn sftp_bookmarks_load() -> Result<store::SftpBookmarks, AppError> {
    Ok(store::load_bookmarks()?)
}

#[tauri::command]
fn sftp_bookmarks_save(bookmarks: store::SftpBookmarks) -> Result<(), AppError> {
    Ok(store::save_bookmarks(&bookmarks)?)
}

#[tauri::command]
async fn sftp_check_bookmarks(
    state: State<'_, AppState>,
    session_id: String,
    paths: Vec<String>,
) -> Result<Vec<ssh::BookmarkCheck>, AppError> {
    Ok(state.ssh.check_bookmark_paths(&session_id, paths).await?)
}

#[tauri::command]
fn local_exists(path: String) -> Result<bool, AppError> {
    Ok(ssh::SshManager::local_exists(&path))
}

// ---------- WebDAV 云端同步：仅会话与分组 ----------

#[tauri::command]
fn webdav_load_config() -> Result<webdav::WebdavConfig, AppError> {
    Ok(webdav::load_config()?)
}

#[tauri::command]
fn webdav_save_config(cfg: webdav::WebdavConfig) -> Result<(), AppError> {
    Ok(webdav::save_config(&cfg)?)
}

#[tauri::command]
async fn webdav_test_connection(cfg: webdav::WebdavConfig) -> Result<String, AppError> {
    Ok(webdav::test_connection(&cfg).await?)
}

#[tauri::command]
async fn webdav_sync(cfg: webdav::WebdavConfig) -> Result<webdav::SyncResult, AppError> {
    Ok(webdav::sync_once(&cfg).await?)
}

#[tauri::command]
fn webdav_get_pending_conflicts() -> Result<Vec<webdav::SyncConflict>, AppError> {
    Ok(webdav::get_pending_conflicts()?)
}

#[tauri::command]
async fn webdav_resolve_conflicts(
    cfg: webdav::WebdavConfig,
    decisions: std::collections::BTreeMap<String, webdav::ConflictChoice>,
) -> Result<webdav::SyncResult, AppError> {
    Ok(webdav::resolve_conflicts(&cfg, decisions).await?)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Windows 上部分机器的 WebView2 默认 GPU 加速 + 渲染沙箱会导致渲染进程卡死、窗口白屏，
    // 在 WebView2 环境创建前追加 --disable-gpu --no-sandbox 规避；保留用户已有的额外参数。
    #[cfg(target_os = "windows")]
    {
        let extra = std::env::var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS").unwrap_or_default();
        let mut merged = extra;
        for flag in ["--disable-gpu", "--no-sandbox"] {
            if !merged.contains(flag) {
                merged = format!("{} {}", merged, flag).trim().to_string();
            }
        }
        std::env::set_var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", merged);
    }
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .setup(|app| {
            use tauri::{Emitter, Manager, WindowEvent};
            let ssh = Arc::new(ssh::SshManager::new());
            app.manage(AppState { ssh });
            // 点击窗口关闭按钮（或 Alt+F4）时先阻止关闭，交由前端弹出二次确认；
            // 用户确认后前端调用窗口 destroy() 直接退出，不再触发该事件
            if let Some(win) = app.get_webview_window("main") {
                // macOS Overlay 下由自绘标题栏居中显示版本号，清空原生 title 避免红绿灯旁出现重复文字；
                // Win/Linux 原生 title 不可见，保留版本号以便系统任务栏/窗口管理器识别
                #[cfg(target_os = "macos")]
                let _ = win.set_title("");
                #[cfg(not(target_os = "macos"))]
                let _ = win.set_title(&format!("IronSSH v{}", env!("CARGO_PKG_VERSION")));
                let emitter = win.clone();
                win.on_window_event(move |event| {
                    if let WindowEvent::CloseRequested { api, .. } = event {
                        api.prevent_close();
                        let _ = emitter.emit("ironssh://close-requested", ());
                    }
                });
            }
            // macOS：接管标题栏双击的放大/还原动画，让 WKWebView 逐帧跟随窗口尺寸变化
            #[cfg(target_os = "macos")]
            {
                if let Some(win) = app.get_webview_window("main") {
                    if let Ok(ns_window) = win.ns_window() {
                        unsafe { macos_zoom::install(ns_window) };
                    }
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            list_sessions,
            save_sessions,
            list_folders,
            save_folders,
            ssh_check_host_key,
            ssh_trust_host_key,
            ssh_connect,
            ssh_write,
            ssh_resize,
            ssh_disconnect,
            get_metrics,
            get_system_info,
            get_system_info_dynamic,
            get_process_network,
            get_process_detail,
            kill_process,
            sftp_list,
            sftp_mkdir,
            sftp_create_file,
            sftp_rename,
            sftp_move,
            sftp_delete,
            sftp_upload,
            sftp_download,
            sftp_upload_dir,
            sftp_download_dir,
            local_path_kind,
            sftp_file_stat,
            sftp_read_text,
            sftp_write_text,
            sftp_cancel,
            sftp_set_paused,
            get_download_dir,
            set_download_dir,
            join_download_path,
            open_download_dir,
            load_transfer_records,
            save_transfer_records,
            credential_set,
            credential_delete,
            credential_get,
            credential_copy,
            config_export_credentials,
            config_import_credentials,
            test_connection,
            read_text_file,
            write_text_file,
            load_settings,
            save_settings,
            list_known_hosts,
            remove_known_host,
            sftp_exists,
            sftp_bookmarks_load,
            sftp_bookmarks_save,
            sftp_check_bookmarks,
            local_exists,
            webdav_load_config,
            webdav_save_config,
            webdav_test_connection,
            webdav_sync,
            webdav_get_pending_conflicts,
            webdav_resolve_conflicts,
            app_platform,
            app_version,
            window_zoom,
            clipboard::clipboard_write_text,
            clipboard::clipboard_read_text,
        ])
        .run(tauri::generate_context!())
        .expect("error while running IronSSH");
}
