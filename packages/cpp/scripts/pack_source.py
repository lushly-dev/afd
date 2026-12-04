#!/usr/bin/env python3
"""Pack packages/cpp into a deterministic standalone source tarball (afd-cpp-<version>.tar.gz).

Consumers can fetch the archive with CMake FetchContent (URL + URL_HASH) or a vcpkg overlay
port without cloning the entire AFD monorepo.
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import io
import os
from pathlib import Path, PurePosixPath
import re
import subprocess
import sys
import tarfile

VERSION_RE = re.compile(r"project\s*\(\s*afd\b[^)]*\bVERSION\s+(\d+\.\d+\.\d+)", re.S)
EXCLUDED_DIRS = {
    "build",
    "dist",
    ".git",
    ".cache",
    "__pycache__",
    ".pytest_cache",
    "CMakeFiles",
}
# The Changesets stub of the release track (scripts/release/tracks.mjs), not part of the library.
EXCLUDED_FILES = {PurePosixPath("package.json")}
EXCLUDED_SUFFIXES = {".pyc", ".pyo", ".o", ".obj", ".a", ".lib", ".exe", ".pdb"}


def read_cpp_version(cpp_dir: Path) -> str:
    text = (cpp_dir / "CMakeLists.txt").read_text(encoding="utf-8")
    match = VERSION_RE.search(text)
    if not match:
        raise ValueError(f"Could not find project(afd VERSION X.Y.Z) in {cpp_dir / 'CMakeLists.txt'}")
    return match.group(1)


def collect_files(
    cpp_dir: Path,
    repo_root: Path,
    output_dir: Path | None = None,
) -> list[tuple[PurePosixPath, Path]]:
    """Return sorted (archive_relative_path, disk_path) pairs for the standalone source tree."""
    resolved_output = output_dir.resolve() if output_dir is not None else None
    entries: list[tuple[PurePosixPath, Path]] = []
    for root, dirs, files in os.walk(cpp_dir):
        root_path = Path(root)
        dirs[:] = sorted(
            d
            for d in dirs
            if d not in EXCLUDED_DIRS
            and not d.startswith("build-")
            and (resolved_output is None or (root_path / d).resolve() != resolved_output)
        )
        for filename in sorted(files):
            if any(filename.endswith(suffix) for suffix in EXCLUDED_SUFFIXES):
                continue
            full_path = root_path / filename
            if resolved_output is not None:
                try:
                    full_path.resolve().relative_to(resolved_output)
                    continue
                except ValueError:
                    pass
            rel = PurePosixPath(full_path.relative_to(cpp_dir).as_posix())
            if rel in EXCLUDED_FILES:
                continue
            entries.append((rel, full_path))

    license_path = repo_root / "LICENSE"
    if license_path.is_file() and not any(rel == PurePosixPath("LICENSE") for rel, _ in entries):
        entries.append((PurePosixPath("LICENSE"), license_path))

    entries.sort(key=lambda item: item[0].as_posix())
    return entries


def build_tarball(cpp_dir: Path, repo_root: Path, output_dir: Path, version: str) -> tuple[Path, Path, str]:
    output_dir.mkdir(parents=True, exist_ok=True)
    stem = f"afd-cpp-{version}"
    tarball_path = output_dir / f"{stem}.tar.gz"
    sha_path = output_dir / f"{stem}.tar.gz.sha256"

    tar_buffer = io.BytesIO()
    with tarfile.open(fileobj=tar_buffer, mode="w", format=tarfile.PAX_FORMAT) as tar:
        for rel, disk_path in collect_files(cpp_dir, repo_root, output_dir=output_dir):
            data = disk_path.read_bytes()
            info = tarfile.TarInfo(name=f"{stem}/{rel.as_posix()}")
            info.size = len(data)
            info.mtime = 0
            info.uid = 0
            info.gid = 0
            info.uname = ""
            info.gname = ""
            is_script = rel.suffix in {".sh", ".py"} and rel.parts[0] == "scripts"
            info.mode = 0o755 if is_script else 0o644
            tar.addfile(info, io.BytesIO(data))

    gz_buffer = io.BytesIO()
    with gzip.GzipFile(filename="", mode="wb", fileobj=gz_buffer, mtime=0, compresslevel=9) as gz:
        gz.write(tar_buffer.getvalue())

    gz_bytes = gz_buffer.getvalue()
    tarball_path.write_bytes(gz_bytes)
    digest = hashlib.sha256(gz_bytes).hexdigest()
    sha_path.write_text(f"{digest}  {tarball_path.name}\n", encoding="utf-8")
    return tarball_path, sha_path, digest


def verify_tag_on_main(repo_root: Path, tag: str, version: str) -> None:
    expected_tag = f"cpp-v{version}"
    if tag != expected_tag:
        raise ValueError(f"Tag '{tag}' does not match packages/cpp/CMakeLists.txt version '{version}' (expected '{expected_tag}')")

    for ref in ("refs/remotes/origin/main",):
        present = subprocess.run(
            ["git", "-C", str(repo_root), "rev-parse", "--verify", "--quiet", f"{ref}^{{commit}}"],
            capture_output=True,
            text=True,
        )
        if present.returncode != 0:
            raise ValueError(f"{ref} is missing; check out with fetch-depth: 0")
        shallow = subprocess.run(
            ["git", "-C", str(repo_root), "rev-parse", "--is-shallow-repository"],
            check=True,
            capture_output=True,
            text=True,
        ).stdout.strip()
        if shallow != "false":
            raise ValueError("Checkout is shallow; check out with fetch-depth: 0")
        head = subprocess.run(
            ["git", "-C", str(repo_root), "rev-parse", "HEAD"],
            check=True,
            capture_output=True,
            text=True,
        ).stdout.strip()
        ancestor = subprocess.run(
            ["git", "-C", str(repo_root), "merge-base", "--is-ancestor", head, ref],
            capture_output=True,
            text=True,
        )
        if ancestor.returncode != 0:
            raise ValueError(f"Tagged commit {head} is not reachable from {ref}")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Pack standalone afd-cpp source archive")
    parser.add_argument(
        "--output-dir",
        type=Path,
        default=Path("dist"),
        help="Directory where afd-cpp-<version>.tar.gz and .sha256 are written",
    )
    parser.add_argument(
        "--verify-tag",
        default=None,
        help="Validate that the given cpp-vX.Y.Z tag matches CMakeLists.txt and sits on origin/main",
    )
    args = parser.parse_args(argv)

    cpp_dir = Path(__file__).resolve().parent.parent
    repo_root = cpp_dir.parent.parent
    version = read_cpp_version(cpp_dir)

    if args.verify_tag is not None:
        verify_tag_on_main(repo_root, args.verify_tag, version)

    tarball_path, sha_path, digest = build_tarball(cpp_dir, repo_root, args.output_dir.resolve(), version)
    print(f"Packed {tarball_path.name} ({tarball_path.stat().st_size} bytes, sha256={digest})")
    print(f"Checksum written to {sha_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
