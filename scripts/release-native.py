#!/usr/bin/env python3
"""Fail closed at native publishing boundaries; no authentication or upload occurs here.

Requires Python 3.11+ for stdlib TOML parsing. Receipts describe local inspection,
not registry publication or proof of the bytes uploaded by Cargo's repackaging.
"""

import argparse
from email.parser import BytesParser
import hashlib
import io
import json
from pathlib import Path, PurePosixPath, PureWindowsPath
import re
import struct
import subprocess
import sys
import tarfile
import tomllib
import zipfile
import zlib

sys.path.insert(0, str(Path(__file__).resolve().parent / "release"))
import umbel_targets  # noqa: E402


TRACKS = {
    "afd-python": {
        "name": "afd",
        "route": "pypi-tag",
        "prefix": "python-v",
        "registry": "pypi",
        "format": "python",
        "manifest": "python/pyproject.toml",
        "section": "project",
    },
    "afd-rust": {
        "name": "afd",
        "route": "crates-tag",
        "prefix": "rust-v",
        "registry": "crates",
        "format": "rust",
        "manifest": "packages/rust/Cargo.toml",
        "section": "package",
    },
    "botcore": {
        "name": "lushly-botcore",
        "route": "pypi-botcore",
        "prefix": "botcore-v",
        "registry": "pypi",
        "format": "python",
        "manifest": "endpoints/botcore/pyproject.toml",
        "section": "project",
    },
    "umbel-first-party": {
        "name": "umbel-first-party",
        "route": "github-release-oci",
        "prefix": "umbel-v",
        "registry": "github-release-oci",
        "format": "rust",
        "manifest": "endpoints/umbel/first-party/Cargo.toml",
        "section": "package",
    },
    "umbel-store": {
        "name": "umbel-store",
        "route": "crates-tag",
        "prefix": "umbel-store-v",
        "registry": "crates",
        "format": "rust",
        "manifest": "endpoints/umbel/store/Cargo.toml",
        "section": "package",
    },
    "umbel-sdk": {
        "name": "umbel-sdk",
        "route": "crates-tag",
        "prefix": "umbel-sdk-v",
        "registry": "crates",
        "format": "rust",
        "manifest": "endpoints/umbel/sdk/Cargo.toml",
        "section": "package",
    },
}
AUTHORITY = "github: lushly-dev/afd"
# A release tag publishes only a commit that `main` already contains.
MAIN_REF = "refs/remotes/origin/main"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def git(root, *args):
    return subprocess.run(
        ["git", "-C", str(root), *args], check=True, capture_output=True
    ).stdout


def require_on_main(root, commit):
    """Refuse a commit that MAIN_REF does not contain; a missing or shallow history fails closed."""
    present = subprocess.run(["git", "-C", str(root), "rev-parse", "--verify", "--quiet",
                              f"{MAIN_REF}^{{commit}}"], capture_output=True)
    require(present.returncode == 0,
            f"{MAIN_REF} is missing; check out with fetch-depth: 0 so the guard can read main")
    require(git(root, "rev-parse", "--is-shallow-repository").decode().strip() == "false",
            "Checkout is shallow; check out with fetch-depth: 0 so the guard can read main")
    result = subprocess.run(["git", "-C", str(root), "merge-base", "--is-ancestor", commit, MAIN_REF],
                            capture_output=True)
    require(result.returncode in (0, 1), f"Cannot compare the tag with main: {result.stderr.decode().strip()}")
    require(result.returncode == 0, "Release tag source is not on main")


def tracked_bytes(root, file):
    return git(root, "show", f"HEAD:{file}")


def normalize_name(name):
    return re.sub(r"[-_.]+", "-", name).lower()


def artifact_stem(name):
    """Wheel and sdist file names use the PEP 427/625 stem; metadata keeps the project name."""
    return re.sub(r"[-_.]+", "_", name).lower()


def semver_parts(version):
    """Parse the inventory's SemVer versions without a Node runtime dependency."""
    require(isinstance(version, str), "Release version must be a SemVer string")
    number = r"(0|[1-9][0-9]*)"
    match = re.fullmatch(
        rf"{number}\.{number}\.{number}"
        r"(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?"
        r"(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?", version,
    )
    require(match is not None, f"Unsupported release SemVer: {version}")
    core = tuple(int(match[index]) for index in (1, 2, 3))
    require(all(value <= 9007199254740991 for value in core),
            f"Unsupported release SemVer: {version}")
    prerelease = match[4].split(".") if match[4] else []
    require(all(not value.isdigit() or value == "0" or not value.startswith("0")
                for value in prerelease), f"Unsupported release SemVer: {version}")
    return core, prerelease


def version_less_than(version, baseline):
    core, prerelease = semver_parts(version)
    baseline_core, baseline_prerelease = semver_parts(baseline)
    if core != baseline_core:
        return core < baseline_core
    if not prerelease or not baseline_prerelease:
        return bool(prerelease) and not baseline_prerelease
    for left, right in zip(prerelease, baseline_prerelease):
        if left != right:
            left_key = (0, int(left)) if left.isdigit() else (1, left)
            right_key = (0, int(right)) if right.isdigit() else (1, right)
            return left_key < right_key
    return len(prerelease) < len(baseline_prerelease)


