#!/usr/bin/env python3
"""把 Tauri 构建产物发布到 Gitee 公开发布仓，并生成 Tauri updater 的 latest.json。

安全顺序：上传并匿名校验新附件 -> 写回 raw/main/latest.json -> 清理过期附件。
环境变量：
  GITEE_TOKEN             私人令牌（projects:rw / releases:rw）
  GITEE_OWNER / GITEE_REPO 发布仓（默认 fyszy / lron-ssh-releases）
  GITEE_BRANCH            清单所在分支（默认 main）
  TAG                     本次 tag，如 v0.1.3
  DIST                    构建产物目录（默认 dist）
  KEEP_PREVIOUS_RELEASE   是否保留上一版附件（默认 true）
"""
from __future__ import annotations

import base64
import datetime
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path

API = "https://gitee.com/api/v5"
OWNER = os.environ.get("GITEE_OWNER", "fyszy")
REPO = os.environ.get("GITEE_REPO", "lron-ssh-releases")
BRANCH = os.environ.get("GITEE_BRANCH", "main")
TOKEN = os.environ.get("GITEE_TOKEN", "").strip()
TAG = os.environ.get("TAG", "").strip()
DIST = Path(os.environ.get("DIST", "dist"))
KEEP_PREVIOUS = os.environ.get("KEEP_PREVIOUS_RELEASE", "true").lower() != "false"
MAX_ASSET = 100 * 1024 * 1024  # Gitee 免费版单附件上限 100 MB

# 平台键名 -> (产物匹配 glob, 期望的 .sig 文件)
PLATFORMS: dict[str, str] = {
    "darwin-aarch64": "*aarch64.app.tar.gz",
    "darwin-x86_64": "*x64.app.tar.gz",
    "windows-x86_64": "*_x64-setup.exe",
    # Linux 以 AppImage 作为更新包（Tauri updater 免密原地替换）；
    # R2 无单文件 100MB 限制，此脚本保留作为 Gitee 备用发布通道
    "linux-x86_64": "*_amd64.AppImage",
}


def die(msg: str) -> None:
    print(f"[X] {msg}", flush=True)
    sys.exit(1)


def log(msg: str) -> None:
    print(f"[>] {msg}", flush=True)


def api(method: str, path: str, form: dict[str, str] | None = None,
        upload: Path | None = None, allow_404: bool = False):
    url = f"{API}{path}"
    headers: dict[str, str] = {"Accept": "application/json"}
    data: bytes | None = None
    if upload is not None:
        boundary = f"----IronSSH{uuid.uuid4().hex}"
        pre = (
            f"--{boundary}\r\n"
            f'Content-Disposition: form-data; name="access_token"\r\n\r\n{TOKEN}\r\n'
            f"--{boundary}\r\n"
            f'Content-Disposition: form-data; name="file"; filename="{upload.name}"\r\n'
            "Content-Type: application/octet-stream\r\n\r\n"
        ).encode("utf-8")
        data = pre + upload.read_bytes() + f"\r\n--{boundary}--\r\n".encode("utf-8")
        headers["Content-Type"] = f"multipart/form-data; boundary={boundary}"
    elif method in ("GET", "DELETE"):
        sep = "&" if "?" in url else "?"
        url += f"{sep}access_token={urllib.parse.quote(TOKEN)}"
    elif form is not None:
        payload = {"access_token": TOKEN, **form}
        data = urllib.parse.urlencode(payload).encode("utf-8")
        headers["Content-Type"] = "application/x-www-form-urlencoded"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=900) as resp:
            raw = resp.read().decode("utf-8", "replace")
            return resp.status, (json.loads(raw) if raw.strip().startswith(("{", "[")) else raw)
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", "replace")
        if allow_404 and e.code == 404:
            return 404, None
        die(f"Gitee API {method} {path} -> HTTP {e.code}: {body[:600]}")
    except urllib.error.URLError as e:
        die(f"Gitee API {method} {path} 网络失败: {e}")


