#!/usr/bin/env python3
"""Pack umbel-first-party release artifacts, inspect GHCR tags, check preview monotonicity, and render release notes.

Implements first-hosted-release.spec.md (sections 1, 3, 4, 6, 7; #3625). Requires Python 3.11+.
"""

import argparse
import base64
import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import sys
import tarfile
import tomllib
import urllib.error
import urllib.parse
import urllib.request

TARGET_TRIPLE = "x86_64-unknown-linux-gnu"
BINARY_NAME = "umbel-first-party"
IMAGE_REPO = "ghcr.io/lushly-dev/umbel-first-party"
WORKFLOW_SIGNER = "lushly-dev/afd/.github/workflows/publish-umbel.yml"
MANIFEST_REL = "endpoints/umbel/first-party/Cargo.toml"

MANIFEST_ACCEPT = ", ".join([
    "application/vnd.oci.image.manifest.v1+json",
    "application/vnd.docker.distribution.manifest.v2+json",
    "application/vnd.oci.image.index.v1+json",
    "application/vnd.docker.distribution.manifest.list.v2+json",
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


def verify_x86_64_elf(data: bytes, path: Path) -> None:
    if len(data) < 20 or data[:4] != b"\x7fELF":
        raise ValueError(f"{path}: expected an ELF executable")
    if data[4] != 2 or data[5] != 1 or data[18:20] != b"\x3e\x00":
        raise ValueError(f"{path}: expected a 64-bit little-endian x86_64 ELF executable")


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


def archive_readme(version: str) -> str:
    tarball = f"{BINARY_NAME}-{version}-{TARGET_TRIPLE}.tar.gz"
    return (
        f"# {BINARY_NAME} {version}\n\n"
        "Preview binary of AFD Umbel with the seven first-party plugins compiled in\n"
        "(sources, knowledge, memory, context, components, curator, ideas).\n\n"
        "- Target: `x86_64-unknown-linux-gnu` (glibc 2.39+, built on Ubuntu 24.04)\n"
        f"- Tag: `umbel-v{version}`\n"
        f"- Container image: `{IMAGE_REPO}:{version}`\n\n"
        "## Verify\n\n"
        "```sh\n"
        f"sha256sum -c {tarball}.sha256\n"
        f"gh attestation verify {tarball} \\\n"
        "  --repo lushly-dev/afd \\\n"
        f"  --signer-workflow {WORKFLOW_SIGNER} \\\n"
        f'  --source-ref "refs/tags/umbel-v{version}"\n'
        "```\n\n"
        "## Quick start\n\n"
        "```sh\n"
        f"./{BINARY_NAME} --version\n"
        f"./{BINARY_NAME} init ./workspace\n"
        f"./{BINARY_NAME} --workspace ./workspace workspace doctor\n"
        "```\n\n"
        "Hosted install guide:\n"
        "https://github.com/lushly-dev/afd/blob/main/endpoints/umbel/docs/first-hosted-install.md\n"
    )


def pack(args: argparse.Namespace) -> int:
    root = Path(args.root).resolve()
    binary = Path(args.binary).resolve()
    out_dir = Path(args.output_dir).resolve()

    if binary.is_symlink() or not binary.is_file():
        raise ValueError(f"Binary is missing or a symlink: {binary}")
    binary_bytes = binary.read_bytes()
    verify_x86_64_elf(binary_bytes, binary)

    license_path = root / "LICENSE"
    if license_path.is_symlink() or not license_path.is_file():
        raise ValueError(f"Repository LICENSE is missing: {license_path}")
    license_bytes = license_path.read_bytes()

    version = args.version or read_crate_version(root)
    parse_semver(version)

    stem = f"{BINARY_NAME}-{version}-{TARGET_TRIPLE}"
    tarball_name = f"{stem}.tar.gz"
    out_dir.mkdir(parents=True, exist_ok=True)
    tarball_path = out_dir / tarball_name
    mtime = int(args.source_date_epoch)

    readme_bytes = archive_readme(version).encode("utf-8")
    entries = [
        (f"{stem}/LICENSE", license_bytes, 0o644),
        (f"{stem}/README.md", readme_bytes, 0o644),
        (f"{stem}/{BINARY_NAME}", binary_bytes, 0o755),
    ]

    with tarball_path.open("wb") as raw:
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

    tarball_digest = sha256_file(tarball_path)
    checksum_line = f"{tarball_digest}  {tarball_name}\n"
    (out_dir / f"{tarball_name}.sha256").write_text(checksum_line, encoding="utf-8")
    (out_dir / "SHA256SUMS").write_text(checksum_line, encoding="utf-8")

    if args.stage_docker:
        stage_dir = Path(args.stage_docker).resolve()
        if stage_dir.exists():
            shutil.rmtree(stage_dir)
        stage_dir.mkdir(parents=True, exist_ok=True)
        staged_bin = stage_dir / BINARY_NAME
        staged_bin.write_bytes(binary_bytes)
        staged_bin.chmod(0o755)
        (stage_dir / "LICENSE").write_bytes(license_bytes)

    print(f"tarball={tarball_name}")
    print(f"tarball_sha256={tarball_digest}")
    print(f"binary_sha256={sha256_bytes(binary_bytes)}")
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


def render_notes(args: argparse.Namespace) -> int:
    root = Path(args.root).resolve()
    version = args.version
    parse_semver(version)
    commit = args.commit
    if not re.fullmatch(r"[0-9a-f]{40}", commit):
        raise ValueError(f"Invalid 40-hex Git commit SHA: {commit}")
    tarball = f"{BINARY_NAME}-{version}-{TARGET_TRIPLE}.tar.gz"
    tarball_sha = args.tarball_sha256
    image_digest = args.image_digest
    if not re.fullmatch(r"[0-9a-f]{64}", tarball_sha):
        raise ValueError(f"Invalid tarball SHA-256: {tarball_sha}")
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", image_digest):
        raise ValueError(f"Invalid OCI image digest: {image_digest}")
    config_version, config_readable, config_retired = read_config_versions(root)
    schemas = read_store_schema_versions(root)
    schema_list = ", ".join(f"`{label}` v{ver}" for label, ver in schemas)
    # The phase 7 specification, section 1.9: a workspace of a retired version must be migrated.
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
            "- Preview release built from `main`; see the commit log since the previous `umbel-v*` tag for full details.\n"
            "- No automatic schema migration runs on a fresh workspace; existing workspaces older than the store versions above migrate under D214's pre-migration copy.\n\n"
        )

    notes = f"""{security_block}## Release identity and verification

- **Version:** `{version}` (preview release; tag `umbel-v{version}`)
- **Git commit (`main`):** `{commit}`
- **Target / glibc floor:** `x86_64-unknown-linux-gnu` (glibc 2.39+, built on `ubuntu-24.04`)
- **Binary archive:** `{tarball}`
- **Binary archive SHA-256:** `{tarball_sha}`
- **Container image:** `{IMAGE_REPO}@{image_digest}` (`{IMAGE_REPO}:{version}`)

### Verify before running

```sh
sha256sum -c {tarball}.sha256
gh attestation verify {tarball} \\
  --repo lushly-dev/afd \\
  --signer-workflow {WORKFLOW_SIGNER} \\
  --source-ref "refs/tags/umbel-v{version}"

gh attestation verify oci://{IMAGE_REPO}@{image_digest} \\
  --repo lushly-dev/afd \\
  --signer-workflow {WORKFLOW_SIGNER} \\
  --source-ref "refs/tags/umbel-v{version}"
docker pull {IMAGE_REPO}@{image_digest}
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

## Preview and downgrade notice (D234 F2)

This is a **preview release** published ahead of phase 7's shape collapse to version 1 (D200/D213). Moving forward across previews and into phase 7 is supported from a backup/migrator copy; downgrading across a store or shape migration requires restoring your pre-upgrade backup.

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

    config_digest = _extract_config_digest(manifest)
    if not config_digest and "manifests" in manifest:
        entries = manifest.get("manifests")
        if not isinstance(entries, list):
            raise ValueError(f"GHCR index for {args.repo}:{args.tag} has non-list manifests field")
        candidates = [
            m
            for m in entries
            if isinstance(m, dict)
            and isinstance(m.get("platform"), dict)
            and m["platform"].get("os") == "linux"
            and m["platform"].get("architecture") == "amd64"
        ]
        if len(candidates) != 1:
            raise ValueError(
                f"GHCR index for {args.repo}:{args.tag} did not resolve to one linux/amd64 manifest"
            )
        child_digest = candidates[0].get("digest")
        if not isinstance(child_digest, str) or not re.fullmatch(r"sha256:[0-9a-f]{64}", child_digest):
            raise ValueError(
                f"GHCR index child manifest for {args.repo}:{args.tag} has invalid digest: {child_digest!r}"
            )
        child_status, child_raw, child_header_digest, _ = fetch_manifest(
            args.registry_base, args.repo, child_digest, bearer
        )
        if child_status != 200:
            raise ValueError(f"GHCR child manifest lookup returned HTTP {child_status}")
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
        config_digest = _extract_config_digest(child_manifest)
    if not isinstance(config_digest, str) or not re.fullmatch(r"sha256:[0-9a-f]{64}", config_digest):
        raise ValueError(f"GHCR manifest for {args.repo}:{args.tag} has invalid config.digest: {config_digest!r}")
    print(json.dumps({"status": "present", "digest": digest_value, "configDigest": config_digest}))
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)

    p_pack = sub.add_parser("pack", help="Pack binary tarball, checksums, and optional Docker context")
    p_pack.add_argument("--root", default=".")
    p_pack.add_argument("--binary", required=True)
    p_pack.add_argument("--version")
    p_pack.add_argument("--output-dir", required=True)
    p_pack.add_argument("--stage-docker")
    p_pack.add_argument("--source-date-epoch", default=os.environ.get("SOURCE_DATE_EPOCH", "0"))
    p_pack.set_defaults(func=pack)

    p_adv = sub.add_parser("should-advance-preview", help="Check if preview candidate strictly exceeds existing tags")
    p_adv.add_argument("--version", required=True)
    p_adv.add_argument("--existing", default="")
    p_adv.set_defaults(func=should_advance_preview)

    p_notes = sub.add_parser("release-notes", help="Render Section 4/7 structured GitHub Release notes")
    p_notes.add_argument("--root", default=".")
    p_notes.add_argument("--version", required=True)
    p_notes.add_argument("--commit", required=True)
    p_notes.add_argument("--tarball-sha256", required=True)
    p_notes.add_argument("--image-digest", required=True)
    p_notes.add_argument("--security-advisory")
    p_notes.add_argument("--changes-file")
    p_notes.add_argument("--output")
    p_notes.set_defaults(func=render_notes)

    p_ghcr = sub.add_parser("ghcr-inspect", help="Fail-closed GHCR v2 manifest lookup (200 present, 404 absent)")
    p_ghcr.add_argument("--repo", required=True)
    p_ghcr.add_argument("--tag", required=True)
    p_ghcr.add_argument("--registry-base", default="https://ghcr.io")
    p_ghcr.add_argument("--token-url", default=None)
    p_ghcr.add_argument("--user", default="x-access-token")
    p_ghcr.add_argument("--token-env", default="GH_TOKEN")
    p_ghcr.set_defaults(func=ghcr_inspect)

    args = parser.parse_args()
    try:
        return args.func(args)
    except (ValueError, OSError, urllib.error.URLError, json.JSONDecodeError) as error:
        print(f"pack-umbel-release: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