def assert_metadata(data, name, version):
    metadata = BytesParser().parsebytes(data)
    require(metadata.get_all("Name") == [name], "Artifact metadata name mismatch")
    require(metadata.get_all("Version") == [version], "Artifact metadata version mismatch")


_ZIP_UNICODE_PATH_HEADER_ID = 0x7075
_ZIP_UTF8_FLAG = 0x800
_ZIP_LFH_STRUCT = struct.Struct("<4s2B4HL2L2H")
_ZIP_LFH_SIGNATURE = b"PK\x03\x04"


def _require_safe_member_name(name):
    path = PurePosixPath(name)
    canonical = str(path)
    require(
        name
        and not path.is_absolute()
        and not PureWindowsPath(name).drive
        and not PureWindowsPath(canonical).drive
        and ".." not in path.parts
        and "\\" not in name
        and "\x00" not in name,
        f"Unsafe archive member: {name!r}",
    )
    return canonical


def safe_members(names):
    seen = set()
    for name in names:
        canonical = _require_safe_member_name(name)
        require(canonical not in seen, f"Duplicate archive member: {name}")
        seen.add(canonical)


def _decode_zip_name(raw_name, flag_bits, label):
    if flag_bits & _ZIP_UTF8_FLAG:
        try:
            return raw_name.decode("utf-8")
        except UnicodeDecodeError as error:
            raise ValueError(f"Invalid UTF-8 ZIP member name in {label}") from error
    return raw_name.decode("cp437")


def _encode_zip_name(name, flag_bits):
    return name.encode("utf-8" if flag_bits & _ZIP_UTF8_FLAG else "cp437")


def _decode_unicode_path_extras(extra, raw_name, label):
    offset = 0
    unicode_names = []
    while offset < len(extra):
        require(
            offset + 4 <= len(extra),
            f"Malformed ZIP extra field header in {label}",
        )
        header_id, data_size = struct.unpack_from("<HH", extra, offset)
        offset += 4
        require(
            offset + data_size <= len(extra),
            f"Truncated ZIP extra field 0x{header_id:04x} in {label}",
        )
        data = extra[offset : offset + data_size]
        offset += data_size
        if header_id == _ZIP_UNICODE_PATH_HEADER_ID:
            require(
                len(data) >= 5,
                f"Malformed ZIP Unicode Path extra field (0x7075) in {label}",
            )
            version, name_crc = struct.unpack_from("<BL", data, 0)
            require(
                version == 1,
                f"Unsupported ZIP Unicode Path extra field (0x7075) version {version} in {label}",
            )
            expected_crc = zlib.crc32(raw_name) & 0xFFFFFFFF
            require(
                name_crc == expected_crc,
                f"Inconsistent ZIP Unicode Path extra field (0x7075) CRC in {label}",
            )
            try:
                unicode_name = data[5:].decode("utf-8")
            except UnicodeDecodeError as error:
                raise ValueError(
                    f"Malformed ZIP Unicode Path extra field (0x7075) UTF-8 in {label}"
                ) from error
            require(
                bool(unicode_name),
                f"Empty ZIP Unicode Path extra field (0x7075) in {label}",
            )
            unicode_names.append(unicode_name)
    require(
        len(unicode_names) <= 1,
        f"Duplicate ZIP Unicode Path extra field (0x7075) in {label}",
    )
    return unicode_names[0] if unicode_names else None


def _validate_zip_member_metadata(member):
    orig = member.orig_filename
    norm = member.filename
    canonical = _require_safe_member_name(orig)
    _require_safe_member_name(norm)
    raw_orig = _encode_zip_name(orig, member.flag_bits)
    unicode_name = _decode_unicode_path_extras(
        member.extra, raw_orig, f"central directory of {orig!r}"
    )
    if unicode_name is not None:
        _require_safe_member_name(unicode_name)
        require(
            unicode_name == orig,
            f"Inconsistent ZIP Unicode Path extra field (0x7075): {unicode_name!r} != {orig!r}",
        )
    require(
        orig == norm,
        f"Inconsistent ZIP member name: original {orig!r} != normalized {norm!r}",
    )
    return canonical, raw_orig


