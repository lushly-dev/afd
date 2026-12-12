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
from pathlib import Path, PurePosixPath
import re
import subprocess
import sys
import tarfile
import tomllib
import zipfile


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


def safe_members(names):
    seen = set()
    for name in names:
        path = PurePosixPath(name)
        require(
            name and not path.is_absolute() and ".." not in path.parts and "\\" not in name,
            f"Unsafe archive member: {name}",
        )
        canonical = str(path)
        require(canonical not in seen, f"Duplicate archive member: {name}")
        seen.add(canonical)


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
        safe_members([member.filename for member in members])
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


EXPECTED_OCI_REPO = "ghcr.io/lushly-dev/umbel-first-party"
EXPECTED_OCI_ENTRYPOINT = ["/usr/local/bin/umbel-first-party"]
EXPECTED_OCI_USER = "10001:10001"
EXPECTED_OCI_ENV = "UMBEL_WORKSPACE=/data"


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


def verify_oci_config(config_bytes):
    cfg = json.loads(config_bytes.decode("utf-8"))
    require(cfg.get("os") == "linux", f"OCI image os must be linux, got {cfg.get('os')!r}")
    require(
        cfg.get("architecture") == "amd64",
        f"OCI image architecture must be amd64, got {cfg.get('architecture')!r}",
    )
    inner = cfg.get("config") or {}
    require(
        inner.get("Entrypoint") == EXPECTED_OCI_ENTRYPOINT,
        f"OCI image Entrypoint must be {EXPECTED_OCI_ENTRYPOINT}, got {inner.get('Entrypoint')!r}",
    )
    require(
        inner.get("User") == EXPECTED_OCI_USER,
        f"OCI image User must be {EXPECTED_OCI_USER}, got {inner.get('User')!r}",
    )
    env = inner.get("Env") or []
    require(
        EXPECTED_OCI_ENV in env,
        f"OCI image Env must include {EXPECTED_OCI_ENV}, got {env!r}",
    )


def resolve_amd64_manifest_descriptor(descriptors):
    candidates = []
    for desc in descriptors:
        platform = desc.get("platform") or {}
        if platform.get("os") == "unknown":
            continue
        if (
            not platform
            or (platform.get("os") == "linux" and platform.get("architecture") == "amd64")
        ):
            candidates.append(desc)
    require(
        len(candidates) == 1,
        f"OCI index must resolve to exactly one linux/amd64 manifest, found {len(candidates)}",
    )
    return candidates[0]


def verify_manifest_json_metadata(manifest_list, version, expected_config_digest=None):
    require(
        isinstance(manifest_list, list) and len(manifest_list) == 1,
        "OCI archive manifest.json must contain exactly one image entry",
    )
    entry = manifest_list[0]
    repo_tags = entry.get("RepoTags") or []
    if repo_tags:
        expected_tag = f"{EXPECTED_OCI_REPO}:{version}"
        require(
            expected_tag in repo_tags,
            f"OCI archive RepoTags {repo_tags!r} does not contain {expected_tag!r}",
        )
    if expected_config_digest is not None:
        cfg_path = str(PurePosixPath(entry.get("Config", "")))
        expected_hex = expected_config_digest.split(":", 1)[1]
        require(
            cfg_path in (f"blobs/sha256/{expected_hex}", f"{expected_hex}.json"),
            f"OCI manifest.json Config {cfg_path!r} disagrees with index.json config {expected_config_digest}",
        )
    return entry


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


def extract_oci_binary(oci_tar_path, target_member, version):
    """Verify OCI archive structure/config/digests and return (binary_bytes, config_digest)."""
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
        layer_blobs = []
        if "index.json" in by_name:
            index = json.loads(outer.extractfile(by_name["index.json"]).read().decode("utf-8"))
            top_desc = resolve_amd64_manifest_descriptor(index.get("manifests", []))
            blob = read_verified_blob(outer, by_name, top_desc.get("digest"), "manifest")
            parsed = json.loads(blob.decode("utf-8"))
            # Handle nested OCI image index / Docker manifest list (`docker save` on Docker 29).
            if "manifests" in parsed and "layers" not in parsed:
                inner_desc = resolve_amd64_manifest_descriptor(parsed.get("manifests", []))
                blob = read_verified_blob(outer, by_name, inner_desc.get("digest"), "image manifest")
                parsed = json.loads(blob.decode("utf-8"))
            config_digest = parsed.get("config", {}).get("digest")
            config_bytes = read_verified_blob(outer, by_name, config_digest, "config")
            verify_oci_config(config_bytes)
            if "manifest.json" in by_name:
                manifest_list = json.loads(
                    outer.extractfile(by_name["manifest.json"]).read().decode("utf-8")
                )
                verify_manifest_json_metadata(manifest_list, version, config_digest)
            layers = parsed.get("layers", [])
            require(len(layers) > 0, "OCI image manifest contains no image layers")
            for layer_desc in layers:
                layer_blobs.append(
                    read_verified_blob(outer, by_name, layer_desc.get("digest"), "layer")
                )
        elif "manifest.json" in by_name:
            manifest_list = json.loads(
                outer.extractfile(by_name["manifest.json"]).read().decode("utf-8")
            )
            entry = verify_manifest_json_metadata(manifest_list, version)
            cfg_path = str(PurePosixPath(entry.get("Config", "")))
            cfg_member = by_name.get(cfg_path)
            require(cfg_member is not None, f"OCI config blob is missing: {cfg_path}")
            config_bytes = outer.extractfile(cfg_member).read()
            verify_oci_config(config_bytes)
            config_digest = f"sha256:{digest(config_bytes)}"
            layer_paths = [str(PurePosixPath(p)) for p in entry.get("Layers", [])]
            require(len(layer_paths) > 0, "OCI archive contains no image layers")
            for layer_path in layer_paths:
                layer_member = by_name.get(layer_path)
                require(layer_member is not None, f"OCI layer blob is missing: {layer_path}")
                layer_blobs.append(outer.extractfile(layer_member).read())
        else:
            raise ValueError("OCI archive is missing manifest.json and index.json")

        found = None
        for layer_bytes in layer_blobs:
            found = apply_oci_layer(layer_bytes, target_member, found)
        return found, config_digest


