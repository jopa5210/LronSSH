//! 目录递归传输端到端验收：在临时目录上启动本地 russh-sftp 服务，
//! 覆盖嵌套/空目录/隐藏文件/软链、冲突策略、取消、部分失败与进度汇总。
use super::*;
use russh::keys::PrivateKey;
use russh::server::{Auth, ChannelOpenHandle, Msg, Server as _, VerifiedPublicKey};
use russh::{Channel, ChannelId};
use russh_sftp::protocol::{
    Attrs, Data, File, FileAttributes, Handle, Name, OpenFlags, SftpHandle, SftpString, Status,
    StatusCode, Version,
};
use std::fs::{self, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use tokio::net::TcpListener;

fn status(id: u32, code: StatusCode) -> Status {
    Status {
        id,
        status_code: code,
        error_message: code.to_string(),
        language_tag: "en-US".into(),
    }
}
fn ok(id: u32) -> Status {
    status(id, StatusCode::Ok)
}
fn as_string(s: &SftpString) -> String {
    String::from_utf8_lossy(s.as_bytes()).into_owned()
}
fn handle_key(h: &SftpHandle) -> String {
    String::from_utf8_lossy(h.as_bytes()).into_owned()
}

/// 基于临时目录的 SFTP 服务端处理器：所有读写落在 root 下，支持符号链接元数据
struct FsHandler {
    root: PathBuf,
    files: HashMap<String, fs::File>,
    dirs: HashMap<String, Vec<(String, FileAttributes)>>,
    next: u64,
}

impl FsHandler {
    fn new(root: PathBuf) -> Self {
        Self {
            root,
            files: HashMap::new(),
            dirs: HashMap::new(),
            next: 0,
        }
    }
    fn resolve(&self, path: &str) -> PathBuf {
        self.root.join(path.trim_start_matches('/'))
    }
    fn next_handle(&mut self, id: u32, prefix: &str) -> Handle {
        self.next += 1;
        let key = format!("{prefix}{}", self.next);
        Handle {
            id,
            handle: SftpHandle::from(key),
        }
    }
}

impl russh_sftp::server::Handler for FsHandler {
    type Error = StatusCode;
    fn unimplemented(&self) -> Self::Error {
        StatusCode::OpUnsupported
    }
    async fn init(
        &mut self,
        _version: u32,
        _extensions: HashMap<String, String>,
    ) -> Result<Version, Self::Error> {
        Ok(Version::new())
    }
    async fn open(
        &mut self,
        id: u32,
        filename: SftpString,
        pflags: OpenFlags,
        _attrs: FileAttributes,
    ) -> Result<Handle, Self::Error> {
        let path = self.resolve(&as_string(&filename));
        let opts: OpenOptions = pflags.into();
        let file = opts.open(&path).map_err(|_| StatusCode::NoSuchFile)?;
        let handle = self.next_handle(id, "f");
        self.files.insert(handle_key(&handle.handle), file);
        Ok(handle)
    }
    async fn close(&mut self, id: u32, handle: SftpHandle) -> Result<Status, Self::Error> {
        let key = handle_key(&handle);
        self.files.remove(&key);
        self.dirs.remove(&key);
        Ok(ok(id))
    }
    async fn read(
        &mut self,
        id: u32,
        handle: SftpHandle,
        offset: u64,
        len: u32,
    ) -> Result<Data, Self::Error> {
        let file = self
            .files
            .get_mut(&handle_key(&handle))
            .ok_or(StatusCode::NoSuchFile)?;
        file.seek(SeekFrom::Start(offset))
            .map_err(|_| StatusCode::Failure)?;
        let mut buf = vec![0u8; len as usize];
        let n = file.read(&mut buf).map_err(|_| StatusCode::Failure)?;
        buf.truncate(n);
        Ok(Data { id, data: buf })
    }
    async fn write(
        &mut self,
        id: u32,
        handle: SftpHandle,
        offset: u64,
        data: Vec<u8>,
    ) -> Result<Status, Self::Error> {
        let file = self
            .files
            .get_mut(&handle_key(&handle))
            .ok_or(StatusCode::NoSuchFile)?;
        file.seek(SeekFrom::Start(offset))
            .map_err(|_| StatusCode::Failure)?;
        file.write_all(&data).map_err(|_| StatusCode::Failure)?;
        Ok(ok(id))
    }
    async fn lstat(&mut self, id: u32, path: SftpString) -> Result<Attrs, Self::Error> {
        let meta = fs::symlink_metadata(self.resolve(&as_string(&path)))
            .map_err(|_| StatusCode::NoSuchFile)?;
        Ok(Attrs {
            id,
            attrs: FileAttributes::from(&meta),
        })
    }
    async fn stat(&mut self, id: u32, path: SftpString) -> Result<Attrs, Self::Error> {
        let meta =
            fs::metadata(self.resolve(&as_string(&path))).map_err(|_| StatusCode::NoSuchFile)?;
        Ok(Attrs {
            id,
            attrs: FileAttributes::from(&meta),
        })
    }
    async fn fstat(&mut self, id: u32, handle: SftpHandle) -> Result<Attrs, Self::Error> {
        let file = self
            .files
            .get(&handle_key(&handle))
            .ok_or(StatusCode::NoSuchFile)?;
        let meta = file.metadata().map_err(|_| StatusCode::Failure)?;
        Ok(Attrs {
            id,
            attrs: FileAttributes::from(&meta),
        })
    }
    async fn opendir(&mut self, id: u32, path: SftpString) -> Result<Handle, Self::Error> {
        let dir = self.resolve(&as_string(&path));
        let entries = fs::read_dir(&dir).map_err(|_| StatusCode::NoSuchFile)?;
        let mut list = Vec::new();
        for entry in entries {
            let entry = entry.map_err(|_| StatusCode::Failure)?;
            let meta = fs::symlink_metadata(entry.path()).map_err(|_| StatusCode::Failure)?;
            list.push((
                entry.file_name().to_string_lossy().into_owned(),
                FileAttributes::from(&meta),
            ));
        }
        let handle = self.next_handle(id, "d");
        self.dirs.insert(handle_key(&handle.handle), list);
        Ok(handle)
    }
    async fn readdir(&mut self, id: u32, handle: SftpHandle) -> Result<Name, Self::Error> {
        let list = self.dirs.remove(&handle_key(&handle)).unwrap_or_default();
        if list.is_empty() {
            return Err(StatusCode::Eof);
        }
        Ok(Name {
            id,
            files: list
                .into_iter()
                .map(|(name, attrs)| File::new(name, attrs))
                .collect(),
        })
    }
    async fn remove(&mut self, id: u32, filename: SftpString) -> Result<Status, Self::Error> {
        fs::remove_file(self.resolve(&as_string(&filename))).map_err(|_| StatusCode::NoSuchFile)?;
        Ok(ok(id))
    }
    async fn mkdir(
        &mut self,
        id: u32,
        path: SftpString,
        _attrs: FileAttributes,
    ) -> Result<Status, Self::Error> {
        fs::create_dir(self.resolve(&as_string(&path))).map_err(|_| StatusCode::Failure)?;
        Ok(ok(id))
    }
    async fn rmdir(&mut self, id: u32, path: SftpString) -> Result<Status, Self::Error> {
        fs::remove_dir(self.resolve(&as_string(&path))).map_err(|_| StatusCode::NoSuchFile)?;
        Ok(ok(id))
    }
    async fn realpath(&mut self, id: u32, path: SftpString) -> Result<Name, Self::Error> {
        Ok(Name {
            id,
            files: vec![File::dummy(as_string(&path))],
        })
    }
    async fn rename(
        &mut self,
        id: u32,
        oldpath: SftpString,
        newpath: SftpString,
    ) -> Result<Status, Self::Error> {
        fs::rename(
            self.resolve(&as_string(&oldpath)),
            self.resolve(&as_string(&newpath)),
        )
        .map_err(|_| StatusCode::NoSuchFile)?;
        Ok(ok(id))
    }
}

#[derive(Clone)]
struct TestSshServer {
    root: PathBuf,
}

impl russh::server::Server for TestSshServer {
    type Handler = TestSshSession;
    fn new_client(&mut self, _: Option<SocketAddr>) -> Self::Handler {
        TestSshSession {
            root: self.root.clone(),
            channels: HashMap::new(),
        }
    }
}

struct TestSshSession {
    root: PathBuf,
    channels: HashMap<ChannelId, Channel<Msg>>,
}

impl russh::server::Handler for TestSshSession {
    type Error = anyhow::Error;
    async fn auth_password(&mut self, _user: &str, _password: &str) -> Result<Auth, Self::Error> {
        Ok(Auth::Accept)
    }
    async fn auth_publickey(
        &mut self,
        _user: &str,
        _key: VerifiedPublicKey<'_>,
    ) -> Result<Auth, Self::Error> {
        Ok(Auth::Accept)
    }
    async fn channel_open_session(
        &mut self,
        channel: Channel<Msg>,
        reply: ChannelOpenHandle,
        _session: &mut russh::server::Session,
    ) -> Result<(), Self::Error> {
        self.channels.insert(channel.id(), channel);
        reply.accept().await;
        Ok(())
    }
    async fn subsystem_request(
        &mut self,
        channel_id: ChannelId,
        name: &str,
        session: &mut russh::server::Session,
    ) -> Result<(), Self::Error> {
        if name == "sftp" {
            let channel = self
                .channels
                .remove(&channel_id)
                .ok_or_else(|| anyhow!("missing channel"))?;
            session.channel_success(channel_id)?;
            russh_sftp::server::run(channel.into_stream(), FsHandler::new(self.root.clone())).await;
        } else {
            session.channel_failure(channel_id)?;
        }
        Ok(())
    }
}

struct TestEnv {
    root: PathBuf,
    /// 本地侧根目录（上传源 / 下载目标）
    local: PathBuf,
    /// 远端 SFTP 服务端根目录，必须与 local 隔离避免自覆盖
    remote: PathBuf,
    mgr: SshManager,
    sid: String,
    server: tokio::task::JoinHandle<()>,
}

impl Drop for TestEnv {
    fn drop(&mut self) {
        self.server.abort();
        let _ = fs::remove_dir_all(&self.root);
    }
}

async fn start_env() -> TestEnv {
    let root = std::env::temp_dir().join(format!(
        "ironssh_dir_itest_{}_{}",
        std::process::id(),
        rand::random::<u64>()
    ));
    fs::create_dir_all(&root).unwrap();
    let local = root.join("local");
    let remote = root.join("remote");
    fs::create_dir_all(&local).unwrap();
    fs::create_dir_all(&remote).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    // 仅用于本地回环测试的临时主机密钥，不用于任何真实认证
    const TEST_HOST_KEY: &str = "-----BEGIN OPENSSH PRIVATE KEY-----\n\
b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW\n\
QyNTUxOQAAACBkZqKpOekxkHbM9kEUXH9lL7yQ9qwE9RvlbRn0un7VmAAAAKBGKvu4Rir7\n\
uAAAAAtzc2gtZWQyNTUxOQAAACBkZqKpOekxkHbM9kEUXH9lL7yQ9qwE9RvlbRn0un7VmA\n\
AAAEAi9FWq38wwjz4KVJwtmMgwO6VAiJsaJHjGRuvYH3EsqmRmoqk56TGQdsz2QRRcf2Uv\n\
vJD2rAT1G+VtGfS6ftWYAAAAFmpvcGFATWFjQm9vay1BaXIubG9jYWwBAgMEBQYH\n\
-----END OPENSSH PRIVATE KEY-----";
    let mut server_cfg = russh::server::Config::default();
    server_cfg.keys = vec![PrivateKey::from_openssh(TEST_HOST_KEY).unwrap()];
    let server_cfg = Arc::new(server_cfg);
    let server_root = remote.clone();
    let server = tokio::spawn(async move {
        let mut server = TestSshServer { root: server_root };
        let _ = server.run_on_socket(server_cfg, &listener).await;
    });

    let mut client_cfg = Config::default();
    client_cfg.inactivity_timeout = None;
    let mut handle = client::connect(
        Arc::new(client_cfg),
        ("127.0.0.1", port),
        ClientHandler::permissive(),
    )
    .await
    .expect("连接本地测试 SFTP 服务失败");
    let session = store::Session {
        id: "dir-itest".into(),
        ip: "127.0.0.1".into(),
        name: "dir-itest".into(),
        user: "test".into(),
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
    assert!(authenticate_with(&mut handle, &session, Some("pass"), None)
        .await
        .unwrap());
    let (tx, _rx) = mpsc::unbounded_channel();
    let mgr = SshManager::new();
    mgr.active.lock().unwrap().insert(
        "dir-itest".into(),
        Active {
            handle: Arc::new(handle),
            tx,
            conn_id: 0,
        },
    );
    TestEnv {
        root,
        local,
        remote,
        mgr,
        sid: "dir-itest".into(),
        server,
    }
}

fn collect_progress(rx: &mut mpsc::UnboundedReceiver<TransferProgress>) -> Vec<TransferProgress> {
    let mut out = Vec::new();
    while let Ok(p) = rx.try_recv() {
        out.push(p);
    }
    out
}

fn make_source(root: &Path) -> PathBuf {
    let src = root.join("src_payload");
    fs::create_dir_all(src.join("a/b/c")).unwrap();
    fs::create_dir_all(src.join("empty_dir")).unwrap();
    fs::write(src.join("root.txt"), b"root-content").unwrap();
    fs::write(src.join(".hidden"), b"hidden-content").unwrap();
    fs::write(src.join("a/b/c/deep.txt"), vec![b'X'; 200_000]).unwrap();
    // 指向祖先的符号链接：递归传输必须跳过，不能死循环
    #[cfg(unix)]
    std::os::unix::fs::symlink("../..", src.join("a/loop_link")).unwrap();
    src
}

#[tokio::test]
async fn case1_nested_empty_hidden_symlink_roundtrip() {
    let env = start_env().await;
    let src = make_source(&env.local);
    let (ptx, mut prx) = mpsc::unbounded_channel::<TransferProgress>();
    let sink: ProgressSink = Arc::new(move |p| {
        let _ = ptx.send(p);
    });

    let up = env
        .mgr
        .upload_dir_inner(
            &env.sid,
            src.to_str().unwrap(),
            "/",
            DirConflictMode::Overwrite,
            &sink,
            None,
        )
        .await
        .expect("目录上传失败");
    assert_eq!(up.files_done, 3, "应上传 3 个文件（软链跳过）");
    assert_eq!(up.files_failed, 0);
    assert_eq!(up.total_bytes, 12 + 14 + 200_000);

    let remote_root = env.remote.join("src_payload");
    assert_eq!(
        fs::read(remote_root.join("root.txt")).unwrap(),
        b"root-content"
    );
    assert_eq!(
        fs::read(remote_root.join(".hidden")).unwrap(),
        b"hidden-content"
    );
    assert!(remote_root.join("empty_dir").is_dir(), "空目录必须保留");
    assert_eq!(
        fs::read(remote_root.join("a/b/c/deep.txt")).unwrap().len(),
        200_000
    );
    assert!(
        !remote_root.join("a/loop_link").exists(),
        "符号链接应被跳过"
    );

    // 下载回另一个本地目录，逐字节核对
    let down_dir = env.local.join("downloads");
    fs::create_dir_all(&down_dir).unwrap();
    let (dtx, mut drx) = mpsc::unbounded_channel::<TransferProgress>();
    let dsink: ProgressSink = Arc::new(move |p| {
        let _ = dtx.send(p);
    });
    let down = env
        .mgr
        .download_dir_inner(
            &env.sid,
            "/src_payload",
            down_dir.to_str().unwrap(),
            DirConflictMode::Overwrite,
            &dsink,
            None,
        )
        .await
        .expect("目录下载失败");
    assert_eq!(down.files_done, 3);
    assert_eq!(down.total_bytes, up.total_bytes);
    let got = down_dir.join("src_payload");
    assert_eq!(fs::read(got.join("root.txt")).unwrap(), b"root-content");
    assert_eq!(fs::read(got.join(".hidden")).unwrap(), b"hidden-content");
    assert!(got.join("empty_dir").is_dir());
    assert_eq!(fs::read(got.join("a/b/c/deep.txt")).unwrap().len(), 200_000);
    assert!(!got.join("a/loop_link").exists());

    // 进度校验：总量准确、单调、最终等于总字节
    for events in [collect_progress(&mut prx), collect_progress(&mut drx)] {
        assert!(!events.is_empty());
        assert!(events.iter().all(|p| p.total == up.total_bytes));
        assert!(events
            .windows(2)
            .all(|w| w[0].transferred <= w[1].transferred));
        assert_eq!(events.last().unwrap().transferred, up.total_bytes);
        assert_eq!(events.last().unwrap().files_done, Some(3));
        assert_eq!(events.last().unwrap().files_total, Some(3));
        assert!(events.iter().all(|p| p.current_file.is_some()));
    }
}

#[tokio::test]
async fn case2_upload_conflict_skip_and_overwrite_merge_only() {
    let env = start_env().await;
    let src = make_source(&env.local);
    let (ptx, _prx) = mpsc::unbounded_channel::<TransferProgress>();
    let sink: ProgressSink = Arc::new(move |p| {
        let _ = ptx.send(p);
    });
    env.mgr
        .upload_dir_inner(
            &env.sid,
            src.to_str().unwrap(),
            "/",
            DirConflictMode::Overwrite,
            &sink,
            None,
        )
        .await
        .unwrap();
    // 在远端放一个源端没有的文件，合并策略不应删除它
    let remote_root = env.remote.join("src_payload");
    fs::write(remote_root.join("keep_me.txt"), b"keep").unwrap();
    fs::write(src.join("root.txt"), b"new-root-content").unwrap();

    let r = env
        .mgr
        .upload_dir_inner(
            &env.sid,
            src.to_str().unwrap(),
            "/",
            DirConflictMode::Skip,
            &sink,
            None,
        )
        .await
        .unwrap();
    assert_eq!(r.skipped, 3, "已存在的文件全部跳过");
    assert_eq!(r.files_done, 3);
    assert_eq!(r.total_bytes, 0);
    assert_eq!(
        fs::read(remote_root.join("root.txt")).unwrap(),
        b"root-content"
    );

    let r = env
        .mgr
        .upload_dir_inner(
            &env.sid,
            src.to_str().unwrap(),
            "/",
            DirConflictMode::Overwrite,
            &sink,
            None,
        )
        .await
        .unwrap();
    assert_eq!(r.skipped, 0);
    assert_eq!(
        fs::read(remote_root.join("root.txt")).unwrap(),
        b"new-root-content"
    );
    assert_eq!(fs::read(remote_root.join("keep_me.txt")).unwrap(), b"keep");
}

#[tokio::test]
async fn case3_download_conflict_skip_and_overwrite() {
    let env = start_env().await;
    let src = make_source(&env.local);
    let (ptx, _prx) = mpsc::unbounded_channel::<TransferProgress>();
    let sink: ProgressSink = Arc::new(move |p| {
        let _ = ptx.send(p);
    });
    let up = env
        .mgr
        .upload_dir_inner(
            &env.sid,
            src.to_str().unwrap(),
            "/",
            DirConflictMode::Overwrite,
            &sink,
            None,
        )
        .await
        .unwrap();
    assert_eq!(up.files_failed, 0, "上传失败明细: {:?}", up.failures);
    assert!(env.remote.join("src_payload").is_dir(), "远端目录应已创建");

    let down_dir = env.local.join("downloads");
    let local = down_dir.join("src_payload");
    fs::create_dir_all(&local).unwrap();
    fs::write(local.join("root.txt"), b"local-edit").unwrap();
    fs::write(local.join("local_only.txt"), b"mine").unwrap();

    let r = env
        .mgr
        .download_dir_inner(
            &env.sid,
            "/src_payload",
            down_dir.to_str().unwrap(),
            DirConflictMode::Skip,
            &sink,
            None,
        )
        .await
        .unwrap();
    assert_eq!(r.skipped, 1, "仅 root.txt 已存在，其余文件应补下载");
    assert_eq!(fs::read(local.join("root.txt")).unwrap(), b"local-edit");
    assert_eq!(fs::read(local.join(".hidden")).unwrap(), b"hidden-content");

    let r = env
        .mgr
        .download_dir_inner(
            &env.sid,
            "/src_payload",
            down_dir.to_str().unwrap(),
            DirConflictMode::Overwrite,
            &sink,
            None,
        )
        .await
        .unwrap();
    assert_eq!(r.skipped, 0);
    assert_eq!(fs::read(local.join("root.txt")).unwrap(), b"root-content");
    assert_eq!(fs::read(local.join("local_only.txt")).unwrap(), b"mine");
}

#[tokio::test]
async fn case4_cancel_keeps_done_and_removes_partial() {
    let env = start_env().await;
    let src = env.local.join("many");
    fs::create_dir_all(&src).unwrap();
    for i in 0..8 {
        fs::write(src.join(format!("f{i}.bin")), vec![b'A' + i; 300_000]).unwrap();
    }
    let (ptx, mut prx) = mpsc::unbounded_channel::<TransferProgress>();
    let sink: ProgressSink = Arc::new(move |p| {
        let _ = ptx.send(p);
    });
    let cancel = env.mgr.register_control("cancel-test");
    let upload_fut = env.mgr.upload_dir_inner(
        &env.sid,
        src.to_str().unwrap(),
        "/",
        DirConflictMode::Overwrite,
        &sink,
        Some(cancel),
    );
    // 第一个文件完成后立即取消，确保「已完成保留 + 当前半截清理」都被验证
    let cancel_fut = async {
        while let Some(p) = prx.recv().await {
            if p.files_done.unwrap_or(0) >= 1 {
                env.mgr.cancel_transfer("cancel-test");
                break;
            }
        }
    };
    let (res, ()) = tokio::join!(upload_fut, cancel_fut);
    let err = res.unwrap_err();
    assert!(err.downcast_ref::<TransferCancelledError>().is_some());

    let remote = env.remote.join("many");
    let files: Vec<_> = fs::read_dir(&remote)
        .unwrap()
        .map(|e| e.unwrap().file_name())
        .collect();
    assert!(!files.is_empty(), "已完成的文件应保留");
    // 半截文件应被清理：所有留存文件大小必须等于原文件
    for name in files {
        let s = name.to_string_lossy().into_owned();
        assert_eq!(
            fs::metadata(remote.join(&s)).unwrap().len(),
            300_000,
            "{s} 不应是半截文件"
        );
    }
}

#[tokio::test]
async fn case5_partial_failure_continues_and_reports() {
    let env = start_env().await;
    // 先上传正常目录，再把远端同名文件替换为目录，重复上传时该子文件失败但不中断其余文件
    let (ptx, _prx) = mpsc::unbounded_channel::<TransferProgress>();
    let sink: ProgressSink = Arc::new(move |p| {
        let _ = ptx.send(p);
    });
    let base = env.local.join("base_ok");
    fs::create_dir_all(&base).unwrap();
    fs::write(base.join("a.txt"), b"AAA").unwrap();
    fs::write(base.join("b.txt"), b"BBB").unwrap();
    env.mgr
        .upload_dir_inner(
            &env.sid,
            base.to_str().unwrap(),
            "/",
            DirConflictMode::Overwrite,
            &sink,
            None,
        )
        .await
        .unwrap();
    fs::remove_file(env.remote.join("base_ok/b.txt")).unwrap();
    fs::create_dir_all(env.remote.join("base_ok/b.txt")).unwrap();

    let r = env
        .mgr
        .upload_dir_inner(
            &env.sid,
            base.to_str().unwrap(),
            "/",
            DirConflictMode::Overwrite,
            &sink,
            None,
        )
        .await
        .unwrap();
    assert_eq!(r.files_failed, 1, "b.txt 应失败");
    assert_eq!(r.files_done, 2, "其余文件应继续完成");
    assert!(r.failures.iter().any(|f| f.starts_with("b.txt:")));
    assert_eq!(fs::read(env.remote.join("base_ok/a.txt")).unwrap(), b"AAA");
}

#[tokio::test]
async fn case6_scan_local_dir_depth_limit() {
    let root = std::env::temp_dir().join(format!("ironssh_depth_{}", rand::random::<u64>()));
    let mut cur = root.clone();
    for _ in 0..34 {
        cur = cur.join("d");
    }
    fs::create_dir_all(&cur).unwrap();
    let err = scan_local_dir(&root).unwrap_err();
    fs::remove_dir_all(&root).unwrap();
    assert!(format!("{err}").contains("层级"), "超限应提示层级: {err}");
}

#[test]
fn case7_local_path_kind_distinguishes_dir_and_file() {
    let root = std::env::temp_dir().join(format!("ironssh_kind_{}", rand::random::<u64>()));
    fs::create_dir_all(&root).unwrap();
    let file = root.join("f.txt");
    fs::write(&file, b"x").unwrap();
    assert_eq!(local_path_kind(root.to_str().unwrap()).unwrap(), "dir");
    assert_eq!(local_path_kind(file.to_str().unwrap()).unwrap(), "file");
    fs::remove_dir_all(&root).unwrap();
}

#[tokio::test]
async fn case8_upload_resumes_partial_remote_file() {
    let env = start_env().await;
    let payload: Vec<u8> = (0..200_000).map(|i| (i % 251) as u8).collect();
    let src = env.local.join("resume.bin");
    fs::write(&src, &payload).unwrap();
    fs::write(env.remote.join("resume.bin"), &payload[..50_000]).unwrap();

    let (ptx, mut prx) = mpsc::unbounded_channel::<TransferProgress>();
    let sink: ProgressSink = Arc::new(move |p| {
        let _ = ptx.send(p);
    });
    let n = env
        .mgr
        .upload_inner(
            &env.sid,
            src.to_str().unwrap(),
            "/resume.bin",
            true,
            Some(&sink),
            None,
        )
        .await
        .unwrap();
    assert_eq!(n, 200_000);
    assert_eq!(fs::read(env.remote.join("resume.bin")).unwrap(), payload);
    let mut events = Vec::new();
    while let Ok(p) = prx.try_recv() {
        events.push(p);
    }
    assert_eq!(
        events.first().unwrap().transferred,
        50_000,
        "首帧应从断点起"
    );
    assert_eq!(events.last().unwrap().transferred, 200_000);
}

#[tokio::test]
async fn case9_download_resumes_partial_local_file() {
    let env = start_env().await;
    let payload: Vec<u8> = (0..200_000).map(|i| (i % 241) as u8).collect();
    fs::write(env.remote.join("resume.bin"), &payload).unwrap();
    let dst = env.local.join("resume.bin");
    fs::write(&dst, &payload[..50_000]).unwrap();

    let (ptx, mut prx) = mpsc::unbounded_channel::<TransferProgress>();
    let sink: ProgressSink = Arc::new(move |p| {
        let _ = ptx.send(p);
    });
    let n = env
        .mgr
        .download_inner(
            &env.sid,
            "/resume.bin",
            dst.to_str().unwrap(),
            true,
            Some(&sink),
            None,
        )
        .await
        .unwrap();
    assert_eq!(n, 200_000);
    assert_eq!(fs::read(&dst).unwrap(), payload);
    let mut events = Vec::new();
    while let Ok(p) = prx.try_recv() {
        events.push(p);
    }
    assert_eq!(
        events.first().unwrap().transferred,
        50_000,
        "首帧应从断点起"
    );
    assert_eq!(events.last().unwrap().transferred, 200_000);
}

#[tokio::test]
async fn case10_resume_false_overwrites_partial_and_target_larger() {
    let env = start_env().await;
    let payload: Vec<u8> = (0..200_000).map(|i| (i % 199) as u8).collect();
    let src = env.local.join("overwrite.bin");
    fs::write(&src, &payload).unwrap();
    let (ptx, _prx) = mpsc::unbounded_channel::<TransferProgress>();
    let sink: ProgressSink = Arc::new(move |p| {
        let _ = ptx.send(p);
    });

    // resume=false：半截脏数据不应被续写
    fs::write(env.remote.join("overwrite.bin"), vec![b'X'; 50_000]).unwrap();
    env.mgr
        .upload_inner(
            &env.sid,
            src.to_str().unwrap(),
            "/overwrite.bin",
            false,
            Some(&sink),
            None,
        )
        .await
        .unwrap();
    assert_eq!(fs::read(env.remote.join("overwrite.bin")).unwrap(), payload);

    // resume=true 但目标比源更大：视为源已变化，覆盖重写避免尾部残留
    fs::write(env.remote.join("overwrite.bin"), vec![b'Y'; 300_000]).unwrap();
    env.mgr
        .upload_inner(
            &env.sid,
            src.to_str().unwrap(),
            "/overwrite.bin",
            true,
            Some(&sink),
            None,
        )
        .await
        .unwrap();
    assert_eq!(fs::read(env.remote.join("overwrite.bin")).unwrap(), payload);
}

#[tokio::test]
async fn case11_dir_resume_skips_done_and_continues_partial() {
    let env = start_env().await;
    let src = env.local.join("resume_tree");
    fs::create_dir_all(src.join("sub")).unwrap();
    let a: Vec<u8> = vec![b'A'; 1_000];
    let b: Vec<u8> = (0..200_000).map(|i| (i % 251) as u8).collect();
    let c: Vec<u8> = vec![b'C'; 3_000];
    fs::write(src.join("a.txt"), &a).unwrap();
    fs::write(src.join("sub/b.bin"), &b).unwrap();
    fs::write(src.join("c.txt"), &c).unwrap();

    let (ptx, _prx) = mpsc::unbounded_channel::<TransferProgress>();
    let sink: ProgressSink = Arc::new(move |p| {
        let _ = ptx.send(p);
    });
    env.mgr
        .upload_dir_inner(
            &env.sid,
            src.to_str().unwrap(),
            "/",
            DirConflictMode::Overwrite,
            &sink,
            None,
        )
        .await
        .unwrap();

    // 模拟上次失败：a 已完成、b 只有前 40KB、c 缺失
    let remote_root = env.remote.join("resume_tree");
    fs::write(remote_root.join("sub/b.bin"), &b[..40_000]).unwrap();
    fs::remove_file(remote_root.join("c.txt")).unwrap();

    let r = env
        .mgr
        .upload_dir_inner(
            &env.sid,
            src.to_str().unwrap(),
            "/",
            DirConflictMode::Resume,
            &sink,
            None,
        )
        .await
        .unwrap();
    assert_eq!(r.skipped, 1, "a.txt 已完整应跳过");
    assert_eq!(r.files_done, 3);
    assert_eq!(r.files_failed, 0);
    assert_eq!(r.total_bytes, 1_000 + 200_000 + 3_000);
    assert_eq!(fs::read(remote_root.join("a.txt")).unwrap(), a);
    assert_eq!(fs::read(remote_root.join("sub/b.bin")).unwrap(), b);
    assert_eq!(fs::read(remote_root.join("c.txt")).unwrap(), c);

    // 下载侧同样模拟半截状态并续传
    let dl_parent = env.local.join("dl_parent");
    let local_target = dl_parent.join("resume_tree");
    fs::create_dir_all(local_target.join("sub")).unwrap();
    fs::write(local_target.join("a.txt"), &a).unwrap();
    fs::write(local_target.join("sub/b.bin"), &b[..40_000]).unwrap();
    let down = env
        .mgr
        .download_dir_inner(
            &env.sid,
            "/resume_tree",
            dl_parent.to_str().unwrap(),
            DirConflictMode::Resume,
            &sink,
            None,
        )
        .await
        .unwrap();
    assert_eq!(down.skipped, 1);
    assert_eq!(down.files_failed, 0);
    assert_eq!(fs::read(local_target.join("a.txt")).unwrap(), a);
    assert_eq!(fs::read(local_target.join("sub/b.bin")).unwrap(), b);
    assert_eq!(fs::read(local_target.join("c.txt")).unwrap(), c);
}

async fn wait_for_progress(
    prx: &mut mpsc::UnboundedReceiver<TransferProgress>,
    pred: impl Fn(&TransferProgress) -> bool,
) -> TransferProgress {
    while let Some(p) = prx.recv().await {
        if pred(&p) {
            return p;
        }
    }
    panic!("进度通道提前关闭");
}

fn last_progress(prx: &mut mpsc::UnboundedReceiver<TransferProgress>, prev: u64) -> u64 {
    let mut last = prev;
    while let Ok(p) = prx.try_recv() {
        last = p.transferred;
    }
    last
}

#[tokio::test]
async fn case12_upload_pause_resume_and_cancel_while_paused() {
    let env = start_env().await;
    let payload: Vec<u8> = (0..(3 * 1024 * 1024)).map(|i| (i % 251) as u8).collect();
    let src = env.local.join("pause_up.bin");
    fs::write(&src, &payload).unwrap();
    let (ptx, mut prx) = mpsc::unbounded_channel::<TransferProgress>();
    let sink: ProgressSink = Arc::new(move |p| {
        let _ = ptx.send(p);
    });

    let control = env.mgr.register_control("pause-up");
    let upload = env.mgr.upload_inner(
        &env.sid,
        src.to_str().unwrap(),
        "/pause_up.bin",
        false,
        Some(&sink),
        Some(control),
    );
    let mgr = &env.mgr;
    let driver = async {
        wait_for_progress(&mut prx, |p| p.transferred >= 128 * 1024).await;
        mgr.set_paused("pause-up", true);
        tokio::time::sleep(std::time::Duration::from_millis(120)).await;
        let a = last_progress(&mut prx, 0);
        tokio::time::sleep(std::time::Duration::from_millis(120)).await;
        let b = last_progress(&mut prx, a);
        assert_eq!(a, b, "暂停后进度应停止推进");
        assert!(
            a > 0 && a < payload.len() as u64,
            "暂停时应保留半截进度: {a}"
        );
        mgr.set_paused("pause-up", false);
    };
    let (res, ()) = tokio::join!(upload, driver);
    res.unwrap();
    assert_eq!(fs::read(env.remote.join("pause_up.bin")).unwrap(), payload);

    // 暂停状态下点取消，应立即中止并清理半截文件
    let (ptx2, mut prx2) = mpsc::unbounded_channel::<TransferProgress>();
    let sink2: ProgressSink = Arc::new(move |p| {
        let _ = ptx2.send(p);
    });
    let control2 = env.mgr.register_control("pause-cancel");
    let upload2 = env.mgr.upload_inner(
        &env.sid,
        src.to_str().unwrap(),
        "/pause_cancel.bin",
        false,
        Some(&sink2),
        Some(control2),
    );
    let mgr2 = &env.mgr;
    let driver2 = async {
        wait_for_progress(&mut prx2, |p| p.transferred >= 128 * 1024).await;
        mgr2.set_paused("pause-cancel", true);
        tokio::time::sleep(std::time::Duration::from_millis(80)).await;
        mgr2.cancel_transfer("pause-cancel");
    };
    let (res2, ()) = tokio::join!(upload2, driver2);
    assert!(res2
        .unwrap_err()
        .downcast_ref::<TransferCancelledError>()
        .is_some());
    assert!(
        !env.remote.join("pause_cancel.bin").exists(),
        "取消应清理半截文件"
    );
}

#[tokio::test]
async fn case13_download_pause_resume() {
    let env = start_env().await;
    let payload: Vec<u8> = (0..(3 * 1024 * 1024)).map(|i| (i % 239) as u8).collect();
    fs::write(env.remote.join("pause_down.bin"), &payload).unwrap();
    let dst = env.local.join("pause_down.bin");
    let (ptx, mut prx) = mpsc::unbounded_channel::<TransferProgress>();
    let sink: ProgressSink = Arc::new(move |p| {
        let _ = ptx.send(p);
    });

    let control = env.mgr.register_control("pause-down");
    let download = env.mgr.download_inner(
        &env.sid,
        "/pause_down.bin",
        dst.to_str().unwrap(),
        false,
        Some(&sink),
        Some(control),
    );
    let mgr = &env.mgr;
    let driver = async {
        wait_for_progress(&mut prx, |p| p.transferred >= 128 * 1024).await;
        mgr.set_paused("pause-down", true);
        tokio::time::sleep(std::time::Duration::from_millis(120)).await;
        let a = last_progress(&mut prx, 0);
        tokio::time::sleep(std::time::Duration::from_millis(120)).await;
        let b = last_progress(&mut prx, a);
        assert_eq!(a, b, "暂停后进度应停止推进");
        assert!(
            a > 0 && a < payload.len() as u64,
            "暂停时应保留半截进度: {a}"
        );
        mgr.set_paused("pause-down", false);
    };
    let (res, ()) = tokio::join!(download, driver);
    res.unwrap();
    assert_eq!(fs::read(&dst).unwrap(), payload);
}