def semver_key(tag: str) -> tuple[int, ...]:
    m = re.search(r"(\d+(?:\.\d+){1,3})", tag)
    if not m:
        return (0,)
    parts = [int(x) for x in m.group(1).split(".")]
    return tuple(parts + [0] * (3 - len(parts)))


def anonymous_ok(url: str) -> bool:
    """匿名 GET 校验附件可下载（读到首个响应块即断开，不拉完整包）"""
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "IronSSH-release-check"})
        with urllib.request.urlopen(req, timeout=120) as resp:
            if resp.status != 200:
                return False
            return len(resp.read(1024)) > 0
    except Exception as e:
        log(f"  匿名校验失败 {url}: {e}")
        return False


def ensure_release(tag: str) -> dict:
    status, existing = api("GET", f"/repos/{OWNER}/{REPO}/releases/tags/{urllib.parse.quote(tag, safe='')}",
                           allow_404=True)
    if status == 200 and isinstance(existing, dict) and existing.get("id"):
        log(f"复用 Release {tag} (id={existing['id']})")
        return existing
    ver = tag.lstrip("vV")
    status, created = api("POST", f"/repos/{OWNER}/{REPO}/releases", {
        "tag_name": tag,
        "name": f"IronSSH {tag}",
        "body": f"IronSSH {tag} 安装包与自动更新清单",
        "target_commitish": BRANCH,
        "prerelease": "false",
    })
    if status not in (200, 201) or not isinstance(created, dict) or not created.get("id"):
        die(f"创建 Release {tag} 失败: {created}")
    log(f"创建 Release {tag} (id={created['id']})")
    return created


def list_assets(rid: int) -> list[dict]:
    _, assets = api("GET", f"/repos/{OWNER}/{REPO}/releases/{rid}/attach_files")
    return assets if isinstance(assets, list) else []


def delete_asset(rid: int, aid: int) -> None:
    api("DELETE", f"/repos/{OWNER}/{REPO}/releases/{rid}/attach_files/{aid}")


def upload_asset(rid: int, path: Path, existing: list[dict] | None = None) -> dict:
    if existing is None:
        existing = list_assets(rid)
    for a in existing:
        if a.get("name") == path.name:
            delete_asset(rid, a["id"])
            existing = [x for x in existing if x.get("id") != a["id"]]
    status, res = api("POST", f"/repos/{OWNER}/{REPO}/releases/{rid}/attach_files", upload=path)
    if status not in (200, 201) or not isinstance(res, dict) or not res.get("name"):
        die(f"上传附件 {path.name} 失败: {res}")
    log(f"  上传 {res['name']} ({path.stat().st_size / 1024 / 1024:.1f} MB)")
    existing.append(res)
    return res


