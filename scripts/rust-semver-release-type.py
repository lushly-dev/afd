#!/usr/bin/env python3
"""Resolve the cargo-semver-checks --release-type flag for packages/rust.

Compares the projected next version (packages/rust/Cargo.toml bumped by the
highest pending `afd-rust` Changesets fragment, if any) against the latest
published non-yanked release on crates.io (`baseline`), using Cargo's SemVer
rules for both `0.x` and `>= 1.0`.
"""

from __future__ import annotations

import argparse
import glob
import json
import os
import re
import sys
import tomllib
import urllib.request

BUMP_RANK = {"patch": 1, "minor": 2, "major": 3}
CHANGESET_LINE = re.compile(r'^["\']?afd-rust["\']?\s*:\s*(patch|minor|major)\s*$')
SEMVER_CORE = re.compile(r"^(\d+)\.(\d+)\.(\d+)$")
CRATES_IO_INDEX_URL = "https://index.crates.io/3/a/afd"


def parse_version(text: str) -> tuple[int, int, int] | None:
    match = SEMVER_CORE.match(text.strip())
    if not match:
        return None
    return int(match.group(1)), int(match.group(2)), int(match.group(3))


def highest_pending_bump(changeset_dir: str) -> str | None:
    bump: str | None = None
    for path in sorted(glob.glob(os.path.join(changeset_dir, "*.md"))):
        if os.path.basename(path) == "README.md":
            continue
        with open(path, encoding="utf-8") as handle:
            lines = handle.read().splitlines()
        if not lines or lines[0].strip() != "---":
            continue
        for line in lines[1:]:
            if line.strip() == "---":
                break
            match = CHANGESET_LINE.match(line.strip())
            if match:
                kind = match.group(1)
                if bump is None or BUMP_RANK[kind] > BUMP_RANK[bump]:
                    bump = kind
    return bump


def project_version(
    manifest: tuple[int, int, int], pending_bump: str | None
) -> tuple[int, int, int]:
    major, minor, patch = manifest
    if pending_bump == "major":
        return (major + 1, 0, 0)
    if pending_bump == "minor":
        return (major, minor + 1, 0)
    if pending_bump == "patch":
        return (major, minor, patch + 1)
    return manifest


def resolve_release_type(
    manifest_version: str,
    baseline_version: str,
    pending_bump: str | None,
) -> str | None:
    manifest = parse_version(manifest_version)
    baseline = parse_version(baseline_version)
    if manifest is None or baseline is None:
        raise ValueError(
            f"expected X.Y.Z versions, got manifest={manifest_version!r} baseline={baseline_version!r}"
        )
    projected = project_version(manifest, pending_bump)
    if projected <= baseline:
        return None
    b_major, b_minor, _ = baseline
    p_major, p_minor, _ = projected
    if b_major == 0:
        if p_major > 0 or p_minor > b_minor:
            return "major"
        return "patch"
    if p_major > b_major:
        return "major"
    if p_minor > b_minor:
        return "minor"
    return "patch"


def latest_published_version(index_lines: list[str]) -> str:
    best: tuple[int, int, int] | None = None
    best_str: str | None = None
    for raw in index_lines:
        raw = raw.strip()
        if not raw:
            continue
        entry = json.loads(raw)
        if entry.get("yanked", False):
            continue
        vers = entry.get("vers", "")
        parsed = parse_version(vers)
        if parsed is None:
            continue
        if best is None or parsed > best:
            best = parsed
            best_str = vers
    if best_str is None:
        raise RuntimeError("no non-yanked stable release found in crates.io index")
    return best_str


def fetch_latest_published(url: str = CRATES_IO_INDEX_URL) -> str:
    req = urllib.request.Request(
        url, headers={"User-Agent": "afd-rust-semver-checks/1.0"}
    )
    with urllib.request.urlopen(req, timeout=30) as response:
        body = response.read().decode("utf-8")
    return latest_published_version(body.splitlines())


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", default="packages/rust/Cargo.toml")
    parser.add_argument("--changesets", default=".changeset")
    parser.add_argument("--baseline", default=None)
    parser.add_argument("--github-output", action="store_true")
    args = parser.parse_args(argv)

    with open(args.manifest, "rb") as handle:
        manifest_version = tomllib.load(handle)["package"]["version"]
    baseline_version = args.baseline or fetch_latest_published()
    pending = highest_pending_bump(args.changesets)
    release_type = resolve_release_type(manifest_version, baseline_version, pending)
    flag = f"--release-type={release_type}" if release_type else ""
    if args.github_output:
        print(f"flag={flag}")
        print(f"baseline={baseline_version}")
        print(f"manifest={manifest_version}")
        print(f"pending={pending or ''}")
    else:
        print(flag)
    return 0


if __name__ == "__main__":
    sys.exit(main())