def _validate_zip_local_header(fp, member, expected_name, raw_orig):
    require(
        member.header_offset >= 0,
        f"Invalid ZIP local header offset for {expected_name!r}",
    )
    fp.seek(member.header_offset)
    header_bytes = fp.read(_ZIP_LFH_STRUCT.size)
    require(
        len(header_bytes) == _ZIP_LFH_STRUCT.size,
        f"Truncated ZIP local header for {expected_name!r}",
    )
    header = _ZIP_LFH_STRUCT.unpack(header_bytes)
    require(
        header[0] == _ZIP_LFH_SIGNATURE,
        f"Invalid ZIP local header signature for {expected_name!r}",
    )
    lfh_flags = header[3]
    lfh_name_len = header[10]
    lfh_extra_len = header[11]
    lfh_raw_name = fp.read(lfh_name_len)
    require(
        len(lfh_raw_name) == lfh_name_len,
        f"Truncated ZIP local header filename for {expected_name!r}",
    )
    lfh_extra = fp.read(lfh_extra_len)
    require(
        len(lfh_extra) == lfh_extra_len,
        f"Truncated ZIP local header extra field for {expected_name!r}",
    )
    lfh_name = _decode_zip_name(lfh_raw_name, lfh_flags, f"local header of {expected_name!r}")
    _require_safe_member_name(lfh_name)
    require(
        (lfh_flags & _ZIP_UTF8_FLAG) == (member.flag_bits & _ZIP_UTF8_FLAG),
        f"Inconsistent ZIP UTF-8 flag between central directory and local header for {expected_name!r}",
    )
    require(
        lfh_raw_name == raw_orig and lfh_name == expected_name,
        f"Inconsistent ZIP member name between central directory and local header: "
        f"{expected_name!r} != {lfh_name!r}",
    )
    lfh_unicode_name = _decode_unicode_path_extras(
        lfh_extra, lfh_raw_name, f"local header of {expected_name!r}"
    )
    if lfh_unicode_name is not None:
        _require_safe_member_name(lfh_unicode_name)
        require(
            lfh_unicode_name == expected_name,
            f"Inconsistent ZIP Unicode Path extra field (0x7075) in local header: "
            f"{lfh_unicode_name!r} != {expected_name!r}",
        )


def safe_zip_members(members, archive=None):
    seen = set()
    fp = None
    saved_pos = None
    if archive is not None:
        fp = archive.fp
        require(fp is not None, "ZIP archive stream is closed")
        saved_pos = fp.tell()
    try:
        for member in members:
            canonical, raw_orig = _validate_zip_member_metadata(member)
            require(canonical not in seen, f"Duplicate archive member: {member.orig_filename}")
            seen.add(canonical)
            if fp is not None:
                _validate_zip_local_header(fp, member, member.orig_filename, raw_orig)
    finally:
        if fp is not None and saved_pos is not None:
            fp.seek(saved_pos)


def tar_contents(file):
    with tarfile.open(file, "r:gz") as archive:
        members = archive.getmembers()
        safe_members([member.name for member in members])
        require(
            all(member.isfile() or member.isdir() for member in members),
            "Archive contains a link or special file",
        )
        return {
            member.name: archive.extractfile(member).read()
            for member in members
            if member.isfile()
        }


def inspect_python(files, name, version, manifest_bytes):
    wheels = [file for file in files if file.name.endswith(".whl")]
    sdists = [file for file in files if file.name.endswith(".tar.gz")]
    require(len(files) == 2 and len(wheels) == 1 and len(sdists) == 1,
            "Expected exactly one wheel and one sdist, with no other artifacts")
    stem = f"{artifact_stem(name)}-{version}"
    require(re.fullmatch(re.escape(stem) + r"-[^-]+-[^-]+-[^-]+\.whl", wheels[0].name),
            "Wheel filename identity/version mismatch")
    require(sdists[0].name == f"{stem}.tar.gz", "Sdist filename identity/version mismatch")
    with zipfile.ZipFile(wheels[0]) as wheel:
        members = wheel.infolist()
        safe_zip_members(members, wheel)
        require(not any((member.external_attr >> 16) & 0o170000 == 0o120000 for member in members),
                "Wheel contains a symbolic link")
        expected = f"{stem}.dist-info/METADATA"
        metadata = [member.filename for member in members if member.filename.endswith(".dist-info/METADATA")]
        require(metadata == [expected], "Wheel must contain exactly the expected METADATA")
        assert_metadata(wheel.read(expected), name, version)
    contents = tar_contents(sdists[0])
    expected = f"{stem}/PKG-INFO"
    require([key for key in contents if key.endswith("/PKG-INFO")] == [expected],
            "Sdist must contain exactly the expected PKG-INFO")
    require(all(key.startswith(f"{stem}/") for key in contents), "Sdist root mismatch")
    assert_metadata(contents[expected], name, version)
    require(contents.get(f"{stem}/pyproject.toml") == manifest_bytes,
            "Sdist manifest differs from candidate source")


