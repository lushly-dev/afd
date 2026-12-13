"""Standalone #5080 proof. Only temporary Git objects and synthetic journal entries exist here."""

import hashlib
import json
import os
import subprocess
from dataclasses import dataclass, fields, replace
from pathlib import Path
from tempfile import TemporaryDirectory

import pytest

BRANCH = "refs/heads/retained"
ISSUES = (17, 28)


def git(repo: Path, *args: str) -> str:
    # Do not inherit a checkout, alternates, configuration, credentials or hooks from the runner.
    env = {k: os.environ[k] for k in ("PATH", "SystemRoot") if k in os.environ}
    env.update(
        GIT_CONFIG_NOSYSTEM="1",
        GIT_CONFIG_GLOBAL=os.devnull,
        GIT_ALLOW_PROTOCOL="file",
        GIT_TERMINAL_PROMPT="0",
        GIT_NO_REPLACE_OBJECTS="1",
    )
    return subprocess.run(
        ["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", *args],
        cwd=repo,
        env=env,
        capture_output=True,
        check=True,
        text=True,
        timeout=15,
    ).stdout.strip()


def empty_repo(directory: Path) -> Path:
    directory.mkdir()
    git(directory, "init", "-q", "--template=", "--initial-branch=empty")
    return directory


@dataclass(frozen=True)
class Assignment:
    # Only these non-secret fields cross the simulated loss boundary.
    head: str
    tree: str
    version: int = 1
    repo: str = "example/repo"
    branch: str = BRANCH
    issues: tuple[int, ...] = ISSUES
    owner: str = "thread-1"
    writer: str = "writer-id-7"
    worktree: str = "checkout-3"
    machine: str = "host-1"
    claim: str = "claim-incarnation-4"
    lease: str = "2026-12-14T00:00:00Z"
    run: int = 26
    plan: str = "plan-1"
    scope: str = "proposal-v2"
    operation: str = "hold-9"
    generation: int = 9

    def encode(self) -> bytes:
        return json.dumps(vars(self), sort_keys=True, separators=(",", ":")).encode()

    def digest(self) -> str:
        return hashlib.sha256(self.encode()).hexdigest()


@dataclass(frozen=True)
class Journal:
    operation: str
    generation: int
    digest: str
    state: str


@dataclass(frozen=True)
class Retained:
    bundle: Path
    manifest: bytes
    receipt: Journal | None


def recover(
    destination: Path, saved: Retained, pin: Journal, current: Journal | None
) -> Assignment | None:
    """Read the independently held assignment and latest journal. Never issue a transition."""
    if (
        pin.state != "held"
        or current != pin
        or saved.receipt != pin
        or hashlib.sha256(saved.manifest).hexdigest() != pin.digest
    ):
        return None
    try:
        record = json.loads(saved.manifest)
        if not isinstance(record, dict) or set(record) != {
            field.name for field in fields(Assignment)
        }:
            return None
        record["issues"] = tuple(record["issues"])
        expected = Assignment(**record)
        if (
            expected.version != 1
            or expected.encode() != saved.manifest
            or expected.operation != pin.operation
            or expected.generation != pin.generation
        ):
            return None
        repo = empty_repo(destination)
        git(repo, "bundle", "verify", str(saved.bundle))
        git(repo, "fetch", "--no-tags", str(saved.bundle), f"{BRANCH}:{BRANCH}")
        git(repo, "fsck", "--full", "--strict", "--no-reflogs")
        head = git(repo, "rev-parse", f"{BRANCH}^{{commit}}")
        tree = git(repo, "rev-parse", f"{BRANCH}^{{tree}}")
    except (OSError, subprocess.SubprocessError, ValueError, TypeError):
        return None
    if (BRANCH, head, tree) != (expected.branch, expected.head, expected.tree):
        return None
    return expected


@pytest.fixture
def checkpoint(tmp_path: Path) -> tuple[Assignment, Retained, Journal]:
    base = tmp_path / "base.bundle"
    bundle = tmp_path / "child.bundle"
    manifest = tmp_path / "assignment.json"
    receipt = tmp_path / "receipt.json"
    with TemporaryDirectory(dir=tmp_path) as local:
        source = empty_repo(Path(local) / "source")
        git(source, "switch", "-c", "retained")
        git(source, "commit", "--allow-empty", "-m", "base")
        git(source, "bundle", "create", str(base), BRANCH)
        (source / "proof").write_text("unpublished", encoding="utf-8")
        git(source, "add", "proof")
        git(source, "commit", "-m", "child")
        expected = Assignment(
            git(source, "rev-parse", BRANCH), git(source, "rev-parse", "HEAD^{tree}")
        )
        journal = Journal(expected.operation, expected.generation, expected.digest(), "held")
        manifest.write_bytes(expected.encode())
        receipt.write_text(json.dumps(vars(journal)), encoding="utf-8")
        git(source, "bundle", "create", str(bundle), BRANCH)
        git(source, "bundle", "create", str(Path(local) / "upload"), BRANCH)
        (Path(local) / "local-state").write_bytes(expected.encode())
        git(source, "commit", "--allow-empty", "-m", "same tree, different parent")
        assert git(source, "rev-parse", "HEAD^{tree}") == expected.tree
        git(source, "bundle", "create", str(tmp_path / "substitute.bundle"), BRANCH)
    assert not source.parent.exists()
    saved = Retained(bundle, manifest.read_bytes(), Journal(**json.loads(receipt.read_bytes())))
    return expected, saved, journal


