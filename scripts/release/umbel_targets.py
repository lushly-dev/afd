"""Shared Umbel release target table loader and per-target executable format checks.

Single source of truth: `scripts/release/umbel-targets.json` (phase 7 specification,
sections 3.1 to 3.3, D264; #4917).
"""

from __future__ import annotations

import json
from pathlib import Path
import struct

TARGETS_REL = "scripts/release/umbel-targets.json"

SUPPORTED_ARCHIVE_FORMATS = {"tar.gz", "zip"}
SUPPORTED_BINARY_FORMATS = {
    "elf-x86_64",
    "elf-aarch64",
    "macho-universal",
    "pe32plus-x86_64",
}

_FAT_MAGIC = 0xCAFEBABE
_FAT_MAGIC_64 = 0xCAFEBABF
_MH_MAGIC_64 = 0xFEEDFACF
_CPU_TYPE_X86_64 = 0x01000007
_CPU_TYPE_ARM64 = 0x0100000C
_REQUIRED_MACHO_CPUS = {_CPU_TYPE_X86_64, _CPU_TYPE_ARM64}

_PE_MACHINE_AMD64 = 0x8664
_PE32PLUS_MAGIC = 0x020B


def _require(condition: bool, message: str) -> None:
    if not condition:
        raise ValueError(message)


def parse_targets_bytes(raw: bytes) -> dict:
    """Parse and validate `scripts/release/umbel-targets.json`."""
    data = json.loads(raw.decode("utf-8"))
    _require(isinstance(data, dict), f"{TARGETS_REL}: root must be a JSON object")
    _require(
        data.get("schemaVersion") == 1,
        f"{TARGETS_REL}: unsupported schemaVersion {data.get('schemaVersion')!r}",
    )
    archive_prefix = data.get("archivePrefix")
    _require(
        isinstance(archive_prefix, str) and bool(archive_prefix),
        f"{TARGETS_REL}: archivePrefix must be a non-empty string",
    )
    binaries = data.get("binaries")
    _require(
        isinstance(binaries, list)
        and len(binaries) >= 1
        and all(isinstance(item, str) and bool(item) for item in binaries),
        f"{TARGETS_REL}: binaries must be a non-empty list of strings",
    )
    files = data.get("files")
    _require(
        isinstance(files, list)
        and all(isinstance(item, str) and bool(item) for item in files),
        f"{TARGETS_REL}: files must be a list of strings",
    )
    image = data.get("image")
    _require(isinstance(image, dict), f"{TARGETS_REL}: image must be a JSON object")
    for field in ("repository", "indexFilePrefix", "binary", "binaryPath", "user"):
        _require(
            isinstance(image.get(field), str) and bool(image.get(field)),
            f"{TARGETS_REL}: image.{field} must be a non-empty string",
        )
    _require(
        image["binary"] in binaries,
        f"{TARGETS_REL}: image.binary ({image['binary']!r}) must be listed in binaries ({binaries!r})",
    )
    _require(
        isinstance(image.get("entrypoint"), list)
        and len(image["entrypoint"]) >= 1
        and all(isinstance(item, str) and bool(item) for item in image["entrypoint"]),
        f"{TARGETS_REL}: image.entrypoint must be a non-empty list of strings",
    )
    _require(
        isinstance(image.get("env"), list)
        and all(isinstance(item, str) and bool(item) for item in image["env"]),
        f"{TARGETS_REL}: image.env must be a list of strings",
    )
    _require(
        isinstance(image.get("labels"), dict)
        and all(
            isinstance(k, str) and bool(k) and isinstance(v, str) and bool(v)
            for k, v in image["labels"].items()
        ),
        f"{TARGETS_REL}: image.labels must be a string-to-string mapping",
    )
    _require(
        isinstance(image.get("exposedPorts"), list)
        and all(isinstance(item, str) and bool(item) for item in image["exposedPorts"]),
        f"{TARGETS_REL}: image.exposedPorts must be a list of strings",
    )

    targets = data.get("targets")
    _require(
        isinstance(targets, list) and len(targets) >= 1,
        f"{TARGETS_REL}: targets must be a non-empty list",
    )
    seen_targets: set[str] = set()
    seen_platforms: set[str] = set()
    for entry in targets:
        _require(isinstance(entry, dict), f"{TARGETS_REL}: target entry must be an object")
        triple = entry.get("target")
        _require(
            isinstance(triple, str) and bool(triple),
            f"{TARGETS_REL}: target must be a non-empty string",
        )
        _require(triple not in seen_targets, f"{TARGETS_REL}: duplicate target {triple!r}")
        seen_targets.add(triple)
        _require(
            isinstance(entry.get("enabled"), bool),
            f"{TARGETS_REL}: {triple}: enabled must be a boolean",
        )
        _require(
            isinstance(entry.get("runner"), str) and bool(entry.get("runner")),
            f"{TARGETS_REL}: {triple}: runner must be a non-empty string",
        )
        smoke_runners = entry.get("smokeRunners")
        _require(
            isinstance(smoke_runners, list)
            and len(smoke_runners) >= 1
            and all(isinstance(r, str) and bool(r) for r in smoke_runners),
            f"{TARGETS_REL}: {triple}: smokeRunners must be a non-empty list of strings",
        )
        _require(
            entry.get("archiveFormat") in SUPPORTED_ARCHIVE_FORMATS,
            f"{TARGETS_REL}: {triple}: unsupported archiveFormat {entry.get('archiveFormat')!r}",
        )
        _require(
            entry.get("binaryFormat") in SUPPORTED_BINARY_FORMATS,
            f"{TARGETS_REL}: {triple}: unsupported binaryFormat {entry.get('binaryFormat')!r}",
        )
        _require(
            isinstance(entry.get("exeSuffix"), str),
            f"{TARGETS_REL}: {triple}: exeSuffix must be a string",
        )
        cargo_targets = entry.get("cargoTargets")
        _require(
            isinstance(cargo_targets, list)
            and len(cargo_targets) >= 1
            and all(isinstance(ct, str) and bool(ct) for ct in cargo_targets),
            f"{TARGETS_REL}: {triple}: cargoTargets must be a non-empty list of strings",
        )
        features = entry.get("features")
        _require(
            isinstance(features, list)
            and all(isinstance(f, str) and bool(f) for f in features),
            f"{TARGETS_REL}: {triple}: features must be a list of strings",
        )
        oci_platform = entry.get("ociPlatform")
        if oci_platform is not None:
            _require(
                isinstance(oci_platform, dict)
                and isinstance(oci_platform.get("os"), str)
                and bool(oci_platform.get("os"))
                and isinstance(oci_platform.get("architecture"), str)
                and bool(oci_platform.get("architecture")),
                f"{TARGETS_REL}: {triple}: ociPlatform must be null or {{os, architecture}}",
            )
            key = f"{oci_platform['os']}/{oci_platform['architecture']}"
            _require(
                key not in seen_platforms,
                f"{TARGETS_REL}: duplicate ociPlatform {key!r}",
            )
            seen_platforms.add(key)

    return data