def inspect_rust(files, name, version, root, manifest, manifest_bytes, source):
    require(len(files) == 1 and files[0].name == f"{name}-{version}.crate",
            "Expected exactly the selected crate archive, with no other artifacts")
    contents = tar_contents(files[0])
    prefix = f"{name}-{version}/"
    require(all(key.startswith(prefix) for key in contents), "Crate root mismatch")
    require(prefix + "Cargo.toml" in contents, "Crate Cargo.toml is missing")
    package = tomllib.loads(contents[prefix + "Cargo.toml"].decode())["package"]
    require(package.get("name") == name and package.get("version") == version,
            "Crate manifest identity/version mismatch")
    require(package.get("publish") in (None, ["crates-io"]),
            "Crate manifest does not admit crates.io publication")
    require(contents.get(prefix + "Cargo.toml.orig") == manifest_bytes,
            "Crate original manifest differs from candidate source")
    vcs = json.loads(contents.get(prefix + ".cargo_vcs_info.json", b"{}"))
    require(vcs.get("git", {}).get("sha1") == source and not vcs.get("git", {}).get("dirty", False),
            "Crate source revision is missing, dirty, or differs from candidate")
    parent = str(PurePosixPath(manifest).parent)
    require(vcs.get("path_in_vcs") == parent, "Crate source path mismatch")
    payload = 0
    generated = {"Cargo.toml", "Cargo.toml.orig", "Cargo.lock", ".cargo_vcs_info.json"}
    for key, data in contents.items():
        relative = key[len(prefix):]
        if relative not in generated:
            require(data == tracked_bytes(root, f"{parent}/{relative}"),
                    f"Crate payload differs from candidate source: {relative}")
            payload += 1
    require(payload > 0, "Crate contains no candidate source payload")


def require_sha256_digest(value, label):
    require(
        isinstance(value, str) and re.fullmatch(r"sha256:[0-9a-f]{64}", value) is not None,
        f"Invalid {label} digest: {value!r}",
    )
    return value.split(":", 1)[1]


def read_verified_blob(outer, by_name, digest_ref, label):
    hex_digest = require_sha256_digest(digest_ref, label)
    blob_path = f"blobs/sha256/{hex_digest}"
    member = by_name.get(blob_path)
    require(member is not None, f"OCI {label} blob is missing: {blob_path}")
    data = outer.extractfile(member).read()
    require(digest(data) == hex_digest, f"OCI {label} blob digest mismatch: {blob_path}")
    return data


def verify_oci_config(config_bytes, expected_os, expected_arch, image_cfg):
    cfg = json.loads(config_bytes.decode("utf-8"))
    require(
        cfg.get("os") == expected_os,
        f"OCI image os must be {expected_os}, got {cfg.get('os')!r}",
    )
    require(
        cfg.get("architecture") == expected_arch,
        f"OCI image architecture must be {expected_arch}, got {cfg.get('architecture')!r}",
    )
    inner = cfg.get("config") or {}
    require(
        inner.get("Entrypoint") == image_cfg["entrypoint"],
        f"OCI image ({expected_os}/{expected_arch}) Entrypoint must be {image_cfg['entrypoint']}, "
        f"got {inner.get('Entrypoint')!r}",
    )
    require(
        inner.get("User") == image_cfg["user"],
        f"OCI image ({expected_os}/{expected_arch}) User must be {image_cfg['user']}, "
        f"got {inner.get('User')!r}",
    )
    env = inner.get("Env") or []
    for expected_env in image_cfg["env"]:
        require(
            expected_env in env,
            f"OCI image ({expected_os}/{expected_arch}) Env must include {expected_env}, got {env!r}",
        )
    labels = inner.get("Labels") or {}
    for label_key, label_val in image_cfg["labels"].items():
        require(
            labels.get(label_key) == label_val,
            f"OCI image ({expected_os}/{expected_arch}) label {label_key} must be {label_val!r}, "
            f"got {labels.get(label_key)!r}",
        )
    exposed = inner.get("ExposedPorts") or {}
    require(
        isinstance(exposed, dict),
        f"OCI image ({expected_os}/{expected_arch}) ExposedPorts must be an object",
    )
    for port in image_cfg["exposedPorts"]:
        require(
            port in exposed,
            f"OCI image ({expected_os}/{expected_arch}) ExposedPorts must include {port!r}, "
            f"got {sorted(exposed.keys())!r}",
        )
    require(
        inner.get("Healthcheck") is None,
        f"OCI image ({expected_os}/{expected_arch}) must not declare HEALTHCHECK",
    )


def apply_oci_layer(layer_bytes, target_member, current_found):
    parts = PurePosixPath(target_member).parts
    ancestors = {str(PurePosixPath(*parts[:i])) for i in range(1, len(parts))}
    whiteout_paths = {".wh..wh..opq", f".wh.{parts[0]}"}
    for i in range(1, len(parts)):
        parent = str(PurePosixPath(*parts[:i]))
        whiteout_paths.add(f"{parent}/.wh..wh..opq")
        whiteout_paths.add(f"{parent}/.wh.{parts[i]}")

    with tarfile.open(fileobj=io.BytesIO(layer_bytes), mode="r:*") as layer:
        members = layer.getmembers()
        safe_members([member.name for member in members])
        # First pass: apply OCI whiteouts (which remove entries from earlier layers).
        for entry in members:
            norm = str(PurePosixPath(entry.name))
            if norm in whiteout_paths:
                current_found = None
        # Second pass: apply this layer's entries (fail closed on non-directory ancestors or
        # non-regular binary replacements).
        for entry in members:
            norm = str(PurePosixPath(entry.name))
            if norm in ancestors:
                require(
                    entry.isdir(),
                    f"OCI layer replaces ancestor directory {norm} with non-directory entry",
                )
            elif norm == target_member:
                require(
                    entry.isfile(),
                    f"OCI layer replaces {target_member} with non-regular entry",
                )
                require(
                    entry.mode & 0o111 != 0,
                    f"OCI layer binary {target_member} must be executable",
                )
                current_found = layer.extractfile(entry).read()
    return current_found


