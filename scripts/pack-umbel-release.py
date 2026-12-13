#!/usr/bin/env python3
"""Pack multi-platform Umbel release artifacts, merge the two-platform OCI image index,
inspect GHCR manifests/indexes, check preview monotonicity, and render release notes.

Implements first-hosted-release.spec.md (#3625) and phase 7 distribution spec sections
2.1, 2.2, 3.1 to 3.3 and 3.5 (#4917). Requires Python 3.11+.
"""

from __future__ import annotations

import argparse
import base64
from datetime import datetime, timezone
import gzip
import hashlib
import io
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import sys
import tarfile
import tomllib
import urllib.error
import urllib.parse
import urllib.request
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parent / "release"))
import umbel_bundle  # noqa: E402
import umbel_targets  # noqa: E402

BINARY_NAME = "umbel-first-party"
HOOK_BINARY_NAME = "umbel-hook"
WORKFLOW_SIGNER = "lushly-dev/afd/.github/workflows/publish-umbel.yml"
MANIFEST_REL = "endpoints/umbel/first-party/Cargo.toml"

OCI_INDEX_MEDIA_TYPE = "application/vnd.oci.image.index.v1+json"
OCI_MANIFEST_MEDIA_TYPE = "application/vnd.oci.image.manifest.v1+json"

MANIFEST_ACCEPT = ", ".join([
    OCI_INDEX_MEDIA_TYPE,
    "application/vnd.docker.distribution.manifest.list.v2+json",
    OCI_MANIFEST_MEDIA_TYPE,
    "application/vnd.docker.distribution.manifest.v2+json",
])

STORE_SCHEMA_SOURCES = [
    ("store.sqlite3", "endpoints/umbel/store-embedded/src/schema.rs", "SCHEMA_VERSION"),
    ("memory.sqlite3", "endpoints/umbel/store-embedded/src/memory/schema.rs", "MEMORY_SCHEMA_VERSION"),
    ("memory.keys", "endpoints/umbel/store-embedded/src/memory/keys.rs", "KEYS_VERSION"),
    ("lexical index/", "endpoints/umbel/store-lexical/src/schema.rs", "SCHEMA_VERSION"),
    ("events.vis.sqlite3", "endpoints/umbel/store-embedded/src/state/events/vis.rs", "VIS_SCHEMA_VERSION"),
    ("person.sqlite3", "endpoints/umbel/store-embedded/src/state/person.rs", "SCHEMA_VERSION"),
    ("tasks.sqlite3", "endpoints/umbel/store-embedded/src/state/tasks.rs", "SCHEMA_VERSION"),
    ("limits.sqlite3", "endpoints/umbel/store-embedded/src/state/limits.rs", "SCHEMA_VERSION"),
    ("nonces.sqlite3", "endpoints/umbel/store-embedded/src/state/nonces.rs", "SCHEMA_VERSION"),
    ("usage.sqlite3", "endpoints/umbel/store-embedded/src/state/usage.rs", "SCHEMA_VERSION"),
]


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def read_crate_version(root: Path) -> str:
    manifest = tomllib.loads((root / MANIFEST_REL).read_text(encoding="utf-8"))
    version = manifest.get("package", {}).get("version")
    if not isinstance(version, str) or not version:
        raise ValueError(f"{MANIFEST_REL}: missing [package].version")
    return version


def parse_semver(version: str):
    """Parse canonical SemVer (matching scripts/release-native.py, including optional +build)."""
    if not isinstance(version, str):
        raise ValueError("Version must be a string")
    number = r"(0|[1-9][0-9]*)"
    match = re.fullmatch(
        rf"{number}\.{number}\.{number}"
        r"(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?"
        r"(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?",
        version,
    )
    if not match:
        raise ValueError(f"Unsupported SemVer: {version}")
    core = tuple(int(match[i]) for i in (1, 2, 3))
    if any(value > 9007199254740991 for value in core):
        raise ValueError(f"Unsupported SemVer: {version}")
    pre = match[4].split(".") if match[4] else []
    if any(part.isdigit() and part != "0" and part.startswith("0") for part in pre):
        raise ValueError(f"Unsupported SemVer: {version}")
    return core, pre


def is_preview_semver(version: str) -> bool:
    try:
        _, pre = parse_semver(version)
    except ValueError:
        return False
    return len(pre) == 2 and pre[0] == "preview" and pre[1].isdigit()


def semver_gt(left: str, right: str) -> bool:
    l_core, l_pre = parse_semver(left)
    r_core, r_pre = parse_semver(right)
    if l_core != r_core:
        return l_core > r_core
    if not l_pre and not r_pre:
        return False
    if not l_pre:
        return True
    if not r_pre:
        return False
    for lp, rp in zip(l_pre, r_pre):
        if lp != rp:
            lk = (0, int(lp)) if lp.isdigit() else (1, lp)
            rk = (0, int(rp)) if rp.isdigit() else (1, rp)
            return lk > rk
    return len(l_pre) > len(r_pre)


def _zip_date_time(epoch: int) -> tuple[int, int, int, int, int, int]:
    dt = datetime.fromtimestamp(max(epoch, 315532800), tz=timezone.utc)
    if dt.year < 1980:
        return (1980, 1, 1, 0, 0, 0)
    return (dt.year, dt.month, dt.day, dt.hour, dt.minute, dt.second)


def archive_readme(config: dict, target_entry: dict, version: str) -> str:
    archive_name = umbel_targets.archive_filename(config, target_entry, version)
    suffix = target_entry["exeSuffix"]
    first_party = f"{BINARY_NAME}{suffix}"
    hook_bin = f"{HOOK_BINARY_NAME}{suffix}"
    image_repo = config["image"]["repository"]
    notes = target_entry.get("notes") or target_entry["target"]
    features_note = (
        "Includes `component` and `mounted` loaders plus `store-postgres`."
        if "store-postgres" in target_entry["features"]
        else "Includes `component` and `mounted` loaders (built without `store-postgres`)."
    )
    prefix = ".\\" if suffix == ".exe" else "./"
    return (
        f"# Umbel {version} ({target_entry['target']})\n\n"
        "Release archive of AFD Umbel holding:\n"
        f"- `{first_party}`: host binary with the seven first-party plugins compiled in "
        "(sources, knowledge, memory, context, components, curator, ideas).\n"
        f"- `{hook_bin}`: capture hook adapter.\n\n"
        f"- Target: `{target_entry['target']}` ({notes})\n"
        f"- Features: {features_note}\n"
        f"- Tag: `umbel-v{version}`\n"
        f"- Container image (Linux amd64/arm64): `{image_repo}:{version}`\n\n"
        "## Verify\n\n"
        "```sh\n"
        f"sha256sum -c {archive_name}.sha256\n"
        f"gh attestation verify {archive_name} \\\n"
        "  --repo lushly-dev/afd \\\n"
        f"  --signer-workflow {WORKFLOW_SIGNER} \\\n"
        f'  --source-ref "refs/tags/umbel-v{version}"\n'
        "```\n\n"
        "## Quick start\n\n"
        "```sh\n"
        f"{prefix}{first_party} --version\n"
        f"{prefix}{hook_bin} --version\n"
        f"{prefix}{first_party} init ./workspace\n"
        f"{prefix}{first_party} --workspace ./workspace workspace doctor\n"
        "```\n\n"
        "Documentation:\n"
        "https://github.com/lushly-dev/afd/tree/main/endpoints/umbel/docs\n"
    )