def load_targets(root: Path) -> tuple[dict, bytes]:
    """Read and validate `scripts/release/umbel-targets.json` from `root`."""
    path = root / TARGETS_REL
    _require(path.is_file() and not path.is_symlink(), f"Missing target table: {path}")
    raw = path.read_bytes()
    return parse_targets_bytes(raw), raw


def enabled_targets(config: dict) -> list[dict]:
    targets = [entry for entry in config["targets"] if entry["enabled"]]
    _require(len(targets) >= 1, f"{TARGETS_REL}: at least one target must be enabled")
    return targets


def enabled_oci_targets(config: dict) -> list[dict]:
    targets = [entry for entry in enabled_targets(config) if entry["ociPlatform"] is not None]
    _require(len(targets) >= 1, f"{TARGETS_REL}: at least one OCI platform target must be enabled")
    return targets


def target_by_name(config: dict, triple: str) -> dict:
    for entry in config["targets"]:
        if entry["target"] == triple:
            return entry
    known = ", ".join(entry["target"] for entry in config["targets"])
    raise ValueError(f"Unknown Umbel release target {triple!r} (expected one of: {known})")


def archive_stem(config: dict, target_entry: dict, version: str) -> str:
    return f"{config['archivePrefix']}-{version}-{target_entry['target']}"


def archive_filename(config: dict, target_entry: dict, version: str) -> str:
    return f"{archive_stem(config, target_entry, version)}.{target_entry['archiveFormat']}"


def oci_platform_key(oci_platform: dict) -> str:
    return f"{oci_platform['os']}/{oci_platform['architecture']}"


def oci_platform_tar_filename(config: dict, oci_platform: dict, version: str) -> str:
    prefix = config["image"]["indexFilePrefix"]
    return f"{prefix}-{version}-{oci_platform['os']}-{oci_platform['architecture']}.oci.tar"


def oci_index_tar_filename(config: dict, version: str) -> str:
    prefix = config["image"]["indexFilePrefix"]
    return f"{prefix}-{version}-oci-index.tar"


def expected_archive_entries(config: dict, target_entry: dict, version: str) -> set[str]:
    stem = archive_stem(config, target_entry, version)
    suffix = target_entry["exeSuffix"]
    entries = {f"{stem}/{name}{suffix}" for name in config["binaries"]}
    entries.update(f"{stem}/{name}" for name in config["files"])
    return entries