def extract_oci_index_binaries(oci_tar_path, image_cfg, expected_platforms):
    """Verify multi-platform OCI image index archive and return (binaries, config_digests, index_digest)."""
    with tarfile.open(oci_tar_path, "r:*") as outer:
        members = outer.getmembers()
        safe_members([member.name for member in members])
        require(
            all(member.isfile() or member.isdir() for member in members),
            "OCI archive contains a link or special file",
        )
        by_name = {
            str(PurePosixPath(member.name)): member
            for member in members
            if member.isfile()
        }
        require("index.json" in by_name, "OCI index archive is missing index.json")
        top_index_bytes = outer.extractfile(by_name["index.json"]).read()
        top_index = json.loads(top_index_bytes.decode("utf-8"))
        top_manifests = top_index.get("manifests")
        require(isinstance(top_manifests, list) and len(top_manifests) >= 1, "OCI index.json has no manifests")

        # Unwrap top-level index.json pointing to the multi-platform OCI image index blob.
        descriptors = top_manifests
        oci_index_digest = f"sha256:{digest(top_index_bytes)}"
        if len(top_manifests) == 1 and isinstance(top_manifests[0], dict):
            sole = top_manifests[0]
            if not sole.get("platform"):
                nested_bytes = read_verified_blob(outer, by_name, sole.get("digest"), "image index")
                nested = json.loads(nested_bytes.decode("utf-8"))
                if isinstance(nested, dict) and "manifests" in nested and "layers" not in nested:
                    descriptors = nested.get("manifests")
                    oci_index_digest = sole["digest"]
                    require(
                        isinstance(descriptors, list) and len(descriptors) >= 1,
                        "Nested OCI image index has no manifests",
                    )

        by_platform = {}
        for desc in descriptors:
            require(isinstance(desc, dict), "OCI index descriptor must be an object")
            platform = desc.get("platform")
            require(isinstance(platform, dict), "OCI index descriptor is missing platform")
            if platform.get("os") == "unknown":
                continue
            p_os = platform.get("os")
            p_arch = platform.get("architecture")
            require(
                isinstance(p_os, str) and bool(p_os) and isinstance(p_arch, str) and bool(p_arch),
                f"OCI index descriptor has invalid platform: {platform!r}",
            )
            key = f"{p_os}/{p_arch}"
            require(key not in by_platform, f"OCI index contains duplicate platform: {key}")
            by_platform[key] = desc

        expected_keys = {f"{p_os}/{p_arch}" for p_os, p_arch in expected_platforms}
        require(
            set(by_platform.keys()) == expected_keys,
            f"OCI index platforms {sorted(by_platform.keys())} do not match expected {sorted(expected_keys)}",
        )

        binaries = {}
        config_digests = {}
        target_member = image_cfg["binaryPath"]
        for p_os, p_arch in expected_platforms:
            key = f"{p_os}/{p_arch}"
            desc = by_platform[key]
            manifest_bytes = read_verified_blob(outer, by_name, desc.get("digest"), f"{key} manifest")
            manifest = json.loads(manifest_bytes.decode("utf-8"))
            config_digest = manifest.get("config", {}).get("digest")
            config_bytes = read_verified_blob(outer, by_name, config_digest, f"{key} config")
            verify_oci_config(config_bytes, p_os, p_arch, image_cfg)
            layers = manifest.get("layers", [])
            require(isinstance(layers, list) and len(layers) > 0, f"OCI {key} manifest contains no image layers")
            found = None
            for layer_desc in layers:
                layer_bytes = read_verified_blob(outer, by_name, layer_desc.get("digest"), f"{key} layer")
                found = apply_oci_layer(layer_bytes, target_member, found)
            require(found is not None, f"OCI {key} image is missing /{target_member}")
            binaries[key] = found
            config_digests[key] = config_digest
        return binaries, config_digests, oci_index_digest