def inspect_umbel_binary(files, name, version, root):
    stem = f"{name}-{version}-x86_64-unknown-linux-gnu"
    tarball_name = f"{stem}.tar.gz"
    tarball_sha_name = f"{tarball_name}.sha256"
    oci_name = f"{name}-{version}-linux-amd64.oci.tar"
    oci_sha_name = f"{oci_name}.sha256"
    expected_files = {tarball_name, tarball_sha_name, "SHA256SUMS", oci_name, oci_sha_name}
    by_name = {file.name: file for file in files}
    require(
        set(by_name.keys()) == expected_files,
        f"Expected exact Umbel release artifacts ({sorted(expected_files)}), got {sorted(by_name.keys())}",
    )

    tarball_path = by_name[tarball_name]
    with tarfile.open(tarball_path, "r:gz") as archive:
        members = archive.getmembers()
        safe_members([member.name for member in members])
        require(
            all(member.isfile() or member.isdir() for member in members),
            "Archive contains a link or special file",
        )
        prefix = f"{stem}/"
        file_members = {}
        for member in members:
            canonical = str(PurePosixPath(member.name))
            require(
                canonical == stem or canonical.startswith(prefix),
                f"Tarball root mismatch: {member.name}",
            )
            if member.isfile():
                file_members[canonical] = (member, archive.extractfile(member).read())

    expected_members = {f"{prefix}{name}", f"{prefix}LICENSE", f"{prefix}README.md"}
    require(
        set(file_members.keys()) == expected_members,
        f"Tarball must contain the exact expected members ({sorted(expected_members)}), got {sorted(file_members.keys())}",
    )
    bin_member, bin_bytes = file_members[f"{prefix}{name}"]
    require(bin_member.mode & 0o111 != 0, "Tarball binary must be executable")
    require(len(bin_bytes) >= 20 and bin_bytes[:4] == b"\x7fELF", "Tarball binary is not an ELF executable")
    require(
        bin_bytes[4] == 2 and bin_bytes[5] == 1 and bin_bytes[18:20] == b"\x3e\x00",
        "Tarball binary is not a 64-bit little-endian x86_64 ELF executable",
    )
    _, license_bytes = file_members[f"{prefix}LICENSE"]
    expected_license = (root / "LICENSE").read_bytes() if not (root / ".git").exists() else tracked_bytes(root, "LICENSE")
    require(license_bytes == expected_license, "Tarball LICENSE differs from candidate source")
    _, readme_bytes = file_members[f"{prefix}README.md"]
    require(readme_bytes.decode("utf-8").strip(), "Tarball README.md must be non-empty UTF-8")

    tarball_digest = digest(tarball_path.read_bytes())
    expected_tar_line = f"{tarball_digest}  {tarball_name}\n"
    require(
        by_name[tarball_sha_name].read_text(encoding="utf-8") == expected_tar_line,
        "Tarball .sha256 mismatch",
    )
    require(
        by_name["SHA256SUMS"].read_text(encoding="utf-8") == expected_tar_line,
        "SHA256SUMS mismatch",
    )

    oci_path = by_name[oci_name]
    oci_digest = digest(oci_path.read_bytes())
    expected_oci_line = f"{oci_digest}  {oci_name}\n"
    require(
        by_name[oci_sha_name].read_text(encoding="utf-8") == expected_oci_line,
        "OCI tarball .sha256 mismatch",
    )

    oci_bin, config_digest = extract_oci_binary(oci_path, f"usr/local/bin/{name}", version)
    require(oci_bin is not None, f"OCI image is missing /usr/local/bin/{name}")
    require(oci_bin == bin_bytes, "OCI image binary differs from tarball binary")
    return config_digest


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
    directory = Path(args.artifacts)
    require(directory.is_dir() and not directory.is_symlink(), "Artifact directory is missing or a link")
    files = sorted(directory.iterdir())
    require(all(file.is_file() and not file.is_symlink() for file in files),
            "Artifact set contains a directory, link, or special file")
    oci_config_digest = inspect_umbel_binary(files, track["name"], version, root)
    return {
        "schemaVersion": 1,
        "unit": args.unit,
        "route": args.route,
        "name": track["name"],
        "version": version,
        "ociConfigDigest": oci_config_digest,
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
    if track["route"] == "github-release-oci":
        require(metadata.get("publish") is False,
                "github-release-oci Rust manifest must keep publish = false")
        if unit.get("maturity") == "preview":
            require_preview_semver(version, args.unit)
    elif track["format"] == "rust":
        require(metadata.get("publish") in (None, ["crates-io"]),
                "Source manifest does not admit crates.io publication")
    artifacts = []
    oci_config_digest = None
    if args.artifacts:
        directory = Path(args.artifacts)
        require(directory.is_dir() and not directory.is_symlink(), "Artifact directory is missing or a link")
        files = sorted(directory.iterdir())
        require(all(file.is_file() and not file.is_symlink() for file in files),
                "Artifact set contains a directory, link, or special file")
        if track["route"] == "github-release-oci":
            oci_config_digest = inspect_umbel_binary(files, track["name"], version, root)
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
    if oci_config_digest is not None:
        receipt["ociConfigDigest"] = oci_config_digest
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
