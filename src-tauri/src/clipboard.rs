//! 系统剪贴板读写。
//!
//! macOS WKWebView 对 Async Clipboard API（尤其 `navigator.clipboard.readText`）有权限限制，
//! Windows WebView2 调用 `navigator.clipboard.readText` 会触发系统「剪贴板访问」授权弹窗；
//! 两端均直接走系统原生 API，不依赖 WebView 权限，也不增加第三方 crate。
//! 其他平台返回 Err，由前端回退到浏览器 API。

#[cfg(target_os = "macos")]
#[tauri::command]
pub fn clipboard_write_text(text: String) -> Result<(), String> {
    use std::io::Write;
    use std::process::{Command, Stdio};
    let mut child = Command::new("pbcopy")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("无法启动 pbcopy: {e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(text.as_bytes())
            .map_err(|e| format!("写入 pbcopy 失败: {e}"))?;
    }
    let out = child
        .wait_with_output()
        .map_err(|e| format!("等待 pbcopy 结束失败: {e}"))?;
    if out.status.success() {
        Ok(())
    } else {
        Err(format!(
            "pbcopy 失败: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ))
    }
}

#[cfg(target_os = "macos")]
#[tauri::command]
pub fn clipboard_read_text() -> Result<String, String> {
    use std::process::Command;
    let out = Command::new("pbpaste")
        .output()
        .map_err(|e| format!("无法启动 pbpaste: {e}"))?;
    if !out.status.success() {
        return Err(format!(
            "pbpaste 失败: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    String::from_utf8(out.stdout).map_err(|e| format!("剪贴板内容不是有效 UTF-8: {e}"))
}

#[cfg(target_os = "windows")]
mod win_clipboard {
    use std::ffi::c_void;
    use std::ptr::null_mut;

    const CF_UNICODETEXT: u32 = 13;
    const GMEM_MOVEABLE: u32 = 0x0002;

    extern "system" {
        fn OpenClipboard(hwnd_new_owner: *mut c_void) -> i32;
        fn CloseClipboard() -> i32;
        fn EmptyClipboard() -> i32;
        fn GetClipboardData(u_format: u32) -> *mut c_void;
        fn SetClipboardData(u_format: u32, h_mem: *mut c_void) -> *mut c_void;
        fn GlobalAlloc(u_flags: u32, dw_bytes: usize) -> *mut c_void;
        fn GlobalFree(h_mem: *mut c_void) -> *mut c_void;
        fn GlobalLock(h_mem: *mut c_void) -> *mut c_void;
        fn GlobalUnlock(h_mem: *mut c_void) -> i32;
        fn GlobalSize(h_mem: *mut c_void) -> usize;
    }

    /// RAII 守卫：保证任何路径（含提前返回）都会调用 CloseClipboard。
    struct ClipboardGuard;

    impl ClipboardGuard {
        fn open() -> Option<Self> {
            // 剪贴板可能被其他程序短暂占用，短重试避免偶发失败
            for _ in 0..20 {
                // SAFETY: 传 NULL 关联当前任务，无前置条件
                if unsafe { OpenClipboard(null_mut()) } != 0 {
                    return Some(Self);
                }
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
            None
        }
    }

    impl Drop for ClipboardGuard {
        fn drop(&mut self) {
            // SAFETY: 仅在本守卫成功 OpenClipboard 后调用一次
            unsafe {
                CloseClipboard();
            }
        }
    }

    pub fn read_text() -> Result<String, String> {
        let _guard = ClipboardGuard::open()
            .ok_or_else(|| "打开系统剪贴板失败（被其他程序占用）".to_string())?;
        // SAFETY: 已持有剪贴板锁，句柄在 CloseClipboard 之前有效
        let h_mem = unsafe { GetClipboardData(CF_UNICODETEXT) };
        if h_mem.is_null() {
            // 剪贴板为空或只有图片等非文本内容：返回 Ok("")，
            // 避免前端回退到 navigator.clipboard.readText() 触发系统授权弹窗
            return Ok(String::new());
        }
        // SAFETY: h_mem 为系统提供的 CF_UNICODETEXT 内存句柄
        unsafe {
            let ptr = GlobalLock(h_mem) as *const u16;
            if ptr.is_null() {
                return Err("锁定剪贴板内存失败".into());
            }
            // GlobalSize 可能大于实际数据长度，以 NUL 终止符为准
            let max_units = GlobalSize(h_mem) / 2;
            let mut len = 0;
            while len < max_units && *ptr.add(len) != 0 {
                len += 1;
            }
            let text = String::from_utf16_lossy(std::slice::from_raw_parts(ptr, len));
            GlobalUnlock(h_mem);
            Ok(text)
        }
    }

    pub fn write_text(text: &str) -> Result<(), String> {
        let _guard = ClipboardGuard::open()
            .ok_or_else(|| "打开系统剪贴板失败（被其他程序占用）".to_string())?;
        let units: Vec<u16> = text.encode_utf16().chain(std::iter::once(0)).collect();
        let bytes = units.len() * 2;
        // SAFETY: GMEM_MOVEABLE 分配的内存块可移交剪贴板所有权
        let h_mem = unsafe { GlobalAlloc(GMEM_MOVEABLE, bytes) };
        if h_mem.is_null() {
            return Err("分配剪贴板内存失败".into());
        }
        // SAFETY: 刚分配的句柄，容量足够容纳 units
        unsafe {
            let dst = GlobalLock(h_mem) as *mut u16;
            if dst.is_null() {
                GlobalFree(h_mem);
                return Err("锁定剪贴板内存失败".into());
            }
            std::ptr::copy_nonoverlapping(units.as_ptr(), dst, units.len());
            GlobalUnlock(h_mem);
            // 必须先清空剪贴板，SetClipboardData 才会接管 h_mem
            if EmptyClipboard() == 0 || SetClipboardData(CF_UNICODETEXT, h_mem).is_null() {
                GlobalFree(h_mem);
                return Err("写入系统剪贴板失败".into());
            }
        }
        // SetClipboardData 成功后 h_mem 归系统所有，不可再释放
        Ok(())
    }
}

#[cfg(target_os = "windows")]
#[tauri::command]
pub fn clipboard_write_text(text: String) -> Result<(), String> {
    win_clipboard::write_text(&text)
}

#[cfg(target_os = "windows")]
#[tauri::command]
pub fn clipboard_read_text() -> Result<String, String> {
    win_clipboard::read_text()
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
#[tauri::command]
pub fn clipboard_write_text(_text: String) -> Result<(), String> {
    Err("当前平台使用浏览器剪贴板 API".into())
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
#[tauri::command]
pub fn clipboard_read_text() -> Result<String, String> {
    Err("当前平台使用浏览器剪贴板 API".into())
}