def _read_umbel_archive(archive_path, target_entry, stem):
    archive_format = target_entry["archiveFormat"]
    prefix = f"{stem}/"
    file_members = {}
    if archive_format == "tar.gz":
        with tarfile.open(archive_path, "r:gz") as archive:
            members = archive.getmembers()
            safe_members([member.name for member in members])
            require(
                all(member.isfile() or member.isdir() for member in members),
                "Archive contains a link or special file",
            )
            for member in members:
                canonical = str(PurePosixPath(member.name))
                require(
                    canonical == stem or canonical.startswith(prefix),
                    f"Tarball root mismatch: {member.name}",
                )
                if member.isfile():
                    file_members[canonical] = (member.mode, archive.extractfile(member).read())
    elif archive_format == "zip":
        with zipfile.ZipFile(archive_path, "r") as archive:
            members = archive.infolist()
            safe_zip_members(members, archive)
            for member in members:
                unix_type = (member.external_attr >> 16) & 0o170000
                require(
                    unix_type in (0, 0o100000, 0o040000),
                    f"Archive contains a link or special file: {member.filename}",
                )
                canonical = str(PurePosixPath(member.filename))
                require(
                    canonical == stem or canonical.startswith(prefix),
                    f"Zip root mismatch: {member.filename}",
                )
                if not member.is_dir():
                    mode = (member.external_attr >> 16) & 0o777
                    file_members[canonical] = (mode, archive.read(member.filename))
    else:
        raise ValueError(f"Unsupported archive format: {archive_format}")
    return file_members


def inspect_umbel_binary(files, name, version, root, targets_config):
    enabled = umbel_targets.enabled_targets(targets_config)
    oci_targets = umbel_targets.enabled_oci_targets(targets_config)
    image_cfg = targets_config["image"]
    require(
        image_cfg["binary"] == name,
        f"Target table image.binary ({image_cfg['binary']!r}) disagrees with unit binary ({name!r})",
    )

    oci_index_name = umbel_targets.oci_index_tar_filename(targets_config, version)
    oci_index_sha_name = f"{oci_index_name}.sha256"

    expected_files = {"SHA256SUMS", oci_index_name, oci_index_sha_name}
    for entry in enabled:
        arch_name = umbel_targets.archive_filename(targets_config, entry, version)
        expected_files.add(arch_name)
        expected_files.add(f"{arch_name}.sha256")

    by_name = {file.name: file for file in files}
    require(
        set(by_name.keys()) == expected_files,
        f"Expected exact Umbel release artifacts ({sorted(expected_files)}), got {sorted(by_name.keys())}",
    )

    expected_license = (
        (root / "LICENSE").read_bytes()
        if not (root / ".git").exists()
        else tracked_bytes(root, "LICENSE")
    )

    sums_lines = []
    oci_expected_binaries = {}
    for entry in enabled:
        stem = umbel_targets.archive_stem(targets_config, entry, version)
        arch_name = umbel_targets.archive_filename(targets_config, entry, version)
        arch_sha_name = f"{arch_name}.sha256"
        archive_path = by_name[arch_name]
        file_members = _read_umbel_archive(archive_path, entry, stem)

        expected_members = umbel_targets.expected_archive_entries(targets_config, entry, version)
        require(
            set(file_members.keys()) == expected_members,
            f"Archive {arch_name} must contain the exact expected members ({sorted(expected_members)}), "
            f"got {sorted(file_members.keys())}",
        )

        prefix = f"{stem}/"
        suffix = entry["exeSuffix"]
        for bin_name in targets_config["binaries"]:
            bin_member_name = f"{prefix}{bin_name}{suffix}"
            bin_mode, bin_bytes = file_members[bin_member_name]
            if entry["archiveFormat"] == "tar.gz":
                require(
                    bin_mode & 0o111 != 0,
                    f"Archive {arch_name} binary {bin_name}{suffix} must be executable",
                )
            umbel_targets.verify_binary_format(
                bin_bytes,
                entry["binaryFormat"],
                f"{arch_name}:{bin_name}{suffix}",
            )
            if bin_name == image_cfg["binary"] and entry["ociPlatform"] is not None:
                platform_key = umbel_targets.oci_platform_key(entry["ociPlatform"])
                oci_expected_binaries[platform_key] = bin_bytes

        _, license_bytes = file_members[f"{prefix}LICENSE"]
        require(license_bytes == expected_license, f"Archive {arch_name} LICENSE differs from candidate source")
        _, readme_bytes = file_members[f"{prefix}README.md"]
        require(readme_bytes.decode("utf-8").strip(), f"Archive {arch_name} README.md must be non-empty UTF-8")

        arch_digest = digest(archive_path.read_bytes())
        expected_line = f"{arch_digest}  {arch_name}\n"
        require(
            by_name[arch_sha_name].read_text(encoding="utf-8") == expected_line,
            f"Archive {arch_name} .sha256 mismatch",
        )
        sums_lines.append(expected_line)

    require(
        by_name["SHA256SUMS"].read_text(encoding="utf-8") == "".join(sums_lines),
        "SHA256SUMS mismatch",
    )

    oci_path = by_name[oci_index_name]
    oci_digest = digest(oci_path.read_bytes())
    expected_oci_line = f"{oci_digest}  {oci_index_name}\n"
    require(
        by_name[oci_index_sha_name].read_text(encoding="utf-8") == expected_oci_line,
        "OCI index tarball .sha256 mismatch",
    )

    expected_platforms = [
        (entry["ociPlatform"]["os"], entry["ociPlatform"]["architecture"])
        for entry in oci_targets
    ]
    oci_binaries, oci_config_digests, oci_index_digest = extract_oci_index_binaries(
        oci_path, image_cfg, expected_platforms
    )
    require(
        set(oci_expected_binaries.keys()) == set(oci_binaries.keys()),
        f"Linux release archive binary platforms ({sorted(oci_expected_binaries.keys())}) "
        f"do not match OCI index platforms ({sorted(oci_binaries.keys())})",
    )
    for platform_key, expected_bin in oci_expected_binaries.items():
        require(
            oci_binaries.get(platform_key) == expected_bin,
            f"OCI {platform_key} image binary differs from its Linux release archive binary",
        )
    return oci_config_digests, oci_index_digest


