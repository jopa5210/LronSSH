//! 统一的原子文件写入：先写同目录临时文件并刷盘，再替换目标文件。
//! 避免进程中断或写入失败时把 JSON 配置截断成半截内容。

use anyhow::{Context, Result};
use std::fs::{self, File};
use std::io::Write;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

/// 将 `contents` 原子写入 `path`；目标已存在时整体替换。
/// 在 Unix 下新文件权限为 0600（配置与凭据均属用户私有数据）。
pub fn write_atomic(path: impl AsRef<Path>, contents: impl AsRef<[u8]>) -> Result<()> {
    let path = path.as_ref();
    let parent = path.parent().context("目标路径没有父目录")?;
    let name = path
        .file_name()
        .context("目标路径没有文件名")?
        .to_string_lossy();
    fs::create_dir_all(parent)?;
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp = parent.join(format!(".{name}.{}.{nanos}.tmp", std::process::id()));

    let result = write_temp_and_replace(&tmp, path, contents.as_ref());
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

fn write_temp_and_replace(tmp: &Path, target: &Path, contents: &[u8]) -> Result<()> {
    let mut file =
        File::create(tmp).with_context(|| format!("创建临时文件失败: {}", tmp.display()))?;
    file.write_all(contents)?;
    file.sync_all()?;
    drop(file);

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(tmp, fs::Permissions::from_mode(0o600))?;
        fs::rename(tmp, target)?;
    }
    #[cfg(windows)]
    replace_windows(tmp, target)?;
    #[cfg(not(any(unix, windows)))]
    fs::rename(tmp, target)?;
    Ok(())
}

/// Windows 下 std::fs::rename 不能覆盖已存在文件，调用 MoveFileExW 实现原子替换。
#[cfg(windows)]
fn replace_windows(from: &Path, to: &Path) -> Result<()> {
    use std::iter::once;
    use std::os::windows::ffi::OsStrExt;

    const MOVEFILE_REPLACE_EXISTING: u32 = 0x1;
    extern "system" {
        fn MoveFileExW(
            lp_existing_file_name: *const u16,
            lp_new_file_name: *const u16,
            dw_flags: u32,
        ) -> i32;
    }

    let from_w: Vec<u16> = from.as_os_str().encode_wide().chain(once(0)).collect();
    let to_w: Vec<u16> = to.as_os_str().encode_wide().chain(once(0)).collect();
    // SAFETY: 两个指针均指向以 0 结尾的有效 UTF-16 缓冲区，生命周期覆盖调用
    let ok = unsafe { MoveFileExW(from_w.as_ptr(), to_w.as_ptr(), MOVEFILE_REPLACE_EXISTING) };
    if ok == 0 {
        return Err(std::io::Error::last_os_error())
            .with_context(|| format!("替换目标文件失败: {}", to.display()));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static SEQ: AtomicU64 = AtomicU64::new(0);

    #[test]
    fn atomic_write_creates_overwrites_and_cleans_temp() {
        let dir = std::env::temp_dir()
            .join(format!("ironssh-safe-write-{}", std::process::id()))
            .join(SEQ.fetch_add(1, Ordering::Relaxed).to_string());
        fs::create_dir_all(&dir).unwrap();
        let target = dir.join("config.json");

        write_atomic(&target, b"{\"a\":1}").unwrap();
        assert_eq!(fs::read_to_string(&target).unwrap(), "{\"a\":1}");
        write_atomic(&target, b"{\"a\":2}").unwrap();
        assert_eq!(fs::read_to_string(&target).unwrap(), "{\"a\":2}");

        let leftovers: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "残留临时文件: {leftovers:?}");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn failed_replace_keeps_original_and_removes_temp() {
        let dir = std::env::temp_dir()
            .join(format!("ironssh-safe-write-{}", std::process::id()))
            .join(SEQ.fetch_add(1, Ordering::Relaxed).to_string());
        fs::create_dir_all(&dir).unwrap();
        // 目标是一个目录，rename 必然失败；原内容应保持完整
        let target = dir.join("as_dir");
        fs::create_dir(&target).unwrap();
        assert!(write_atomic(&target, b"broken").is_err());
        assert!(target.is_dir());
        let leftovers: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "残留临时文件: {leftovers:?}");
        fs::remove_dir_all(&dir).unwrap();
    }
}