def write_manifest_to_repo(manifest: dict) -> None:
    content = (json.dumps(manifest, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    b64 = base64.b64encode(content).decode("ascii")
    path = "/repos/" + OWNER + "/" + REPO + "/contents/latest.json"
    status, cur = api("GET", path, allow_404=True)
    form = {
        "content": b64,
        "message": f"chore(release): update latest.json to {manifest['version']}",
        "branch": BRANCH,
    }
    if status == 200 and isinstance(cur, dict) and cur.get("sha"):
        form["sha"] = cur["sha"]
        api("PUT", path, form)
    else:
        api("POST", path, form)
    log(f"已写入 {OWNER}/{REPO}@{BRANCH}:latest.json")


def cleanup_old_assets(current_tag: str) -> None:
    """保留当前版 + 上一版，删除更早 Release 的全部附件"""
    releases: list[dict] = []
    for page in range(1, 11):
        _, items = api("GET", f"/repos/{OWNER}/{REPO}/releases?per_page=100&page={page}")
        if not isinstance(items, list) or not items:
            break
        releases.extend(items)
        if len(items) < 100:
            break
    ordered = sorted(releases, key=lambda r: semver_key(r.get("tag_name", "")))
    keep = {current_tag}
    if KEEP_PREVIOUS:
        tags = [r.get("tag_name", "") for r in ordered if r.get("tag_name") != current_tag]
        if tags:
            keep.add(tags[-1])
    for rel in ordered:
        tag = rel.get("tag_name", "")
        if tag in keep:
            continue
        assets = list_assets(rel["id"])
        for a in assets:
            delete_asset(rel["id"], a["id"])
            log(f"清理旧附件 {tag}/{a.get('name')}")
        if assets:
            log(f"已清理 {tag} 的 {len(assets)} 个过期附件")


def main() -> None:
    if not TOKEN:
        die("缺少 GITEE_TOKEN")
    if not TAG or not TAG.startswith("v"):
        die("缺少 TAG（应形如 v0.1.3）")
    if not DIST.is_dir():
        die(f"产物目录不存在: {DIST}")
    # 用目标仓库做令牌自检：仓库级私人令牌无权访问账号级 /user 接口
    api("GET", f"/repos/{OWNER}/{REPO}")

    version = TAG[1:]
    files = sorted(p for p in DIST.rglob("*") if p.is_file())
    log(f"收集到 {len(files)} 个产物文件")

    # 挑出各平台的更新包与其 .sig
    selected: dict[str, tuple[Path, Path]] = {}
    for platform, pattern in PLATFORMS.items():
        matches = [p for p in files if fnmatch_name(p.name, pattern)]
        if not matches:
            log(f"  未找到 {platform} 更新包（跳过该平台）")
            continue
        pkg = max(matches, key=lambda p: p.stat().st_mtime)
        sig = pkg.with_name(pkg.name + ".sig")
        if not sig.is_file() or sig.stat().st_size == 0:
            die(f"缺少 {pkg.name} 的签名文件 {sig.name}（检查 TAURI_SIGNING_PRIVATE_KEY）")
        selected[platform] = (pkg, sig)
    if not selected:
        die("未识别到任何平台更新包")

    release = ensure_release(TAG)
    rid = release["id"]
    existing = list_assets(rid)

    # 按体积从小到大上传全部本次产物，跳过超出 Gitee 单附件上限的文件
    to_upload = [p for p in files if p.stat().st_size <= MAX_ASSET]
    for p in sorted(to_upload, key=lambda x: x.stat().st_size):
        upload_asset(rid, p, existing)
    for p in files:
        if p.stat().st_size > MAX_ASSET:
            log(f"  跳过超 100MB 附件 {p.name}")

    # 用实际上传后的 browser_download_url 组装 latest.json，并匿名校验
    assets = list_assets(rid)
    by_name = {a.get("name"): a.get("browser_download_url", "") for a in assets}
    platforms: dict[str, dict[str, str]] = {}
    for platform, (pkg, sig) in selected.items():
        url = by_name.get(pkg.name, "")
        if not url:
            die(f"附件 {pkg.name} 无 browser_download_url")
        if not anonymous_ok(url):
            die(f"匿名下载校验失败: {pkg.name} -> {url}")
        platforms[platform] = {
            "signature": sig.read_text(encoding="utf-8").strip(),
            "url": url,
        }
        log(f"  匿名校验通过 {platform}: {pkg.name}")

    manifest = {
        "version": version,
        "notes": f"IronSSH v{version}",
        "pub_date": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "platforms": platforms,
    }
    manifest_path = DIST / "latest.json"
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    write_manifest_to_repo(manifest)
    upload_asset(rid, manifest_path, assets)

    cleanup_old_assets(TAG)
    log(f"发布完成: {version}（平台: {', '.join(platforms)}）")


def fnmatch_name(name: str, pattern: str) -> bool:
    import fnmatch
    return fnmatch.fnmatchcase(name, pattern)


if __name__ == "__main__":
    main()