def require_preview_semver(version, unit_id):
    _, prerelease = semver_parts(version)
    require(
        len(prerelease) == 2 and prerelease[0] == "preview" and prerelease[1].isdigit(),
        f"Preview unit {unit_id} requires an X.Y.Z-preview.N version, got {version}",
    )


def inspect_artifacts_only(args):
    root = Path(args.root).resolve()
    require(args.unit in TRACKS, f"Unknown native release unit: {args.unit}")
    track = TRACKS[args.unit]
    require(args.route == track["route"], "Unsupported native publication route")
    require(track["route"] == "github-release-oci", "--artifacts-only is only supported for github-release-oci")
    require(args.artifacts, "--artifacts-only requires --artifacts")
    require(not args.receipt and not args.verify_receipt, "--artifacts-only cannot write or verify receipts")
    manifest_bytes = (root / track["manifest"]).read_bytes()
    metadata = tomllib.loads(manifest_bytes.decode())[track["section"]]
    require(metadata.get("name") == track["name"], "Source manifest name mismatch")
    require(metadata.get("publish") is False, "github-release-oci Rust manifest must keep publish = false")
    version = metadata.get("version")
    require(isinstance(version, str) and version, "Source manifest version is missing")
    targets_config, targets_bytes = umbel_targets.load_targets(root)
    directory = Path(args.artifacts)
    require(directory.is_dir() and not directory.is_symlink(), "Artifact directory is missing or a link")
    files = sorted(directory.iterdir())
    require(all(file.is_file() and not file.is_symlink() for file in files),
            "Artifact set contains a directory, link, or special file")
    oci_config_digests, oci_index_digest = inspect_umbel_binary(
        files, track["name"], version, root, targets_config
    )
    return {
        "schemaVersion": 1,
        "unit": args.unit,
        "route": args.route,
        "name": track["name"],
        "version": version,
        "targetsSha256": digest(targets_bytes),
        "ociIndexDigest": oci_index_digest,
        "ociConfigDigests": oci_config_digests,
        "artifacts": [{"file": file.name, "sha256": digest(file.read_bytes())} for file in files],
        "evidence": "local-native-artifact-inspection-only",
    }