def test_unpublished_child(tmp_path, checkpoint):
    expected, saved, journal = checkpoint
    base = replace(saved, bundle=tmp_path / "base.bundle")
    assert recover(tmp_path / "base", base, journal, journal) is None
    assert git(tmp_path / "base", "rev-parse", BRANCH) != expected.head
    substitute = replace(saved, bundle=tmp_path / "substitute.bundle")
    assert recover(tmp_path / "wrong", substitute, journal, journal) is None
    assert git(tmp_path / "wrong", "rev-parse", "retained^{tree}") == expected.tree

    restored = tmp_path / "restored"
    assert recover(restored, saved, journal, journal) == expected
    assert git(restored, "show", "retained:proof") == "unpublished"
    assert not (restored / ".git/objects/info/alternates").exists()
    assert git(restored, "remote") == ""


def test_missing_or_truncated_objects(tmp_path, checkpoint):
    _, saved, journal = checkpoint
    damaged = tmp_path / "partial.bundle"
    partial = replace(saved, bundle=damaged)
    assert recover(tmp_path / "missing", partial, journal, journal) is None
    damaged.write_bytes(saved.bundle.read_bytes()[:-32])
    assert recover(tmp_path / "truncated", partial, journal, journal) is None


def test_original_assignment_is_pinned_independently(tmp_path, checkpoint):
    expected, saved, journal = checkpoint
    destination = tmp_path / "restore"
    for key, value in vars(expected).items():
        changed = {**vars(expected), key: [17] if key == "issues" else f"{value}-other"}
        # Even a self-consistent replacement record cannot override the original pin.
        manifest = json.dumps(changed, sort_keys=True, separators=(",", ":")).encode()
        assert recover(destination, replace(saved, manifest=manifest), journal, journal) is None
        swapped = replace(journal, digest=hashlib.sha256(manifest).hexdigest())
        assert (
            recover(destination, Retained(saved.bundle, manifest, swapped), journal, swapped)
            is None
        )
    for manifest in (b"", saved.manifest[:-1], b'{"version":1}', saved.manifest + b"extra"):
        assert recover(destination, replace(saved, manifest=manifest), journal, journal) is None
    assert not destination.exists()


def test_even_pinned_metadata_must_follow_the_allowlist(tmp_path, checkpoint):
    expected, saved, journal = checkpoint
    malformed = [
        b"",
        saved.manifest[:-1],
        b'{"version":1}',
        saved.manifest + b"extra",
        b" " + saved.manifest,
    ]
    for change in ({"version": 2}, {"extra": "opaque"}, {"operation": "other"}, {"generation": 8}):
        malformed.append(
            json.dumps({**vars(expected), **change}, sort_keys=True, separators=(",", ":")).encode()
        )
    for data in malformed:
        pin = replace(journal, digest=hashlib.sha256(data).hexdigest())
        assert recover(tmp_path / "restore", Retained(saved.bundle, data, pin), pin, pin) is None
    assert not (tmp_path / "restore").exists()


def test_lost_reply_only_reconciles_the_same_committed_hold(tmp_path, checkpoint):
    expected, saved, journal = checkpoint
    destination = tmp_path / "restore"
    for state in ("prepared", "resumed"):
        non_held = replace(journal, state=state)
        assert recover(destination, replace(saved, receipt=non_held), non_held, non_held) is None
    for invalid in (
        None,
        replace(journal, state="prepared"),
        replace(journal, operation="other"),
        replace(journal, generation=8),
        replace(journal, digest="wrong"),
        replace(journal, state="resumed", generation=10),
    ):
        assert recover(destination, saved, journal, invalid) is None
        assert recover(destination, replace(saved, receipt=invalid), journal, journal) is None
    assert not destination.exists()
    # Two readers after a lost response recover one existing operation, with no journal writes.
    before = saved.bundle.read_bytes()
    assert recover(destination, saved, journal, journal) == expected
    assert recover(tmp_path / "recheck", saved, journal, journal) == expected
    assert saved.bundle.read_bytes() == before
    assert saved.receipt == journal