def emit_matrix(args: argparse.Namespace) -> int:
    root = Path(args.root).resolve()
    config, _ = umbel_targets.load_targets(root)
    enabled = umbel_targets.enabled_targets(config)

    build_rows = []
    smoke_rows = []
    for entry in enabled:
        oci = entry["ociPlatform"]
        is_windows = entry["archiveFormat"] == "zip"
        is_universal_macos = entry["binaryFormat"] == "macho-universal"
        features = ",".join(entry["features"])
        build_rows.append(
            {
                "target": entry["target"],
                "runner": entry["runner"],
                "archive_format": entry["archiveFormat"],
                "exe_suffix": entry["exeSuffix"],
                "cargo_targets": ",".join(entry["cargoTargets"]),
                "features": features,
                "oci_os": oci["os"] if oci else "",
                "oci_arch": oci["architecture"] if oci else "",
                "is_universal_macos": is_universal_macos,
                "is_windows": is_windows,
            }
        )
        for smoke_runner in entry["smokeRunners"]:
            smoke_rows.append(
                {
                    "target": entry["target"],
                    "runner": smoke_runner,
                    "archive_format": entry["archiveFormat"],
                    "exe_suffix": entry["exeSuffix"],
                    "oci_os": oci["os"] if oci else "",
                    "oci_arch": oci["architecture"] if oci else "",
                    "is_windows": is_windows,
                    "is_linux": oci is not None and oci["os"] == "linux",
                }
            )

    payload = {"build": build_rows, "smoke": smoke_rows}
    if args.only:
        print(json.dumps(payload[args.only], separators=(",", ":")))
    else:
        print(json.dumps(payload, separators=(",", ":")))
    return 0


def _read_regular_file(path: Path, label: str) -> bytes:
    if path.is_symlink() or not path.is_file():
        raise ValueError(f"{label} is missing or a symlink: {path}")
    return path.read_bytes()


def _write_tar_gz(archive_path: Path, stem: str, entries: list[tuple[str, bytes, int]], mtime: int) -> None:
    with archive_path.open("wb") as raw:
        with gzip.GzipFile(filename="", mode="wb", fileobj=raw, mtime=mtime) as gz:
            with tarfile.open(fileobj=gz, mode="w") as archive:
                root_dir = tarfile.TarInfo(stem)
                root_dir.type = tarfile.DIRTYPE
                root_dir.mode = 0o755
                root_dir.mtime = mtime
                root_dir.uid = 0
                root_dir.gid = 0
                root_dir.uname = ""
                root_dir.gname = ""
                archive.addfile(root_dir)
                for member_name, data, mode in entries:
                    info = tarfile.TarInfo(member_name)
                    info.size = len(data)
                    info.mode = mode
                    info.mtime = mtime
                    info.uid = 0
                    info.gid = 0
                    info.uname = ""
                    info.gname = ""
                    archive.addfile(info, io.BytesIO(data))