def inspect(args):
    if args.artifacts_only:
        return inspect_artifacts_only(args)
    require(args.tag, "--tag is required unless --artifacts-only is set")
    root = Path(args.root).resolve()
    require(args.unit in TRACKS, f"Unknown native release unit: {args.unit}")
    track = TRACKS[args.unit]
    require(args.route == track["route"], "Unsupported native publication route")
    require(args.tag.startswith(track["prefix"]), "Tag does not belong to this unit")
    version = args.tag[len(track["prefix"]):]
    require(version and re.fullmatch(r"[0-9][A-Za-z0-9.+-]*", version), "Invalid release version tag")
    source = git(root, "rev-parse", "HEAD").decode().strip()
    tag_source = git(root, "rev-parse", f"refs/tags/{args.tag}^{{commit}}").decode().strip()
    require(source == tag_source, "Checkout is not the exact release tag source")
    require_on_main(root, source)
    inventory_file = "scripts/release/inventory.json"
    inventory_bytes = (root / inventory_file).read_bytes()
    require(inventory_bytes == tracked_bytes(root, inventory_file), "Inventory differs from candidate source")
    inventory = json.loads(inventory_bytes)
    units = inventory.get("units", [])
    selected = [unit for unit in units if unit.get("id") == args.unit]
    require(len(selected) == 1, "Unknown or duplicate release unit")
    unit = selected[0]
    require(unit.get("state") == "admitted", "Native release unit is not admitted (held/quarantined/unknown)")
    require(unit.get("authority") == AUTHORITY, "Native release authority mismatch")
    require(unit.get("protocol") == "language-tag-v1", "Native release protocol mismatch")
    require(args.route in unit.get("routes", []), "Native release route is not admitted")
    prerequisites = unit.get("prerequisites", [])
    require(isinstance(prerequisites, list), "Native release prerequisites must be a list")
    require(not prerequisites,
            "Native prerequisites require a configured read-only registry evidence adapter")
    distributions = unit.get("distributions", [])
    require(len(distributions) == 1, "Native release unit must own exactly one distribution")
    distribution = distributions[0]
    for key, expected in {"name": track["name"], "registry": track["registry"],
                          "format": track["format"], "manifest": track["manifest"]}.items():
        require(distribution.get(key) == expected, f"Distribution {key} identity mismatch")
    owners = [item for owner in units for item in owner.get("distributions", [])
              if item.get("manifest") == track["manifest"] or
              (item.get("registry") == track["registry"] and
               normalize_name(item.get("name", "")) == normalize_name(track["name"]))]
    require(len(owners) == 1, "Distribution has ambiguous inventory ownership")
    manifest_bytes = (root / track["manifest"]).read_bytes()
    require(manifest_bytes == tracked_bytes(root, track["manifest"]), "Manifest differs from candidate source")
    require(not git(root, "status", "--porcelain", "--untracked-files=all", "--",
                    str(PurePosixPath(track["manifest"]).parent)).strip(),
            "Candidate source has uncommitted changes")
    metadata = tomllib.loads(manifest_bytes.decode())[track["section"]]
    require(metadata.get("name") == track["name"], "Source manifest name mismatch")
    require(metadata.get("version") == version, "Source manifest version does not match tag")
    held_versions = unit.get("heldVersions", [])
    require(isinstance(held_versions, list) and all(isinstance(item, str) for item in held_versions),
            "Native release heldVersions must be a list of exact versions")
    require(version not in held_versions, f"Release candidate is held: {args.unit} {version}")
    if distribution.get("initialVersion"):
        require(not version_less_than(version, distribution["initialVersion"]),
                f"Version progression reset: {track['manifest']}")
    targets_config = None
    targets_bytes = None
    if track["route"] == "github-release-oci":
        require(metadata.get("publish") is False,
                "github-release-oci Rust manifest must keep publish = false")
        if unit.get("maturity") == "preview":
            require_preview_semver(version, args.unit)
        targets_config, targets_bytes = umbel_targets.load_targets(root)
        require(
            targets_bytes == tracked_bytes(root, umbel_targets.TARGETS_REL),
            "Target table differs from candidate source",
        )
    elif track["format"] == "rust":
        require(metadata.get("publish") in (None, ["crates-io"]),
                "Source manifest does not admit crates.io publication")
    artifacts = []
    oci_config_digests = None
    oci_index_digest = None
    if args.artifacts:
        directory = Path(args.artifacts)
        require(directory.is_dir() and not directory.is_symlink(), "Artifact directory is missing or a link")
        files = sorted(directory.iterdir())
        require(all(file.is_file() and not file.is_symlink() for file in files),
                "Artifact set contains a directory, link, or special file")
        if track["route"] == "github-release-oci":
            oci_config_digests, oci_index_digest = inspect_umbel_binary(
                files, track["name"], version, root, targets_config
            )
        elif track["format"] == "python":
            inspect_python(files, track["name"], version, manifest_bytes)
        else:
            inspect_rust(files, track["name"], version, root, track["manifest"], manifest_bytes, source)
        artifacts = [{"file": file.name, "sha256": digest(file.read_bytes())} for file in files]
    receipt = {
        "schemaVersion": 1, "unit": args.unit, "route": args.route, "tag": args.tag,
        "source": source, "name": track["name"], "registry": track["registry"], "version": version,
        "manifestSha256": digest(manifest_bytes), "inventorySha256": digest(inventory_bytes),
        "artifacts": artifacts, "evidence": "local-native-artifact-inspection",
    }
    if targets_bytes is not None:
        receipt["targetsSha256"] = digest(targets_bytes)
    if oci_index_digest is not None:
        receipt["ociIndexDigest"] = oci_index_digest
    if oci_config_digests is not None:
        receipt["ociConfigDigests"] = oci_config_digests
    if args.verify_receipt:
        require(args.artifacts, "Receipt verification requires artifacts")
        require(json.loads(Path(args.verify_receipt).read_text()) == receipt,
                "Artifact receipt no longer matches candidate inputs")
    if args.receipt:
        require(args.artifacts, "Artifact receipt requires artifacts")
        destination = Path(args.receipt)
        require(destination.resolve().parent != Path(args.artifacts).resolve(),
                "Keep inspection receipts outside the upload artifact set")
        destination.write_text(json.dumps(receipt, indent=2) + "\n")
    return receipt


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", default=".")
    parser.add_argument("--unit", required=True)
    parser.add_argument("--route", required=True)
    parser.add_argument("--tag")
    parser.add_argument("--artifacts-only", action="store_true")
    parser.add_argument("--artifacts")
    parser.add_argument("--receipt")
    parser.add_argument("--verify-receipt")
    args = parser.parse_args()
    try:
        receipt = inspect(args)
        print(json.dumps(receipt, indent=2))
    except (ValueError, KeyError, OSError, subprocess.CalledProcessError, tarfile.TarError,
            zipfile.BadZipFile) as error:
        print(f"Native release admission rejected: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
