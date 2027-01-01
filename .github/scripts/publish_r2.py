#!/usr/bin/env python3
"""为 Cloudflare R2 生成 Tauri updater 的 latest.json，并做公开访问校验。

环境变量：
  TAG                 本次 tag，如 v0.1.3
  R2_PUBLIC_BASE_URL  R2 公开读基址，如 https://pub-xxxx.r2.dev
  DIST                构建产物目录（默认 dist）

用法：
  python3 .github/scripts/publish_r2.py            # 生成 dist/latest.json
  python3 .github/scripts/publish_r2.py --verify   # 上传后匿名校验清单与更新包
"""
from __future__ import annotations

import argparse
import datetime
import fnmatch
import json
import os
import re
import sys
import urllib.request
from pathlib import Path

PLATFORMS: dict[str, str] = {
    "darwin-aarch64": "*aarch64.app.tar.gz",
    "darwin-x86_64": "*x64.app.tar.gz",
    "windows-x86_64": "*_x64-setup.exe",
    "linux-x86_64": "*_amd64.AppImage",
}


def die(msg: str) -> None:
    print(f"[X] {msg}", flush=True)
    sys.exit(1)


def log(msg: str) -> None:
    print(f"[>] {msg}", flush=True)


def release_notes(tag: str) -> str:
    """从仓库中的《<tag>更新说明.md》提取末尾 ```text 代码块作为 latest.json 的 notes。

    找不到或块为空时回退为简单的版本标题，保证发版流程不被文档缺失阻断。
    """
    path = Path(__file__).resolve().parents[2] / f"{tag}更新说明.md"
    if path.is_file():
        text = path.read_text(encoding="utf-8")
        blocks = re.findall(r"```text\s*\n(.*?)\n```", text, re.S)
        for block in reversed(blocks):
            notes = block.strip()
            if notes:
                return notes
    return f"IronSSH {tag}"


def make_manifest(dist: Path, tag: str, base_url: str) -> dict:
    if not tag.startswith("v"):
        die(f"TAG 需形如 v0.1.3，实际为 {tag!r}")
    if not base_url.startswith("https://"):
        die(f"R2_PUBLIC_BASE_URL 必须为 https:// 开头，实际为 {base_url!r}")
    if not dist.is_dir():
        die(f"产物目录不存在: {dist}")

    files = sorted(p for p in dist.rglob("*") if p.is_file())
    base = base_url.rstrip("/")
    platforms: dict[str, dict[str, str]] = {}
    for platform, pattern in PLATFORMS.items():
        matches = [p for p in files if fnmatch.fnmatchcase(p.name, pattern)]
        if not matches:
            die(f"未找到 {platform} 更新包（匹配 {pattern}）")
        pkg = max(matches, key=lambda p: p.stat().st_mtime)
        sig = pkg.with_name(pkg.name + ".sig")
        if not sig.is_file() or sig.stat().st_size == 0:
            die(f"缺少 {pkg.name} 的签名文件 {sig.name}")
        platforms[platform] = {
            "signature": sig.read_text(encoding="utf-8").strip(),
            "url": f"{base}/{pkg.name}",
        }
        log(f"  {platform}: {pkg.name} ({pkg.stat().st_size / 1024 / 1024:.1f} MB)")

    return {
        "version": tag[1:],
        "notes": release_notes(tag),
        "pub_date": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "platforms": platforms,
    }


def verify_manifest(dist: Path) -> None:
    path = dist / "latest.json"
    if not path.is_file():
        die(f"清单不存在: {path}")
    manifest = json.loads(path.read_text(encoding="utf-8"))
    for platform, entry in manifest.get("platforms", {}).items():
        url = entry.get("url", "")
        sig = entry.get("signature", "")
        if not url.startswith("https://") or not sig:
            die(f"{platform} 清单条目不完整")
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "IronSSH-release-check"})
            with urllib.request.urlopen(req, timeout=120) as resp:
                if resp.status != 200 or len(resp.read(1024)) == 0:
                    die(f"{platform} 公开校验失败（HTTP {resp.status}）: {url}")
        except Exception as e:
            die(f"{platform} 公开校验失败 {url}: {e}")
        log(f"  公开校验通过 {platform}: {url}")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--verify", action="store_true", help="匿名校验已上传的清单与更新包")
    args = parser.parse_args()

    dist = Path(os.environ.get("DIST", "dist"))
    if args.verify:
        verify_manifest(dist)
        log("R2 发布校验完成")
        return

    tag = os.environ.get("TAG", "").strip()
    base_url = os.environ.get("R2_PUBLIC_BASE_URL", "").strip()
    manifest = make_manifest(dist, tag, base_url)
    out = dist / "latest.json"
    out.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    log(f"已生成 {out}（version={manifest['version']}，平台: {', '.join(manifest['platforms'])}）")


if __name__ == "__main__":
    main()
