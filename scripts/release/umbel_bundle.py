"""Umbel desktop bundle (.mcpb, manifest 0.3) and MCP Registry server.json validation helpers
(phase 7 distribution spec sections 4.1 and 4.4; D266, D268)."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path, PurePosixPath, PureWindowsPath
import re
import struct
import tarfile
import urllib.parse
import zipfile
import zlib

import umbel_targets

BINARY_NAME = "umbel-first-party"
MANIFEST_REL = "endpoints/umbel/first-party/Cargo.toml"
CONTAINERFILE_REL = "endpoints/umbel/first-party/Containerfile"
INVENTORY_REL = "scripts/release/inventory.json"
SERVER_JSON_REL = "endpoints/umbel/first-party/server.json"
SERVER_JSON_SCHEMA_REL = "endpoints/umbel/first-party/tests/fixtures/server.schema.2025-12-11.json"
SERVER_JSON_SCHEMA_SHA256 = "3fba09590c99f61735d234822279f4223fab9e300c0a81e81c91ab62a4114de0"
MCPB_SCHEMA_REL = "endpoints/umbel/first-party/tests/fixtures/mcpb-manifest-v0.3.schema.json"
MCPB_SCHEMA_SHA256 = "3a0ac9d845711a1b9b17dfa5a52f8b60628239d6a86a9db417206a9efc78592d"
SERVER_NAME = "io.github.lushly-dev/umbel"
SERVER_TITLE = "AFD Umbel"
SERVER_DESCRIPTION = "AFD Umbel first-party binary with the seven first-party plugins compiled in"
DESKTOP_TARGET_PLATFORMS = (
    ("universal-apple-darwin", "darwin"),
    ("x86_64-pc-windows-msvc", "win32"),
)


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def _read_regular_file(path: Path, label: str) -> bytes:
    if path.is_symlink() or not path.is_file():
        raise ValueError(f"{label} is missing or a symlink: {path}")
    return path.read_bytes()


def _verify_sha256_sidecar(file_path: Path, sidecar_path: Path) -> str:
    if not file_path.is_file() or file_path.is_symlink():
        raise ValueError(f"Missing release artifact: {file_path}")
    if not sidecar_path.is_file() or sidecar_path.is_symlink():
        raise ValueError(f"Missing checksum file: {sidecar_path}")
    actual = _sha256_file(file_path)
    expected_line = f"{actual}  {file_path.name}\n"
    recorded = sidecar_path.read_text(encoding="utf-8")
    if recorded != expected_line:
        raise ValueError(f"Checksum mismatch for {file_path.name}: {sidecar_path}")
    return actual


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


def _unicode_path_extra_names(member: zipfile.ZipInfo) -> list[str]:
    """Return raw UTF-8 names from valid Info-ZIP Unicode Path extra fields (0x7075)
    before zipfile._sanitize_filename() rewrites separators or truncates at NUL.
    Fields whose NameCRC32 does not match the central-directory filename bytes are
    stale per ZIP APPNOTE 4.6.9 and ignored (matching zipfile.ZipInfo._decodeExtra)."""
    extra = getattr(member, "extra", b"")
    if not extra:
        return []
    orig_name = getattr(member, "orig_filename", member.filename)
    encoding = "utf-8" if (getattr(member, "flag_bits", 0) & 0x800) else "cp437"
    try:
        orig_crc = zlib.crc32(orig_name.encode(encoding))
    except UnicodeEncodeError:
        orig_crc = None
    names: list[str] = []
    offset = 0
    total = len(extra)
    while offset + 4 <= total:
        header_id, data_len = struct.unpack_from("<HH", extra, offset)
        end = offset + 4 + data_len
        if end > total:
            raise ValueError(f"Corrupt ZIP extra field 0x{header_id:04x}")
        if header_id == 0x7075:
            payload = extra[offset + 4 : end]
            if len(payload) < 5:
                raise ValueError("Corrupt ZIP Unicode Path extra field (0x7075)")
            version, name_crc = struct.unpack_from("<BL", payload, 0)
            if version == 1 and orig_crc is not None and name_crc == orig_crc:
                try:
                    unicode_name = payload[5:].decode("utf-8")
                except UnicodeDecodeError as err:
                    raise ValueError(
                        "Corrupt ZIP Unicode Path extra field (0x7075): invalid UTF-8"
                    ) from err
                names.append(unicode_name)
        offset = end
    return names


def _safe_zip_members(
    members: list[zipfile.ZipInfo],
    *,
    label: str = "archive",
    allow_unicode_alias: bool = True,
) -> None:
    seen: set[str] = set()
    for member in members:
        # zipfile._sanitize_filename() rewrites os.sep ("\\") to "/" on Windows and
        # truncates at NUL on all platforms during both ZipInfo.__init__ and
        # ZipInfo._decodeExtra (0x7075). Validate raw central-directory, Unicode
        # Path extra-field, and sanitized names, and deduplicate across all of them.
        orig_name = getattr(member, "orig_filename", member.filename)
        name = member.filename
        extra_names = _unicode_path_extra_names(member)
        candidates: list[str] = []
        for candidate in (orig_name, *extra_names, name):
            if candidate not in candidates:
                candidates.append(candidate)
        member_canonicals: list[str] = []
        for candidate in candidates:
            candidate_path = PurePosixPath(candidate)
            canonical = str(candidate_path)
            if (
                not candidate
                or candidate_path.is_absolute()
                or bool(PureWindowsPath(candidate).drive)
                or bool(PureWindowsPath(canonical).drive)
                or ".." in candidate_path.parts
                or "\\" in candidate
                or "\x00" in candidate
            ):
                raise ValueError(f"Unsafe {label} member: {candidate}")
            if canonical not in member_canonicals:
                member_canonicals.append(canonical)
        if len({candidate.endswith("/") for candidate in candidates}) > 1:
            raise ValueError(f"Unsafe {label} member: {orig_name}")
        if not allow_unicode_alias and len(member_canonicals) > 1:
            raise ValueError(f"Unsafe {label} member: {orig_name}")
        for canonical in member_canonicals:
            if canonical in seen:
                raise ValueError(f"Duplicate {label} member: {name}")
        seen.update(member_canonicals)
        unix_type = (member.external_attr >> 16) & 0o170000
        if unix_type not in (0, 0o100000, 0o040000):
            raise ValueError(f"{label.capitalize()} contains a link or special file: {name}")


def enabled_desktop_targets(config: dict) -> list[tuple[str, dict]]:
    by_target = {entry["target"]: entry for entry in umbel_targets.enabled_targets(config)}
    out: list[tuple[str, dict]] = []
    for target_name, platform in DESKTOP_TARGET_PLATFORMS:
        if target_name in by_target:
            out.append((platform, by_target[target_name]))
    return out


def extract_binary_from_archive(
    archive_path: Path, target_entry: dict, version: str, config: dict
) -> bytes:
    stem = umbel_targets.archive_stem(config, target_entry, version)
    member_path = f"{stem}/{BINARY_NAME}{target_entry['exeSuffix']}"
    fmt = target_entry["archiveFormat"]
    if fmt == "tar.gz":
        with tarfile.open(archive_path, "r:gz") as tf:
            members = tf.getmembers()
            _safe_tar_members(members)
            for member in members:
                if str(PurePosixPath(member.name)) == member_path and member.isfile():
                    extracted = tf.extractfile(member)
                    if extracted is None:
                        raise ValueError(f"Could not extract {member_path} from {archive_path}")
                    data = extracted.read()
                    umbel_targets.verify_binary_format(
                        data, target_entry["binaryFormat"], f"{archive_path}:{member_path}"
                    )
                    return data
        raise ValueError(f"{archive_path}: missing expected member {member_path}")
    if fmt == "zip":
        with zipfile.ZipFile(archive_path, "r") as zf:
            members = zf.infolist()
            _safe_zip_members(members)
            for info in members:
                if (
                    str(PurePosixPath(info.filename)) == member_path
                    and not info.is_dir()
                    and ((info.external_attr >> 16) & 0o170000) != 0o040000
                ):
                    data = zf.read(info)
                    umbel_targets.verify_binary_format(
                        data, target_entry["binaryFormat"], f"{archive_path}:{member_path}"
                    )
                    return data
        raise ValueError(f"{archive_path}: missing expected member {member_path}")
    raise ValueError(f"Unsupported archive format: {fmt}")


def build_mcpb_manifest(version: str, desktop_entries: list[tuple[str, dict]]) -> dict:
    platforms = [platform for platform, _ in desktop_entries]
    platform_overrides = {
        platform: {"command": f"${{__dirname}}/bin/{BINARY_NAME}{entry['exeSuffix']}"}
        for platform, entry in desktop_entries
    }
    return {
        "manifest_version": "0.3",
        "name": "umbel",
        "display_name": SERVER_TITLE,
        "version": version,
        "description": SERVER_DESCRIPTION,
        "author": {
            "name": "Lushly",
            "url": "https://github.com/lushly-dev/afd",
        },
        "repository": {
            "type": "git",
            "url": "https://github.com/lushly-dev/afd",
        },
        "homepage": "https://github.com/lushly-dev/afd/tree/main/endpoints/umbel",
        "documentation": "https://github.com/lushly-dev/afd/tree/main/endpoints/umbel/docs/guides",
        "license": "MIT",
        "server": {
            "type": "binary",
            "entry_point": f"bin/{BINARY_NAME}",
            "mcp_config": {
                "command": f"${{__dirname}}/bin/{BINARY_NAME}",
                "args": [
                    "--workspace",
                    "${user_config.workspace}",
                    "serve",
                    "--stdio",
                    "--init-if-empty",
                ],
                "platform_overrides": platform_overrides,
            },
        },
        "compatibility": {
            "platforms": platforms,
        },
        "user_config": {
            "workspace": {
                "type": "directory",
                "title": "Workspace directory",
                "description": "Directory holding your Umbel workspace (initialized automatically if empty)",
                "required": True,
            }
        },
    }


def _resolve_ref(ref: str, root_schema: dict) -> dict:
    if not ref.startswith("#/"):
        raise ValueError(f"Unsupported external JSON Schema $ref: {ref!r}")
    node: object = root_schema
    for raw_part in ref[2:].split("/"):
        part = raw_part.replace("~1", "/").replace("~0", "~")
        if not isinstance(node, dict) or part not in node:
            raise ValueError(f"Unresolvable JSON Schema $ref: {ref!r}")
        node = node[part]
    if not isinstance(node, dict):
        raise ValueError(f"JSON Schema $ref {ref!r} did not resolve to an object")
    return node


def _check_json_type(value: object, expected: str) -> bool:
    if expected == "object":
        return isinstance(value, dict)
    if expected == "array":
        return isinstance(value, list)
    if expected == "string":
        return isinstance(value, str)
    if expected == "boolean":
        return isinstance(value, bool)
    if expected == "integer":
        return isinstance(value, int) and not isinstance(value, bool)
    if expected == "number":
        return isinstance(value, (int, float)) and not isinstance(value, bool)
    if expected == "null":
        return value is None
    raise ValueError(f"Unsupported JSON Schema type: {expected!r}")


def _check_format(value: str, fmt: str) -> bool:
    if fmt == "uri":
        parsed = urllib.parse.urlsplit(value)
        return bool(parsed.scheme) and bool(parsed.netloc or parsed.path) and not any(
            ch.isspace() for ch in value
        )
    if fmt == "email":
        return re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", value) is not None
    return True


_DRAFT7_SUPPORTED_KEYWORDS = frozenset({
    "$ref",
    "additionalProperties",
    "allOf",
    "anyOf",
    "const",
    "enum",
    "format",
    "items",
    "maxLength",
    "minLength",
    "not",
    "pattern",
    "properties",
    "required",
    "type",
})

_DRAFT7_ANNOTATION_KEYWORDS = frozenset({
    "$comment",
    "$id",
    "$schema",
    "default",
    "definitions",
    "description",
    "example",
    "examples",
    "title",
})

_DRAFT7_KNOWN_KEYWORDS = _DRAFT7_SUPPORTED_KEYWORDS | _DRAFT7_ANNOTATION_KEYWORDS


def _anchor_ecma_pattern(pattern: str) -> str:
    """Adapt an ECMA-262 Draft-07 regex for Python `re`: rewrite unescaped `$` outside character
    classes to `\\Z` (no trailing-newline match) and unescaped `\\d` to ASCII `0-9`/`[0-9]`."""
    out: list[str] = []
    i = 0
    n = len(pattern)
    in_class = False
    while i < n:
        ch = pattern[i]
        if ch == "\\" and i + 1 < n:
            esc = pattern[i + 1]
            if esc == "d":
                out.append("0-9" if in_class else "[0-9]")
            else:
                out.append(pattern[i : i + 2])
            i += 2
            continue
        if in_class:
            if ch == "]":
                in_class = False
            out.append(ch)
            i += 1
            continue
        if ch == "[":
            in_class = True
            out.append(ch)
            i += 1
            if i < n and pattern[i] == "^":
                out.append("^")
                i += 1
            if i < n and pattern[i] == "]":
                out.append("]")
                i += 1
            continue
        if ch == "$":
            out.append(r"\Z")
            i += 1
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def _assert_supported_draft7_schema(
    schema: object, path: str = "$", seen: set[int] | None = None
) -> None:
    if not isinstance(schema, dict):
        raise ValueError(f"{path}: unsupported non-object JSON Schema: {schema!r}")
    if seen is None:
        seen = set()
    schema_id = id(schema)
    if schema_id in seen:
        return
    seen.add(schema_id)

    unknown = sorted(set(schema.keys()) - _DRAFT7_KNOWN_KEYWORDS)
    if unknown:
        raise ValueError(
            f"{path}: unsupported JSON Schema Draft-07 keyword(s): {', '.join(unknown)}"
        )

    if "$ref" in schema:
        ref_siblings = sorted(set(schema.keys()) - {"$ref"} - _DRAFT7_ANNOTATION_KEYWORDS)
        if ref_siblings:
            raise ValueError(
                f"{path}: unsupported validation keyword(s) alongside $ref: {', '.join(ref_siblings)}"
            )

    if "pattern" in schema and not isinstance(schema["pattern"], str):
        raise ValueError(f"{path}: JSON Schema pattern must be a string, got {schema['pattern']!r}")

    for container in ("properties", "definitions"):
        if container in schema:
            mapping = schema[container]
            if not isinstance(mapping, dict):
                raise ValueError(f"{path}.{container}: expected an object")
            for key, sub in mapping.items():
                _assert_supported_draft7_schema(sub, f"{path}.{container}.{key}", seen)

    for combinator in ("allOf", "anyOf"):
        if combinator in schema:
            branches = schema[combinator]
            if not isinstance(branches, list):
                raise ValueError(f"{path}.{combinator}: expected a list")
            for idx, sub in enumerate(branches):
                _assert_supported_draft7_schema(sub, f"{path}.{combinator}[{idx}]", seen)

    if "not" in schema:
        _assert_supported_draft7_schema(schema["not"], f"{path}.not", seen)

    if "items" in schema:
        items = schema["items"]
        if not isinstance(items, dict):
            raise ValueError(
                f"{path}.items: unsupported non-object JSON Schema items: {items!r}"
            )
        _assert_supported_draft7_schema(items, f"{path}.items", seen)

    if "additionalProperties" in schema:
        additional = schema["additionalProperties"]
        if isinstance(additional, dict):
            _assert_supported_draft7_schema(additional, f"{path}.additionalProperties", seen)
        elif not isinstance(additional, bool):
            raise ValueError(
                f"{path}.additionalProperties: expected boolean or schema object, got {additional!r}"
            )


def _validate_draft7_node(
    instance: object, schema: dict, root_schema: dict, path: str = "$"
) -> None:
    if "$ref" in schema:
        target = _resolve_ref(schema["$ref"], root_schema)
        _validate_draft7_node(instance, target, root_schema, path)
        return

    if "allOf" in schema:
        for idx, sub in enumerate(schema["allOf"]):
            _validate_draft7_node(instance, sub, root_schema, f"{path}[allOf:{idx}]")

    if "anyOf" in schema:
        errors: list[str] = []
        matched = False
        for sub in schema["anyOf"]:
            try:
                _validate_draft7_node(instance, sub, root_schema, path)
                matched = True
                break
            except ValueError as err:
                errors.append(str(err))
        if not matched:
            raise ValueError(f"{path}: failed all anyOf branches: {'; '.join(errors)}")

    if "not" in schema:
        try:
            _validate_draft7_node(instance, schema["not"], root_schema, path)
        except ValueError:
            pass
        else:
            raise ValueError(f"{path}: matched forbidden 'not' schema")

    if "const" in schema and (
        type(instance) is not type(schema["const"]) or instance != schema["const"]
    ):
        raise ValueError(f"{path}: expected const {schema['const']!r}, got {instance!r}")

    if "enum" in schema:
        if not any(
            type(instance) is type(opt) and instance == opt for opt in schema["enum"]
        ):
            raise ValueError(f"{path}: value {instance!r} not in enum {schema['enum']!r}")

    if "type" in schema:
        expected_types = schema["type"] if isinstance(schema["type"], list) else [schema["type"]]
        if not any(_check_json_type(instance, t) for t in expected_types):
            raise ValueError(
                f"{path}: expected type {schema['type']!r}, got {type(instance).__name__} ({instance!r})"
            )

    if isinstance(instance, str):
        if "minLength" in schema and len(instance) < schema["minLength"]:
            raise ValueError(f"{path}: length {len(instance)} < minLength {schema['minLength']}")
        if "maxLength" in schema and len(instance) > schema["maxLength"]:
            raise ValueError(f"{path}: length {len(instance)} > maxLength {schema['maxLength']}")
        if (
            "pattern" in schema
            and re.search(_anchor_ecma_pattern(schema["pattern"]), instance) is None
        ):
            raise ValueError(f"{path}: {instance!r} does not match pattern {schema['pattern']!r}")
        if "format" in schema and not _check_format(instance, schema["format"]):
            raise ValueError(f"{path}: {instance!r} is not a valid {schema['format']}")

    if isinstance(instance, list):
        if "items" in schema and isinstance(schema["items"], dict):
            for idx, item in enumerate(instance):
                _validate_draft7_node(item, schema["items"], root_schema, f"{path}[{idx}]")

    if isinstance(instance, dict):
        props = schema.get("properties") or {}
        for req in schema.get("required") or []:
            if req not in instance:
                raise ValueError(f"{path}: missing required property {req!r}")
        additional = schema.get("additionalProperties", True)
        for key, val in instance.items():
            if key in props:
                _validate_draft7_node(val, props[key], root_schema, f"{path}.{key}")
            elif additional is False:
                raise ValueError(f"{path}: additional property {key!r} is not allowed")
            elif isinstance(additional, dict):
                _validate_draft7_node(val, additional, root_schema, f"{path}.{key}")


def validate_draft7(instance: object, schema: dict, root_schema: dict, path: str = "$") -> None:
    """Validate `instance` against a Draft-07 JSON Schema document using every keyword present in
    the vendored MCPB 0.3 and MCP Registry 2025-12-11 schemas."""
    _assert_supported_draft7_schema(schema, path)
    if root_schema is not schema:
        _assert_supported_draft7_schema(root_schema, "$")
    _validate_draft7_node(instance, schema, root_schema, path)


def validate_mcpb_manifest_schema(manifest: object, schema: dict) -> None:
    validate_draft7(manifest, schema, schema)
    if not isinstance(manifest, dict) or manifest.get("manifest_version") != "0.3":
        raise ValueError(
            f"MCPB manifest_version must be '0.3', got {manifest.get('manifest_version') if isinstance(manifest, dict) else manifest!r}"
        )


def build_bundle(
    *,
    root: Path,
    version: str,
    input_dir: Path,
    output_dir: Path,
    mtime: int,
    write_zip_fn,
) -> tuple[str, str, list[str]]:
    config, _ = umbel_targets.load_targets(root)
    desktop_entries = enabled_desktop_targets(config)
    if not any(platform == "darwin" for platform, _ in desktop_entries):
        raise ValueError(
            "Desktop bundle requires universal-apple-darwin to be enabled in umbel-targets.json"
        )

    output_dir.mkdir(parents=True, exist_ok=True)
    license_bytes = _read_regular_file(root / "LICENSE", "Repository LICENSE")
    manifest = build_mcpb_manifest(version, desktop_entries)
    manifest_bytes = (json.dumps(manifest, indent=2) + "\n").encode("utf-8")

    entries: list[tuple[str, bytes, int]] = [
        ("LICENSE", license_bytes, 0o644),
        ("manifest.json", manifest_bytes, 0o644),
    ]
    for _platform, target_entry in desktop_entries:
        arch_name = umbel_targets.archive_filename(config, target_entry, version)
        src_archive = input_dir / arch_name
        src_sha = input_dir / f"{arch_name}.sha256"
        _verify_sha256_sidecar(src_archive, src_sha)
        bin_bytes = extract_binary_from_archive(src_archive, target_entry, version, config)
        entries.append((f"bin/{BINARY_NAME}{target_entry['exeSuffix']}", bin_bytes, 0o755))

    bundle_name = f"{config['archivePrefix']}-{version}.mcpb"
    bundle_path = output_dir / bundle_name
    write_zip_fn(bundle_path, entries, mtime)
    bundle_sha = _sha256_file(bundle_path)
    (output_dir / f"{bundle_name}.sha256").write_text(
        f"{bundle_sha}  {bundle_name}\n", encoding="utf-8"
    )
    return bundle_name, bundle_sha, [platform for platform, _ in desktop_entries]


def inspect_bundle(
    *,
    root: Path,
    version: str,
    bundle_path: Path,
    archives_dir: Path | None,
    require_sidecar: bool,
) -> dict:
    config, _ = umbel_targets.load_targets(root)
    schema_bytes = _read_regular_file(root / MCPB_SCHEMA_REL, "Vendored MCPB 0.3 schema")
    actual_schema_sha = _sha256_bytes(schema_bytes)
    if actual_schema_sha != MCPB_SCHEMA_SHA256:
        raise ValueError(
            f"Vendored MCPB 0.3 schema SHA-256 drifted: {actual_schema_sha} != {MCPB_SCHEMA_SHA256}"
        )
    schema = json.loads(schema_bytes.decode("utf-8"))

    if not bundle_path.is_file() or bundle_path.is_symlink():
        raise ValueError(f"Missing desktop bundle: {bundle_path}")
    expected_name = f"{config['archivePrefix']}-{version}.mcpb"
    if bundle_path.name != expected_name:
        raise ValueError(
            f"Bundle filename {bundle_path.name!r} does not match expected {expected_name!r}"
        )
    sidecar = bundle_path.with_name(f"{bundle_path.name}.sha256")
    if sidecar.exists() or require_sidecar:
        bundle_sha = _verify_sha256_sidecar(bundle_path, sidecar)
    else:
        bundle_sha = _sha256_file(bundle_path)

    desktop_entries = enabled_desktop_targets(config)
    expected_platforms = [platform for platform, _ in desktop_entries]
    expected_members = {"LICENSE", "manifest.json"}
    expected_bins: dict[str, dict] = {}
    for _platform, entry in desktop_entries:
        rel = f"bin/{BINARY_NAME}{entry['exeSuffix']}"
        expected_members.add(rel)
        expected_bins[rel] = entry

    members_data: dict[str, bytes] = {}
    members_info: dict[str, zipfile.ZipInfo] = {}
    with zipfile.ZipFile(bundle_path, "r") as zf:
        members = zf.infolist()
        _safe_zip_members(members, label="bundle", allow_unicode_alias=False)
        for info in members:
            is_dir_name = info.is_dir()
            unix_type = (info.external_attr >> 16) & 0o170000
            if is_dir_name or unix_type == 0o040000:
                if not is_dir_name or unix_type not in (0, 0o040000) or info.file_size != 0:
                    raise ValueError(f"Unsafe bundle member: {info.filename}")
                with zf.open(info, "r") as fh:
                    if fh.read(1):
                        raise ValueError(f"Unsafe bundle member: {info.filename}")
                continue
            canonical = str(PurePosixPath(info.filename))
            members_data[canonical] = zf.read(info)
            members_info[canonical] = info

    if set(members_data.keys()) != expected_members:
        raise ValueError(
            f"Bundle members {sorted(members_data.keys())} do not match expected {sorted(expected_members)}"
        )

    expected_license = _read_regular_file(root / "LICENSE", "Repository LICENSE")
    if members_data["LICENSE"] != expected_license:
        raise ValueError("Bundle LICENSE differs from repository LICENSE")

    manifest = json.loads(members_data["manifest.json"].decode("utf-8"))
    validate_mcpb_manifest_schema(manifest, schema)

    if manifest["version"] != version:
        raise ValueError(f"Bundle manifest.version {manifest['version']!r} != {version!r}")
    if manifest["server"]["type"] != "binary":
        raise ValueError(f"Bundle server.type must be 'binary', got {manifest['server']['type']!r}")
    mcp_cfg = manifest["server"]["mcp_config"]
    if mcp_cfg["command"] != f"${{__dirname}}/bin/{BINARY_NAME}":
        raise ValueError(f"Unexpected bundle mcp_config.command: {mcp_cfg['command']!r}")
    expected_args = [
        "--workspace",
        "${user_config.workspace}",
        "serve",
        "--stdio",
        "--init-if-empty",
    ]
    if mcp_cfg.get("args") != expected_args:
        raise ValueError(f"Unexpected bundle mcp_config.args: {mcp_cfg.get('args')!r}")
    if manifest.get("compatibility", {}).get("platforms") != expected_platforms:
        raise ValueError(
            f"Bundle compatibility.platforms {manifest.get('compatibility', {}).get('platforms')!r} "
            f"!= enabled desktop platforms {expected_platforms!r}"
        )
    overrides = mcp_cfg.get("platform_overrides") or {}
    if sorted(overrides.keys()) != sorted(expected_platforms):
        raise ValueError(
            f"Bundle platform_overrides {sorted(overrides.keys())} != {sorted(expected_platforms)}"
        )
    for platform, entry in desktop_entries:
        expected_cmd = f"${{__dirname}}/bin/{BINARY_NAME}{entry['exeSuffix']}"
        if overrides[platform].get("command") != expected_cmd:
            raise ValueError(
                f"Bundle platform_overrides.{platform}.command {overrides[platform].get('command')!r} != {expected_cmd!r}"
            )
    ws_cfg = (manifest.get("user_config") or {}).get("workspace")
    if not isinstance(ws_cfg, dict) or ws_cfg.get("type") != "directory":
        raise ValueError(f"Bundle user_config.workspace must be type 'directory', got {ws_cfg!r}")

    for rel, entry in expected_bins.items():
        if not rel.lower().endswith(".exe"):
            info = members_info[rel]
            unix_mode = info.external_attr >> 16
            if info.create_system not in (3, 19) or (unix_mode & 0o111) == 0:
                raise ValueError(
                    f"Bundle binary {rel} is missing Unix execute permissions "
                    f"(create_system={info.create_system}, mode=0o{unix_mode & 0o777:03o})"
                )
        umbel_targets.verify_binary_format(
            members_data[rel], entry["binaryFormat"], f"{bundle_path}:{rel}"
        )
        if archives_dir is not None:
            arch_name = umbel_targets.archive_filename(config, entry, version)
            archive_bin = extract_binary_from_archive(
                archives_dir / arch_name, entry, version, config
            )
            if members_data[rel] != archive_bin:
                raise ValueError(f"Bundle binary {rel} is not byte-identical to archive {arch_name}")

    return {
        "bundle": bundle_path.name,
        "version": version,
        "platforms": expected_platforms,
        "sha256": bundle_sha,
    }


def validate_server_json(
    *,
    root: Path,
    crate_version: str,
    explicit_version: str | None,
    parse_semver_fn,
    require_non_prerelease: bool,
    dry_run: bool,
) -> dict:
    schema_bytes = _read_regular_file(
        root / SERVER_JSON_SCHEMA_REL, "Vendored server.schema.2025-12-11.json"
    )
    actual_schema_sha = _sha256_bytes(schema_bytes)
    if actual_schema_sha != SERVER_JSON_SCHEMA_SHA256:
        raise ValueError(
            f"Vendored server.schema.2025-12-11.json SHA-256 drifted: "
            f"{actual_schema_sha} != {SERVER_JSON_SCHEMA_SHA256}"
        )
    server_schema = json.loads(schema_bytes.decode("utf-8"))

    server_json = json.loads((root / SERVER_JSON_REL).read_text(encoding="utf-8"))
    validate_draft7(server_json, server_schema, server_schema)
    if not isinstance(server_json, dict):
        raise ValueError(f"{SERVER_JSON_REL} must be a JSON object")

    expected_version = explicit_version or crate_version
    _, pre = parse_semver_fn(expected_version)
    is_prerelease = bool(pre) or ("-" in expected_version)
    if require_non_prerelease and is_prerelease:
        raise ValueError(
            f"MCP Registry publication refused for prerelease version {expected_version!r} (contains '-')"
        )

    targets_cfg, _ = umbel_targets.load_targets(root)
    image_repo = targets_cfg["image"]["repository"]
    label_name = targets_cfg["image"]["labels"]["io.modelcontextprotocol.server.name"]
    containerfile = (root / CONTAINERFILE_REL).read_text(encoding="utf-8")
    inventory = json.loads((root / INVENTORY_REL).read_text(encoding="utf-8"))
    unit = next(
        (u for u in inventory.get("units", []) if u.get("id") == "umbel-first-party"), None
    )
    if unit is None:
        raise ValueError("inventory.json is missing umbel-first-party unit")
    if unit["distributions"][0]["manifest"] != MANIFEST_REL:
        raise ValueError(
            f"inventory.json umbel-first-party manifest mismatch: {unit['distributions'][0]['manifest']!r}"
        )

    if (
        server_json.get("$schema")
        != "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json"
    ):
        raise ValueError(f"Unexpected $schema in {SERVER_JSON_REL}: {server_json.get('$schema')!r}")
    if server_json.get("name") != SERVER_NAME or server_json.get("name") != label_name:
        raise ValueError(
            f"server.json name {server_json.get('name')!r} disagrees with {SERVER_NAME!r}/{label_name!r}"
        )
    if server_json.get("title") != SERVER_TITLE:
        raise ValueError(f"server.json title {server_json.get('title')!r} != {SERVER_TITLE!r}")
    if server_json.get("description") != SERVER_DESCRIPTION:
        raise ValueError(
            f"server.json description {server_json.get('description')!r} != {SERVER_DESCRIPTION!r}"
        )
    if f'org.opencontainers.image.description="{SERVER_DESCRIPTION}"' not in containerfile:
        raise ValueError("Containerfile org.opencontainers.image.description disagrees with server.json")
    if f'io.modelcontextprotocol.server.name="{label_name}"' not in containerfile:
        raise ValueError("Containerfile io.modelcontextprotocol.server.name disagrees with server.json")
    if server_json.get("version") != expected_version:
        raise ValueError(
            f"server.json version {server_json.get('version')!r} != expected {expected_version!r}"
        )
    if server_json.get("version") != crate_version and not explicit_version:
        raise ValueError(
            f"server.json version {server_json.get('version')!r} != Cargo.toml {crate_version!r}"
        )
    if "remotes" in server_json:
        raise ValueError(
            "server.json must not declare remotes (it describes the artifact, never a deployment)"
        )

    repo = server_json.get("repository")
    if repo != {
        "url": "https://github.com/lushly-dev/afd",
        "source": "github",
        "subfolder": "endpoints/umbel",
    }:
        raise ValueError(f"Unexpected server.json repository: {repo!r}")

    packages = server_json.get("packages")
    if not isinstance(packages, list) or len(packages) != 1:
        raise ValueError(
            f"server.json must declare exactly the OCI package while MCPB is unpublished, got {packages!r}"
        )
    oci = packages[0]
    expected_ident = f"{image_repo}:{expected_version}"
    if oci.get("registryType") != "oci" or oci.get("identifier") != expected_ident:
        raise ValueError(
            f"Unexpected OCI package in server.json: {oci!r} (expected identifier {expected_ident!r})"
        )
    if oci.get("runtimeHint") != "docker" or oci.get("transport") != {"type": "stdio"}:
        raise ValueError(f"Unexpected OCI runtimeHint/transport in server.json: {oci!r}")
    runtime_args = oci.get("runtimeArguments") or []
    if not any(
        isinstance(arg, dict)
        and arg.get("type") == "named"
        and arg.get("name") == "-v"
        and arg.get("value") == "umbel-data:/data"
        for arg in runtime_args
    ):
        raise ValueError(
            f"OCI package missing -v umbel-data:/data runtimeArgument: {runtime_args!r}"
        )
    pkg_args = oci.get("packageArguments") or []
    if [
        arg.get("value")
        for arg in pkg_args
        if isinstance(arg, dict) and arg.get("type") == "positional"
    ] != ["serve", "--stdio", "--init-if-empty"]:
        raise ValueError(
            f"OCI package missing serve --stdio --init-if-empty packageArguments: {pkg_args!r}"
        )

    return {
        "name": server_json["name"],
        "version": server_json["version"],
        "ociIdentifier": expected_ident,
        "eligibleForRegistry": not is_prerelease,
        "dryRun": bool(dry_run),
    }