def _write_zip(archive_path: Path, entries: list[tuple[str, bytes, int]], mtime: int) -> None:
    date_time = _zip_date_time(mtime)
    with zipfile.ZipFile(archive_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for member_name, data, mode in entries:
            info = zipfile.ZipInfo(filename=member_name, date_time=date_time)
            info.compress_type = zipfile.ZIP_DEFLATED
            info.create_system = 3  # Unix external_attr convention
            info.external_attr = ((0o100000 | mode) << 16)
            zf.writestr(info, data)


def pack(args: argparse.Namespace) -> int:
    root = Path(args.root).resolve()
    config, _ = umbel_targets.load_targets(root)
    target_entry = umbel_targets.target_by_name(config, args.target)

    binary = Path(args.binary).resolve()
    hook_binary = Path(args.hook_binary).resolve()
    out_dir = Path(args.output_dir).resolve()

    binary_bytes = _read_regular_file(binary, BINARY_NAME)
    umbel_targets.verify_binary_format(binary_bytes, target_entry["binaryFormat"], str(binary))

    hook_bytes = _read_regular_file(hook_binary, HOOK_BINARY_NAME)
    umbel_targets.verify_binary_format(hook_bytes, target_entry["binaryFormat"], str(hook_binary))

    license_bytes = _read_regular_file(root / "LICENSE", "Repository LICENSE")

    version = args.version or read_crate_version(root)
    parse_semver(version)

    stem = umbel_targets.archive_stem(config, target_entry, version)
    archive_name = umbel_targets.archive_filename(config, target_entry, version)
    out_dir.mkdir(parents=True, exist_ok=True)
    archive_path = out_dir / archive_name
    mtime = int(args.source_date_epoch)

    suffix = target_entry["exeSuffix"]
    readme_bytes = archive_readme(config, target_entry, version).encode("utf-8")
    binary_payloads = {
        BINARY_NAME: binary_bytes,
        HOOK_BINARY_NAME: hook_bytes,
    }
    file_payloads = {
        "LICENSE": license_bytes,
        "README.md": readme_bytes,
    }
    entries: list[tuple[str, bytes, int]] = []
    for file_name in sorted(config["files"]):
        if file_name not in file_payloads:
            raise ValueError(f"Unsupported file declared in {umbel_targets.TARGETS_REL}: {file_name!r}")
        entries.append((f"{stem}/{file_name}", file_payloads[file_name], 0o644))
    for bin_name in sorted(config["binaries"]):
        if bin_name not in binary_payloads:
            raise ValueError(f"Unsupported binary declared in {umbel_targets.TARGETS_REL}: {bin_name!r}")
        entries.append((f"{stem}/{bin_name}{suffix}", binary_payloads[bin_name], 0o755))

    if target_entry["archiveFormat"] == "tar.gz":
        _write_tar_gz(archive_path, stem, entries, mtime)
    elif target_entry["archiveFormat"] == "zip":
        _write_zip(archive_path, entries, mtime)
    else:
        raise ValueError(f"Unsupported archive format: {target_entry['archiveFormat']}")

    archive_digest = sha256_file(archive_path)
    checksum_line = f"{archive_digest}  {archive_name}\n"
    (out_dir / f"{archive_name}.sha256").write_text(checksum_line, encoding="utf-8")

    if args.stage_docker:
        if target_entry["ociPlatform"] is None:
            raise ValueError(
                f"--stage-docker is only valid for OCI targets, not {target_entry['target']}"
            )
        stage_dir = Path(args.stage_docker).resolve()
        if stage_dir.exists():
            shutil.rmtree(stage_dir)
        stage_dir.mkdir(parents=True, exist_ok=True)
        staged_bin = stage_dir / BINARY_NAME
        staged_bin.write_bytes(binary_bytes)
        staged_bin.chmod(0o755)
        (stage_dir / "LICENSE").write_bytes(license_bytes)

    print(f"archive={archive_name}")
    print(f"archive_sha256={archive_digest}")
    print(f"binary_sha256={sha256_bytes(binary_bytes)}")
    print(f"binary_bytes={len(binary_bytes)}")
    print(f"hook_sha256={sha256_bytes(hook_bytes)}")
    print(f"hook_bytes={len(hook_bytes)}")
    return 0


def _require_sha256_digest(value: object, label: str) -> str:
    if not isinstance(value, str) or re.fullmatch(r"sha256:[0-9a-f]{64}", value) is None:
        raise ValueError(f"Invalid {label} digest: {value!r}")
    return value.split(":", 1)[1]


def _safe_tar_members(members: list[tarfile.TarInfo]) -> None:
    seen: set[str] = set()
    for member in members:
        name = member.name
        path = PurePosixPath(name)
        if not name or path.is_absolute() or ".." in path.parts or "\\" in name:
            raise ValueError(f"Unsafe archive member: {name}")
        canonical = str(path)
        if canonical in seen:
            raise ValueError(f"Duplicate archive member: {name}")
        seen.add(canonical)
        if not (member.isfile() or member.isdir()):
            raise ValueError(f"Archive contains a link or special file: {name}")


def _read_oci_blob(outer: tarfile.TarFile, by_name: dict[str, tarfile.TarInfo], digest_ref: object, label: str) -> tuple[str, bytes]:
    hex_digest = _require_sha256_digest(digest_ref, label)
    blob_path = f"blobs/sha256/{hex_digest}"
    member = by_name.get(blob_path)
    if member is None:
        raise ValueError(f"OCI {label} blob is missing: {blob_path}")
    data = outer.extractfile(member).read()
    if sha256_bytes(data) != hex_digest:
        raise ValueError(f"OCI {label} blob digest mismatch: {blob_path}")
    return hex_digest, data


def _resolve_single_platform_descriptor(descriptors: list, expected_os: str, expected_arch: str) -> dict:
    candidates = []
    for desc in descriptors:
        if not isinstance(desc, dict):
            continue
        platform = desc.get("platform") or {}
        if platform.get("os") == "unknown":
            continue
        if not platform or (
            platform.get("os") == expected_os and platform.get("architecture") == expected_arch
        ):
            candidates.append(desc)
    if len(candidates) != 1:
        raise ValueError(
            f"OCI archive must resolve to exactly one {expected_os}/{expected_arch} manifest, "
            f"found {len(candidates)}"
        )
    return candidates[0]


def _extract_single_platform_oci(oci_tar_path: Path, expected_os: str, expected_arch: str) -> tuple[dict, dict[str, bytes]]:
    """Read a single-platform `docker save` OCI tar and return (manifest_descriptor, blobs_by_hex)."""
    with tarfile.open(oci_tar_path, "r:*") as outer:
        members = outer.getmembers()
        _safe_tar_members(members)
        by_name = {
            str(PurePosixPath(member.name)): member
            for member in members
            if member.isfile()
        }
        if "index.json" not in by_name:
            raise ValueError(f"{oci_tar_path}: missing index.json")
        index = json.loads(outer.extractfile(by_name["index.json"]).read().decode("utf-8"))
        top_desc = _resolve_single_platform_descriptor(
            index.get("manifests", []), expected_os, expected_arch
        )
        manifest_hex, manifest_bytes = _read_oci_blob(
            outer, by_name, top_desc.get("digest"), "manifest"
        )
        parsed = json.loads(manifest_bytes.decode("utf-8"))
        desc_media = top_desc.get("mediaType")
        if "manifests" in parsed and "layers" not in parsed:
            inner_desc = _resolve_single_platform_descriptor(
                parsed.get("manifests", []), expected_os, expected_arch
            )
            manifest_hex, manifest_bytes = _read_oci_blob(
                outer, by_name, inner_desc.get("digest"), "image manifest"
            )
            parsed = json.loads(manifest_bytes.decode("utf-8"))
            desc_media = inner_desc.get("mediaType")

        blobs: dict[str, bytes] = {}

        cfg_desc = parsed.get("config") or {}
        cfg_hex, cfg_bytes = _read_oci_blob(outer, by_name, cfg_desc.get("digest"), "config")
        cfg = json.loads(cfg_bytes.decode("utf-8"))
        if cfg.get("os") != expected_os or cfg.get("architecture") != expected_arch:
            raise ValueError(
                f"{oci_tar_path}: config platform {cfg.get('os')}/{cfg.get('architecture')} "
                f"does not match expected {expected_os}/{expected_arch}"
            )
        blobs[cfg_hex] = cfg_bytes

        media_type = parsed.get("mediaType") or desc_media or OCI_MANIFEST_MEDIA_TYPE
        gzip_layer_media = (
            "application/vnd.docker.image.rootfs.diff.tar.gzip"
            if "docker.distribution.manifest" in media_type
            else "application/vnd.oci.image.layer.v1.tar+gzip"
        )
        layers = parsed.get("layers", [])
        if not isinstance(layers, list) or not layers:
            raise ValueError(f"{oci_tar_path}: image manifest contains no layers")
        normalized_layers = []
        rewrote_layer = False
        for layer_desc in layers:
            layer_hex, layer_bytes = _read_oci_blob(
                outer, by_name, layer_desc.get("digest"), "layer"
            )
            # Normalize uncompressed tar layers from `docker save` to deterministic gzip so the
            # merged OCI layout is registry-ready for `skopeo copy --all --preserve-digests`
            # (image config `rootfs.diff_ids` hashes the uncompressed tar and stays unchanged).
            if layer_bytes[:2] != b"\x1f\x8b":
                layer_bytes = gzip.compress(layer_bytes, mtime=0)
                layer_hex = sha256_bytes(layer_bytes)
                updated_desc = dict(layer_desc)
                updated_desc["mediaType"] = gzip_layer_media
                updated_desc["digest"] = f"sha256:{layer_hex}"
                updated_desc["size"] = len(layer_bytes)
                normalized_layers.append(updated_desc)
                rewrote_layer = True
            else:
                normalized_layers.append(layer_desc)
            blobs[layer_hex] = layer_bytes

        if rewrote_layer:
            updated_manifest = dict(parsed)
            updated_manifest["mediaType"] = media_type
            updated_manifest["layers"] = normalized_layers
            manifest_bytes = json.dumps(updated_manifest, separators=(",", ":")).encode("utf-8")
            manifest_hex = sha256_bytes(manifest_bytes)
        blobs[manifest_hex] = manifest_bytes

        descriptor = {
            "mediaType": media_type,
            "digest": f"sha256:{manifest_hex}",
            "size": len(manifest_bytes),
            "platform": {
                "os": expected_os,
                "architecture": expected_arch,
            },
        }
        return descriptor, blobs


def _verify_sha256_sidecar(file_path: Path, sidecar_path: Path) -> str:
    if not file_path.is_file() or file_path.is_symlink():
        raise ValueError(f"Missing release artifact: {file_path}")
    if not sidecar_path.is_file() or sidecar_path.is_symlink():
        raise ValueError(f"Missing checksum file: {sidecar_path}")
    actual = sha256_file(file_path)
    expected_line = f"{actual}  {file_path.name}\n"
    recorded = sidecar_path.read_text(encoding="utf-8")
    if recorded != expected_line:
        raise ValueError(f"Checksum mismatch for {file_path.name}: {sidecar_path}")
    return actual


def assemble(args: argparse.Namespace) -> int:
    """Assemble combined SHA256SUMS and merged two-platform OCI image index tarball."""
    root = Path(args.root).resolve()
    config, _ = umbel_targets.load_targets(root)
    version = args.version or read_crate_version(root)
    parse_semver(version)

    in_dir = Path(args.input_dir).resolve()
    out_dir = Path(args.output_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    mtime = int(args.source_date_epoch)

    enabled = umbel_targets.enabled_targets(config)
    sums_lines: list[str] = []
    archive_names: list[str] = []

    for entry in enabled:
        arch_name = umbel_targets.archive_filename(config, entry, version)
        src_archive = in_dir / arch_name
        src_sha = in_dir / f"{arch_name}.sha256"
        digest_hex = _verify_sha256_sidecar(src_archive, src_sha)
        if in_dir != out_dir:
            shutil.copy2(src_archive, out_dir / arch_name)
            shutil.copy2(src_sha, out_dir / f"{arch_name}.sha256")
        sums_lines.append(f"{digest_hex}  {arch_name}\n")
        archive_names.append(arch_name)

    (out_dir / "SHA256SUMS").write_text("".join(sums_lines), encoding="utf-8")

    oci_targets = umbel_targets.enabled_oci_targets(config)
    platform_descriptors: list[dict] = []
    all_blobs: dict[str, bytes] = {}
    for entry in oci_targets:
        oci = entry["ociPlatform"]
        platform_tar_name = umbel_targets.oci_platform_tar_filename(config, oci, version)
        platform_tar = in_dir / platform_tar_name
        platform_sha = in_dir / f"{platform_tar_name}.sha256"
        _verify_sha256_sidecar(platform_tar, platform_sha)
        descriptor, blobs = _extract_single_platform_oci(
            platform_tar, oci["os"], oci["architecture"]
        )
        platform_descriptors.append(descriptor)
        for blob_hex, blob_bytes in blobs.items():
            if blob_hex in all_blobs and all_blobs[blob_hex] != blob_bytes:
                raise ValueError(f"Conflicting OCI blob content for sha256:{blob_hex}")
            all_blobs[blob_hex] = blob_bytes

    merged_index_obj = {
        "schemaVersion": 2,
        "mediaType": OCI_INDEX_MEDIA_TYPE,
        "manifests": platform_descriptors,
    }
    merged_index_bytes = json.dumps(merged_index_obj, separators=(",", ":")).encode("utf-8")
    merged_index_hex = sha256_bytes(merged_index_bytes)
    all_blobs[merged_index_hex] = merged_index_bytes

    top_index_obj = {
        "schemaVersion": 2,
        "mediaType": OCI_INDEX_MEDIA_TYPE,
        "manifests": [
            {
                "mediaType": OCI_INDEX_MEDIA_TYPE,
                "digest": f"sha256:{merged_index_hex}",
                "size": len(merged_index_bytes),
                "annotations": {
                    "org.opencontainers.image.ref.name": version,
                },
            }
        ],
    }
    top_index_bytes = json.dumps(top_index_obj, separators=(",", ":")).encode("utf-8")
    oci_layout_bytes = json.dumps({"imageLayoutVersion": "1.0.0"}, separators=(",", ":")).encode("utf-8")

    oci_index_name = umbel_targets.oci_index_tar_filename(config, version)
    oci_index_path = out_dir / oci_index_name

    def add_bytes(tar: tarfile.TarFile, member_name: str, data: bytes) -> None:
        info = tarfile.TarInfo(member_name)
        info.size = len(data)
        info.mode = 0o644
        info.mtime = mtime
        info.uid = 0
        info.gid = 0
        info.uname = ""
        info.gname = ""
        tar.addfile(info, io.BytesIO(data))

    def add_dir(tar: tarfile.TarFile, member_name: str) -> None:
        info = tarfile.TarInfo(member_name)
        info.type = tarfile.DIRTYPE
        info.mode = 0o755
        info.mtime = mtime
        info.uid = 0
        info.gid = 0
        info.uname = ""
        info.gname = ""
        tar.addfile(info)

    with tarfile.open(oci_index_path, "w") as tar:
        add_bytes(tar, "oci-layout", oci_layout_bytes)
        add_bytes(tar, "index.json", top_index_bytes)
        add_dir(tar, "blobs")
        add_dir(tar, "blobs/sha256")
        for blob_hex in sorted(all_blobs):
            add_bytes(tar, f"blobs/sha256/{blob_hex}", all_blobs[blob_hex])

    oci_index_tar_sha = sha256_file(oci_index_path)
    (out_dir / f"{oci_index_name}.sha256").write_text(
        f"{oci_index_tar_sha}  {oci_index_name}\n", encoding="utf-8"
    )

    print(f"oci_index_tar={oci_index_name}")
    print(f"oci_index_tar_sha256={oci_index_tar_sha}")
    print(f"oci_index_digest=sha256:{merged_index_hex}")
    print(f"archives={','.join(archive_names)}")
    return 0


def should_advance_preview(args: argparse.Namespace) -> int:
    candidate = args.version
    if not is_preview_semver(candidate):
        raise ValueError(
            f"Rolling :preview candidate must be X.Y.Z-preview.N, got {candidate}"
        )
    raw_tags = [line.strip() for line in sys.stdin.read().splitlines() if line.strip()]
    if args.existing:
        raw_tags.extend(tag.strip() for tag in args.existing.split(",") if tag.strip())
    valid_others = []
    for tag in raw_tags:
        if tag == candidate:
            continue
        try:
            parse_semver(tag)
        except ValueError:
            # Ignore non-SemVer or malformed historical tags rather than crashing.
            continue
        valid_others.append(tag)
    # Candidate must strictly exceed every other valid SemVer tag (preview or stable).
    advance = all(semver_gt(candidate, other) for other in valid_others)
    print("true" if advance else "false")
    return 0


def should_advance_latest(args: argparse.Namespace) -> int:
    candidate = args.version
    _, pre = parse_semver(candidate)
    if pre or "-" in candidate:
        raise ValueError(
            f"Rolling :latest candidate must be a non-prerelease SemVer (no '-'), got {candidate}"
        )
    raw_tags = [line.strip() for line in sys.stdin.read().splitlines() if line.strip()]
    if args.existing:
        raw_tags.extend(tag.strip() for tag in args.existing.split(",") if tag.strip())
    stable_others = []
    for tag in raw_tags:
        if tag == candidate:
            continue
        try:
            _, other_pre = parse_semver(tag)
        except ValueError:
            continue
        if other_pre or "-" in tag:
            continue
        stable_others.append(tag)
    advance = all(semver_gt(candidate, other) for other in stable_others)
    print("true" if advance else "false")
    return 0


def bundle(args: argparse.Namespace) -> int:
    """Build deterministic umbel-<version>.mcpb desktop bundle from assembled release archives (section 4.4)."""
    root = Path(args.root).resolve()
    version = args.version or read_crate_version(root)
    parse_semver(version)
    bundle_name, bundle_sha, platforms = umbel_bundle.build_bundle(
        root=root,
        version=version,
        input_dir=Path(args.input_dir).resolve(),
        output_dir=Path(args.output_dir).resolve(),
        mtime=int(args.source_date_epoch),
        write_zip_fn=_write_zip,
    )
    print(f"bundle={bundle_name}")
    print(f"bundle_sha256={bundle_sha}")
    print(f"platforms={','.join(platforms)}")
    return 0


def bundle_inspect(args: argparse.Namespace) -> int:
    """Validate umbel-<version>.mcpb against vendored MCPB 0.3 schema and Umbel target table (section 4.4)."""
    root = Path(args.root).resolve()
    version = args.version or read_crate_version(root)
    parse_semver(version)
    report = umbel_bundle.inspect_bundle(
        root=root,
        version=version,
        bundle_path=Path(args.bundle).resolve(),
        archives_dir=Path(args.archives_dir).resolve() if args.archives_dir else None,
        require_sidecar=bool(args.require_sidecar),
    )
    print(json.dumps(report))
    return 0


def check_server_json(args: argparse.Namespace) -> int:
    """Validate endpoints/umbel/first-party/server.json against vendored 2025-12-11 schema and repo metadata."""
    root = Path(args.root).resolve()
    report = umbel_bundle.validate_server_json(
        root=root,
        crate_version=read_crate_version(root),
        explicit_version=args.version,
        parse_semver_fn=parse_semver,
        require_non_prerelease=bool(args.require_non_prerelease),
        dry_run=bool(args.dry_run),
    )
    print(json.dumps(report))
    return 0


def _version_list(config_rs: str, name: str, current: str) -> list[int] | None:
    found = re.search(rf"pub const {name}:\s*&\[u32\]\s*=\s*&\[([^\]]*)\];", config_rs)
    if not found:
        return None
    items = [item.strip() for item in found.group(1).split(",") if item.strip()]
    return [int(current) if item == "CONFIG_VERSION" else int(item) for item in items]


def _readable(nums: list[int]) -> str:
    if len(nums) > 1 and nums == list(range(nums[0], nums[-1] + 1)):
        return f"{nums[0]}..={nums[-1]}"
    return ", ".join(str(n) for n in nums)


def read_config_versions(root: Path) -> tuple[str, str, str]:
    """The configuration version the host writes, the versions it reads, and the retired
    versions `workspace migrate` moves to it (empty before the collapse, phase 7 section 1)."""
    source = "endpoints/umbel/src/workspace/config_version.rs"
    config_rs = (root / source).read_text(encoding="utf-8")
    current = re.search(r"pub const CONFIG_VERSION:\s*u32\s*=\s*(\d+);", config_rs)
    if not current:
        raise ValueError(f"Could not read CONFIG_VERSION from {source}")
    nums = _version_list(config_rs, "CONFIG_VERSIONS", current.group(1))
    if nums is None:
        raise ValueError(f"Could not read CONFIG_VERSIONS from {source}")
    if not nums:
        raise ValueError("CONFIG_VERSIONS is empty")
    retired = _version_list(config_rs, "RETIRED_CONFIG_VERSIONS", current.group(1)) or []
    return current.group(1), _readable(nums), _readable(retired) if retired else ""


def read_store_schema_versions(root: Path) -> list[tuple[str, str]]:
    out = []
    for label, rel_path, const_name in STORE_SCHEMA_SOURCES:
        text = (root / rel_path).read_text(encoding="utf-8")
        match = re.search(
            rf"const\s+{re.escape(const_name)}:\s*(?:u32|i64|usize)\s*=\s*(\d+);",
            text,
        )
        if not match:
            raise ValueError(f"Could not read {const_name} from {rel_path}")
        out.append((label, match.group(1)))
    return out


def _parse_checksums_file(path: Path) -> dict[str, str]:
    result: dict[str, str] = {}
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        if not raw_line.strip():
            continue
        match = re.fullmatch(r"([0-9a-f]{64})  (\S+)", raw_line)
        if not match:
            raise ValueError(f"Malformed SHA256SUMS line: {raw_line!r}")
        digest_hex, filename = match.group(1), match.group(2)
        if filename in result:
            raise ValueError(f"Duplicate SHA256SUMS entry: {filename}")
        result[filename] = digest_hex
    return result


def render_notes(args: argparse.Namespace) -> int:
    root = Path(args.root).resolve()
    config, _ = umbel_targets.load_targets(root)
    version = args.version
    parse_semver(version)
    commit = args.commit
    if not re.fullmatch(r"[0-9a-f]{40}", commit):
        raise ValueError(f"Invalid 40-hex Git commit SHA: {commit}")
    image_digest = args.image_digest
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", image_digest):
        raise ValueError(f"Invalid OCI image digest: {image_digest}")

    checksums = _parse_checksums_file(Path(args.checksums))
    enabled = umbel_targets.enabled_targets(config)
    expected_archives = {
        umbel_targets.archive_filename(config, entry, version): entry
        for entry in enabled
    }
    if set(checksums.keys()) != set(expected_archives.keys()):
        raise ValueError(
            f"SHA256SUMS entries ({sorted(checksums.keys())}) do not match enabled targets "
            f"({sorted(expected_archives.keys())})"
        )

    sizes_by_target: dict[str, dict] = {}
    if args.sizes:
        raw_sizes = json.loads(Path(args.sizes).read_text(encoding="utf-8"))
        if isinstance(raw_sizes, dict):
            sizes_by_target = raw_sizes

    image_repo = config["image"]["repository"]
    oci_platforms = ", ".join(
        f"`{umbel_targets.oci_platform_key(entry['ociPlatform'])}`"
        for entry in umbel_targets.enabled_oci_targets(config)
    )
    disabled_targets = [entry["target"] for entry in config["targets"] if not entry["enabled"]]
    disabled_note = (
        f"\n- **Omitted platforms:** {', '.join(f'`{t}`' for t in disabled_targets)} "
        "(gated on phase 7 section 3.4 readiness)."
        if disabled_targets
        else ""
    )

    archive_rows = []
    for entry in enabled:
        arch_name = umbel_targets.archive_filename(config, entry, version)
        digest_hex = checksums[arch_name]
        size_info = sizes_by_target.get(entry["target"])
        size_cell = ""
        if isinstance(size_info, dict) and "first_party_bytes" in size_info:
            fp_mb = size_info["first_party_bytes"] / (1024 * 1024)
            hook_kb = size_info.get("hook_bytes", 0) / 1024
            size_cell = f" (`umbel-first-party`: {fp_mb:.1f} MiB, `umbel-hook`: {hook_kb:.0f} KiB)"
        archive_rows.append(
            f"| `{entry['target']}` | `{arch_name}` | `{digest_hex}` | {entry.get('notes', '')}{size_cell} |"
        )
    archive_table = (
        "| Target | Archive | SHA-256 | Notes |\n"
        "| --- | --- | --- | --- |\n"
        + "\n".join(archive_rows)
    )
    first_archive = umbel_targets.archive_filename(config, enabled[0], version)

    config_version, config_readable, config_retired = read_config_versions(root)
    schemas = read_store_schema_versions(root)
    schema_list = ", ".join(f"`{label}` v{ver}" for label, ver in schemas)
    config_migration = ""
    if config_retired:
        config_migration = (
            f"\n- **Migrating an earlier workspace:** this release no longer opens configuration "
            f"versions `{config_retired}`; it refuses them with `WORKSPACE_MIGRATION_REQUIRED`. Run "
            f"`{BINARY_NAME} --workspace <dir> workspace migrate backup=<new-dir>` once, with every "
            f"server stopped: it takes `workspace backup` into `<new-dir>` and keeps the old "
            f"`umbel.toml` there, then moves `umbel.toml` to version {config_version}. A downgrade "
            f"needs that backup. A plugin directory's manifest of version 1 to 8 is upgraded by its "
            f"author with `{BINARY_NAME} plugin manifest-upgrade path=<dir> write=true`."
        )

    security_block = ""
    if args.security_advisory:
        security_block = (
            f"## [Security]\n\n"
            f"This release addresses security advisory {args.security_advisory}. "
            f"Review the advisory for affected preview versions and required operator actions.\n\n"
        )

    changes_block = ""
    if args.changes_file:
        changes_text = Path(args.changes_file).read_text(encoding="utf-8").strip()
        if changes_text:
            changes_block = f"## Changes in {version}\n\n{changes_text}\n\n"
    else:
        changes_block = (
            f"## Changes in {version}\n\n"
            "- Release archives are named `umbel-<version>-<target>` (replacing `umbel-first-party-...`) and ship both `umbel-first-party` and `umbel-hook`.\n"
            "- `umbel-first-party` enables the WebAssembly `component` (wasmtime) and `mounted` loaders, plus `store-postgres` on Linux and macOS (omitted on Windows).\n"
            "- Container image is a two-platform OCI index (`linux/amd64`, `linux/arm64`) with `io.modelcontextprotocol.server.name` label and `EXPOSE 7410`.\n\n"
        )

    _, version_pre = parse_semver(version)
    is_preview = bool(version_pre) or ("-" in version)
    release_kind = "preview release" if is_preview else "release"
    downgrade_heading = (
        "## Preview and downgrade notice (D234 F2)"
        if is_preview
        else "## Upgrade and downgrade notice (D234 F2)"
    )
    downgrade_body = (
        "This is a **preview release** (phase 7 distribution). Moving forward across previews is supported from a backup/migrator copy; downgrading across a store or shape migration requires restoring your pre-upgrade backup."
        if is_preview
        else "This release follows `beta` compatibility: breaking changes come only in a new minor version before `1.0`. Downgrading across a store or shape migration requires restoring your pre-upgrade backup."
    )

    notes = f"""{security_block}## Release identity and verification

- **Version:** `{version}` ({release_kind}; tag `umbel-v{version}`)
- **Git commit (`main`):** `{commit}`
- **Container image index ({oci_platforms}):** `{image_repo}@{image_digest}` (`{image_repo}:{version}`){disabled_note}

### Release archives

{archive_table}

### Verify before running

```sh
sha256sum -c SHA256SUMS
gh attestation verify {first_archive} \\
  --repo lushly-dev/afd \\
  --signer-workflow {WORKFLOW_SIGNER} \\
  --source-ref "refs/tags/umbel-v{version}"

gh attestation verify oci://{image_repo}@{image_digest} \\
  --repo lushly-dev/afd \\
  --signer-workflow {WORKFLOW_SIGNER} \\
  --source-ref "refs/tags/umbel-v{version}"
docker pull {image_repo}@{image_digest}
```

## Configuration and store versions

- **Configuration version:** writes `config_version = {config_version}`; reads `{config_readable}` (`endpoints/umbel/src/workspace/config_version.rs`, re-exported from `endpoints/umbel/src/versions.rs`).{config_migration}
- **Embedded store schema versions:** {schema_list}.

## Before upgrading (D214 backup and automatic pre-migration copy)

1. Stop all running `umbel-first-party serve` processes so no writer holds the embedded store.
2. Back up the workspace **and** copy its key files separately (`workspace backup` excludes key files and records only the SHA-256 of `umbel.toml`):
   ```sh
   umbel-first-party --workspace <dir> workspace backup path=backups/pre-upgrade-{version}
   ```
   Also copy `umbel.toml`, `state/keys/`, and every space's `state/spaces/<space>/store/memory.keys` (the paths listed in `manifest.json`'s `keys` array).
3. **Automatic pre-migration copy (D214):** Before migrating an embedded SQLite store at open (`store.sqlite3`, `person.sqlite3`, `memory.sqlite3`), the host runs `VACUUM INTO` to `<file>.v<old>.pre-migration` (mode `0600`, or `<file>.v<old>.<n>.pre-migration` if an earlier copy exists) under the write lock and refuses to open if the copy fails. Pre-migration copies are never deleted by the host.

{downgrade_heading}

{downgrade_body}

{changes_block}"""
    if args.output:
        Path(args.output).write_text(notes, encoding="utf-8")
    else:
        sys.stdout.write(notes)
    return 0


class _StripAuthRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        redirected = super().redirect_request(req, fp, code, msg, headers, newurl)
        if redirected is not None and (
            urllib.parse.urlsplit(newurl).netloc != urllib.parse.urlsplit(req.full_url).netloc
        ):
            redirected.remove_header("Authorization")
        return redirected


_HTTP_OPENER = urllib.request.build_opener(_StripAuthRedirect)


def parse_bearer_challenge(header: str | None) -> dict[str, str] | None:
    if not header:
        return None
    stripped = header.strip()
    if not stripped.lower().startswith("bearer "):
        return None
    params = dict(re.findall(r'([A-Za-z0-9_-]+)="([^"]*)"', stripped[7:]))
    return params if "realm" in params else None


def ghcr_bearer_token(
    token_url: str,
    user: str,
    token: str,
    *,
    service: str | None = None,
    scope: str | None = None,
) -> str:
    parsed = urllib.parse.urlsplit(token_url)
    query = dict(urllib.parse.parse_qsl(parsed.query, keep_blank_values=True))
    if service and "service" not in query:
        query["service"] = service
    if scope and "scope" not in query:
        query["scope"] = scope
    url = urllib.parse.urlunsplit(
        (parsed.scheme, parsed.netloc, parsed.path, urllib.parse.urlencode(query), parsed.fragment)
    )
    headers = {"User-Agent": "lushly-dev/afd publish-umbel.yml"}
    if token:
        basic = base64.b64encode(f"{user}:{token}".encode("utf-8")).decode("ascii")
        headers["Authorization"] = f"Basic {basic}"
    req = urllib.request.Request(url, headers=headers)
    try:
        with _HTTP_OPENER.open(req, timeout=20) as resp:
            if resp.status != 200:
                raise ValueError(f"GHCR token endpoint returned HTTP {resp.status}")
            payload = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as err:
        detail = err.read().decode("utf-8", errors="replace").strip()
        raise ValueError(
            f"GHCR token endpoint returned HTTP {err.code} (fail closed; check package access/first-push permissions): {detail}"
        ) from err
    if not isinstance(payload, dict):
        raise ValueError("GHCR token endpoint returned non-object JSON")
    bearer = payload.get("token")
    if not isinstance(bearer, str) or not bearer:
        raise ValueError("GHCR token endpoint returned no token")
    return bearer


def fetch_manifest(registry_base: str, repo: str, reference: str, bearer: str):
    url = f"{registry_base.rstrip('/')}/v2/{repo}/manifests/{urllib.parse.quote(reference, safe=':')}"
    headers = {
        "Accept": MANIFEST_ACCEPT,
        "User-Agent": "lushly-dev/afd publish-umbel.yml",
    }
    if bearer:
        headers["Authorization"] = f"Bearer {bearer}"
    req = urllib.request.Request(url, headers=headers)
    try:
        with _HTTP_OPENER.open(req, timeout=20) as resp:
            raw = resp.read()
            return resp.status, raw, resp.headers.get("Docker-Content-Digest"), None
    except urllib.error.HTTPError as err:
        return err.code, err.read(), None, err.headers.get("WWW-Authenticate")


def _extract_config_digest(obj: object) -> str | None:
    if not isinstance(obj, dict):
        return None
    cfg = obj.get("config")
    if not isinstance(cfg, dict):
        return None
    digest = cfg.get("digest")
    return digest if isinstance(digest, str) else None


def ghcr_inspect(args: argparse.Namespace) -> int:
    token = os.environ.get(args.token_env, "") if args.token_env else ""
    user = args.user or "x-access-token"
    bearer = ""
    if args.token_url == "":
        bearer = token
    elif args.token_url:
        host = urllib.parse.urlparse(args.registry_base).netloc
        bearer = ghcr_bearer_token(
            args.token_url,
            user,
            token,
            service=host,
            scope=f"repository:{args.repo}:pull",
        )

    status, raw, header_digest, www_auth = fetch_manifest(
        args.registry_base, args.repo, args.tag, bearer
    )
    if status == 401 and args.token_url is None:
        challenge = parse_bearer_challenge(www_auth)
        if challenge is None:
            raise ValueError(
                f"GHCR manifest lookup for {args.repo}:{args.tag} returned HTTP 401 without a Bearer challenge"
            )
        bearer = ghcr_bearer_token(
            challenge["realm"],
            user,
            token,
            service=challenge.get("service"),
            scope=challenge.get("scope") or f"repository:{args.repo}:pull",
        )
        status, raw, header_digest, _ = fetch_manifest(
            args.registry_base, args.repo, args.tag, bearer
        )

    if status == 404:
        print(json.dumps({"status": "absent"}))
        return 0
    if status != 200:
        raise ValueError(f"GHCR manifest lookup for {args.repo}:{args.tag} returned HTTP {status}")

    computed_digest = f"sha256:{sha256_bytes(raw)}"
    if header_digest and header_digest != computed_digest:
        raise ValueError(
            f"GHCR Docker-Content-Digest ({header_digest}) disagrees with raw manifest digest ({computed_digest})"
        )
    digest_value = header_digest or computed_digest
    manifest = json.loads(raw.decode("utf-8"))
    if not isinstance(manifest, dict):
        raise ValueError(f"GHCR manifest for {args.repo}:{args.tag} is not a JSON object")

    expected_platforms: list[str] | None = None
    if args.platforms:
        expected_platforms = [p.strip() for p in args.platforms.split(",") if p.strip()]
        if not expected_platforms:
            raise ValueError("--platforms must list at least one os/arch platform")

    config_digest = _extract_config_digest(manifest)
    if expected_platforms is not None or (not config_digest and "manifests" in manifest):
        entries = manifest.get("manifests")
        if not isinstance(entries, list):
            raise ValueError(f"GHCR index for {args.repo}:{args.tag} has non-list manifests field")
        by_platform: dict[str, dict] = {}
        for entry in entries:
            if not isinstance(entry, dict):
                raise ValueError(f"GHCR index for {args.repo}:{args.tag} has non-object descriptor")
            platform = entry.get("platform")
            if not isinstance(platform, dict):
                raise ValueError(f"GHCR index for {args.repo}:{args.tag} descriptor is missing platform")
            if platform.get("os") == "unknown":
                continue
            p_os = platform.get("os")
            p_arch = platform.get("architecture")
            if not isinstance(p_os, str) or not p_os or not isinstance(p_arch, str) or not p_arch:
                raise ValueError(f"GHCR index for {args.repo}:{args.tag} has invalid platform {platform!r}")
            key = f"{p_os}/{p_arch}"
            if key in by_platform:
                raise ValueError(f"GHCR index for {args.repo}:{args.tag} has duplicate platform {key}")
            by_platform[key] = entry

        if expected_platforms is not None:
            if set(by_platform.keys()) != set(expected_platforms):
                raise ValueError(
                    f"GHCR index for {args.repo}:{args.tag} platforms {sorted(by_platform.keys())} "
                    f"do not match expected {sorted(expected_platforms)}"
                )
        elif not by_platform:
            raise ValueError(f"GHCR index for {args.repo}:{args.tag} has no platform manifests")

        config_digests: dict[str, str] = {}
        for key in sorted(by_platform):
            child_digest = by_platform[key].get("digest")
            if not isinstance(child_digest, str) or not re.fullmatch(r"sha256:[0-9a-f]{64}", child_digest):
                raise ValueError(
                    f"GHCR index child manifest for {args.repo}:{args.tag} ({key}) has invalid digest: {child_digest!r}"
                )
            child_status, child_raw, child_header_digest, _ = fetch_manifest(
                args.registry_base, args.repo, child_digest, bearer
            )
            if child_status != 200:
                raise ValueError(f"GHCR child manifest lookup ({key}) returned HTTP {child_status}")
            child_computed = f"sha256:{sha256_bytes(child_raw)}"
            if child_computed != child_digest:
                raise ValueError(
                    f"GHCR child manifest bytes digest ({child_computed}) disagrees with index digest ({child_digest})"
                )
            if child_header_digest and child_header_digest != child_computed:
                raise ValueError(
                    f"GHCR child Docker-Content-Digest ({child_header_digest}) disagrees with raw digest ({child_computed})"
                )
            child_manifest = json.loads(child_raw.decode("utf-8"))
            child_cfg = _extract_config_digest(child_manifest)
            if not isinstance(child_cfg, str) or not re.fullmatch(r"sha256:[0-9a-f]{64}", child_cfg):
                raise ValueError(
                    f"GHCR child manifest for {args.repo}:{args.tag} ({key}) has invalid config.digest: {child_cfg!r}"
                )
            config_digests[key] = child_cfg

        out: dict[str, object] = {
            "status": "present",
            "digest": digest_value,
            "configDigests": config_digests,
        }
        if expected_platforms is None and "linux/amd64" in config_digests:
            out["configDigest"] = config_digests["linux/amd64"]
        print(json.dumps(out))
        return 0

    if not isinstance(config_digest, str) or not re.fullmatch(r"sha256:[0-9a-f]{64}", config_digest):
        raise ValueError(f"GHCR manifest for {args.repo}:{args.tag} has invalid config.digest: {config_digest!r}")
    print(json.dumps({"status": "present", "digest": digest_value, "configDigest": config_digest}))
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)

    p_matrix = sub.add_parser("matrix", help="Emit GitHub Actions build/smoke matrices from umbel-targets.json")
    p_matrix.add_argument("--root", default=".")
    p_matrix.add_argument("--only", choices=("build", "smoke"))
    p_matrix.set_defaults(func=emit_matrix)

    p_pack = sub.add_parser("pack", help="Pack one target archive, checksum, and optional Docker context")
    p_pack.add_argument("--root", default=".")
    p_pack.add_argument("--target", required=True)
    p_pack.add_argument("--binary", required=True)
    p_pack.add_argument("--hook-binary", required=True)
    p_pack.add_argument("--version")
    p_pack.add_argument("--output-dir", required=True)
    p_pack.add_argument("--stage-docker")
    p_pack.add_argument("--source-date-epoch", default=os.environ.get("SOURCE_DATE_EPOCH", "0"))
    p_pack.set_defaults(func=pack)

    p_assemble = sub.add_parser(
        "assemble",
        help="Combine per-target archives into SHA256SUMS and merge per-platform OCI tars into a multi-platform index",
    )
    p_assemble.add_argument("--root", default=".")
    p_assemble.add_argument("--version")
    p_assemble.add_argument("--input-dir", required=True)
    p_assemble.add_argument("--output-dir", required=True)
    p_assemble.add_argument("--source-date-epoch", default=os.environ.get("SOURCE_DATE_EPOCH", "0"))
    p_assemble.set_defaults(func=assemble)

    p_adv = sub.add_parser("should-advance-preview", help="Check if preview candidate strictly exceeds existing tags")
    p_adv.add_argument("--version", required=True)
    p_adv.add_argument("--existing", default="")
    p_adv.set_defaults(func=should_advance_preview)

    p_adv_latest = sub.add_parser(
        "should-advance-latest",
        help="Check if non-prerelease candidate strictly exceeds existing non-prerelease tags",
    )
    p_adv_latest.add_argument("--version", required=True)
    p_adv_latest.add_argument("--existing", default="")
    p_adv_latest.set_defaults(func=should_advance_latest)

    p_bundle = sub.add_parser(
        "bundle",
        help="Build deterministic umbel-<version>.mcpb desktop bundle from assembled archives",
    )
    p_bundle.add_argument("--root", default=".")
    p_bundle.add_argument("--version")
    p_bundle.add_argument("--input-dir", required=True)
    p_bundle.add_argument("--output-dir", required=True)
    p_bundle.add_argument("--source-date-epoch", default=os.environ.get("SOURCE_DATE_EPOCH", "0"))
    p_bundle.set_defaults(func=bundle)

    p_bundle_inspect = sub.add_parser(
        "bundle-inspect",
        help="Validate umbel-<version>.mcpb against vendored MCPB 0.3 schema and target archives",
    )
    p_bundle_inspect.add_argument("--root", default=".")
    p_bundle_inspect.add_argument("--version")
    p_bundle_inspect.add_argument("--bundle", required=True)
    p_bundle_inspect.add_argument("--archives-dir")
    p_bundle_inspect.add_argument("--require-sidecar", action="store_true")
    p_bundle_inspect.set_defaults(func=bundle_inspect)

    p_server_json = sub.add_parser(
        "check-server-json",
        help="Validate endpoints/umbel/first-party/server.json against vendored 2025-12-11 schema and repo metadata",
    )
    p_server_json.add_argument("--root", default=".")
    p_server_json.add_argument("--version")
    p_server_json.add_argument("--require-non-prerelease", action="store_true")
    p_server_json.add_argument("--dry-run", action="store_true")
    p_server_json.set_defaults(func=check_server_json)

    p_notes = sub.add_parser("release-notes", help="Render multi-platform structured GitHub Release notes")
    p_notes.add_argument("--root", default=".")
    p_notes.add_argument("--version", required=True)
    p_notes.add_argument("--commit", required=True)
    p_notes.add_argument("--checksums", required=True)
    p_notes.add_argument("--image-digest", required=True)
    p_notes.add_argument("--sizes")
    p_notes.add_argument("--security-advisory")
    p_notes.add_argument("--changes-file")
    p_notes.add_argument("--output")
    p_notes.set_defaults(func=render_notes)

    p_ghcr = sub.add_parser("ghcr-inspect", help="Fail-closed GHCR v2 manifest/index lookup (200 present, 404 absent)")
    p_ghcr.add_argument("--repo", required=True)
    p_ghcr.add_argument("--tag", required=True)
    p_ghcr.add_argument("--platforms")
    p_ghcr.add_argument("--registry-base", default="https://ghcr.io")
    p_ghcr.add_argument("--token-url", default=None)
    p_ghcr.add_argument("--user", default="x-access-token")
    p_ghcr.add_argument("--token-env", default="GH_TOKEN")
    p_ghcr.set_defaults(func=ghcr_inspect)

    args = parser.parse_args()
    try:
        return args.func(args)
    except (ValueError, OSError, urllib.error.URLError, json.JSONDecodeError, tarfile.TarError, zipfile.BadZipFile) as error:
        print(f"pack-umbel-release: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