def verify_binary_format(data: bytes, binary_format: str, label: str) -> None:
    """Verify that `data` matches the exact executable header expected for `binary_format`."""
    if binary_format == "elf-x86_64":
        _verify_elf(data, expected_machine=62, arch_name="x86_64", label=label)
    elif binary_format == "elf-aarch64":
        _verify_elf(data, expected_machine=183, arch_name="aarch64", label=label)
    elif binary_format == "macho-universal":
        _verify_macho_universal(data, label=label)
    elif binary_format == "pe32plus-x86_64":
        _verify_pe32plus_x86_64(data, label=label)
    else:
        raise ValueError(f"{label}: unsupported binaryFormat {binary_format!r}")


def _verify_elf(data: bytes, *, expected_machine: int, arch_name: str, label: str) -> None:
    _require(len(data) >= 20 and data[:4] == b"\x7fELF", f"{label}: expected an ELF executable")
    _require(
        data[4] == 2 and data[5] == 1,
        f"{label}: expected a 64-bit little-endian {arch_name} ELF executable",
    )
    machine = struct.unpack_from("<H", data, 18)[0]
    _require(
        machine == expected_machine,
        f"{label}: expected a 64-bit little-endian {arch_name} ELF executable (e_machine={expected_machine}, got {machine})",
    )


def _verify_macho_universal(data: bytes, *, label: str) -> None:
    _require(len(data) >= 8, f"{label}: expected a Mach-O universal binary")
    magic, nfat_arch = struct.unpack_from(">II", data, 0)
    _require(
        magic in (_FAT_MAGIC, _FAT_MAGIC_64),
        f"{label}: expected a Mach-O universal fat binary (magic 0xCAFEBABE/0xCAFEBABF)",
    )
    _require(
        2 <= nfat_arch <= 16,
        f"{label}: Mach-O universal binary must contain at least 2 architecture slices (got {nfat_arch})",
    )
    is_64 = magic == _FAT_MAGIC_64
    entry_size = 32 if is_64 else 20
    header_end = 8 + nfat_arch * entry_size
    _require(
        len(data) >= header_end,
        f"{label}: truncated Mach-O universal header",
    )
    seen_cpus: set[int] = set()
    for idx in range(nfat_arch):
        entry_off = 8 + idx * entry_size
        if is_64:
            cputype, _cpusubtype, offset, size, _align, _reserved = struct.unpack_from(
                ">IIQQII", data, entry_off
            )
        else:
            cputype, _cpusubtype, offset, size, _align = struct.unpack_from(
                ">IIIII", data, entry_off
            )
        _require(
            cputype not in seen_cpus,
            f"{label}: Mach-O universal binary has duplicate cputype 0x{cputype:08x}",
        )
        seen_cpus.add(cputype)
        _require(
            offset >= header_end and size >= 32 and offset + size <= len(data),
            f"{label}: Mach-O universal slice 0x{cputype:08x} has invalid bounds ({offset}+{size} > {len(data)})",
        )
        slice_magic, slice_cpu = struct.unpack_from("<II", data, offset)
        _require(
            slice_magic == _MH_MAGIC_64,
            f"{label}: Mach-O universal slice 0x{cputype:08x} is not a 64-bit little-endian Mach-O header",
        )
        _require(
            slice_cpu == cputype,
            f"{label}: Mach-O universal slice cputype mismatch (fat=0x{cputype:08x}, slice=0x{slice_cpu:08x})",
        )
    _require(
        seen_cpus == _REQUIRED_MACHO_CPUS,
        f"{label}: Mach-O universal binary must contain exact arm64 and x86_64 slices "
        f"(got {[hex(c) for c in sorted(seen_cpus)]})",
    )


def _verify_pe32plus_x86_64(data: bytes, *, label: str) -> None:
    _require(len(data) >= 64 and data[:2] == b"MZ", f"{label}: expected a Windows PE32+ x86_64 executable (MZ header)")
    e_lfanew = struct.unpack_from("<I", data, 0x3C)[0]
    _require(
        e_lfanew >= 64 and e_lfanew + 26 <= len(data),
        f"{label}: invalid PE header offset e_lfanew={e_lfanew}",
    )
    _require(
        data[e_lfanew : e_lfanew + 4] == b"PE\x00\x00",
        f"{label}: expected PE\\0\\0 signature at offset {e_lfanew}",
    )
    machine = struct.unpack_from("<H", data, e_lfanew + 4)[0]
    _require(
        machine == _PE_MACHINE_AMD64,
        f"{label}: expected PE32+ x86_64 machine 0x{_PE_MACHINE_AMD64:04x}, got 0x{machine:04x}",
    )
    opt_header_size = struct.unpack_from("<H", data, e_lfanew + 20)[0]
    _require(
        opt_header_size >= 2 and e_lfanew + 24 + opt_header_size <= len(data),
        f"{label}: truncated PE optional header (size={opt_header_size})",
    )
    opt_magic = struct.unpack_from("<H", data, e_lfanew + 24)[0]
    _require(
        opt_magic == _PE32PLUS_MAGIC,
        f"{label}: expected PE32+ optional header magic 0x{_PE32PLUS_MAGIC:04x}, got 0x{opt_magic:04x}",
    )
