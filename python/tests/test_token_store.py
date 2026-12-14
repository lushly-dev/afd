"""Tests for the separate owner-only OAuth token store (``spec/authorization.md``, M9.4).

Mirrors ``packages/cli/src/token-store.test.ts``.
"""

from __future__ import annotations

import json
import os
import stat
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

import pytest

from afd.cli.token_store import (
    TOKEN_FILE_MODE,
    StoredOAuthToken,
    TokenStoreError,
    clear_stored_tokens,
    delete_stored_token,
    delete_stored_token_if_refresh_matches_unlocked,
    get_stored_token,
    get_token_store_path,
    list_stored_tokens,
    read_secret_file,
    read_token_store,
    restrict_state_file,
    restrict_windows_acl,
    save_stored_token,
    with_token_store_lock,
)


def _make_private(file_path: Path) -> None:
    if sys.platform == "win32":
        restrict_windows_acl(file_path)
    else:
        os.chmod(file_path, TOKEN_FILE_MODE)


def _make_entry(**overrides: Any) -> StoredOAuthToken:
    defaults: dict[str, Any] = {
        "resource": "https://loam.example.com/mcp",
        "issuer": "https://auth.example.com",
        "token_endpoint": "https://auth.example.com/oauth2/token",
        "client_id": "https://afd.dev/oauth/cli-client.json",
        "client_auth_method": "none",
        "access_token": "eyJhbGciOiJFZERTQSJ9.access-token.sig",
        "refresh_token": "rt-secret-refresh-token",
        "expires_at": 1_900_000_000,
        "scope": "loam:read loam:write offline_access",
        "updated_at": "2026-11-24T00:00:00Z",
    }
    defaults.update(overrides)
    return StoredOAuthToken(**defaults)


@pytest.fixture
def private_dir(tmp_path: Path) -> Path:
    d = tmp_path / "afd-private"
    d.mkdir(mode=0o700)
    if sys.platform != "win32":
        os.chmod(d, 0o700)
    return d


def test_stores_tokens_separately_from_state_file(private_dir: Path) -> None:
    state_path = private_dir / "state.json"
    state_path.write_text(json.dumps({"server": "https://loam.example.com/mcp"}))
    store_path = get_token_store_path(state_path)

    assert store_path == private_dir / "tokens.json"
    assert store_path != state_path

    entry = _make_entry()
    save_stored_token(entry, store_path)

    state_text = state_path.read_text()
    assert entry.access_token not in state_text
    assert entry.refresh_token not in state_text
    assert entry.access_token not in repr(entry)
    assert entry.refresh_token not in repr(entry)

    fetched = get_stored_token("HTTPS://LOAM.EXAMPLE.COM/mcp?ignored=1#frag", store_path)
    assert fetched == entry


def test_isolates_by_canonical_resource_ignores_mismatched_keys_and_redacts_summaries(
    private_dir: Path,
) -> None:
    store_path = private_dir / "tokens.json"
    a = _make_entry(
        resource="https://a.example.com/mcp",
        access_token="tok-a-secret",
        refresh_token="rt-a-secret",
    )
    b = _make_entry(
        resource="https://b.example.com/mcp",
        access_token="tok-b-secret",
        refresh_token=None,
    )
    save_stored_token(a, store_path)
    save_stored_token(b, store_path)

    fetched_a = get_stored_token("https://a.example.com/mcp", store_path)
    fetched_b = get_stored_token("https://b.example.com/mcp", store_path)
    assert fetched_a is not None and fetched_a.access_token == "tok-a-secret"
    assert fetched_b is not None and fetched_b.access_token == "tok-b-secret"
    assert get_stored_token("https://c.example.com/mcp", store_path) is None
    assert get_stored_token("not a url", store_path) is None

    summaries = list_stored_tokens(store_path)
    assert len(summaries) == 2
    assert summaries[0].resource == "https://a.example.com/mcp"
    assert summaries[0].has_refresh_token is True
    assert summaries[1].resource == "https://b.example.com/mcp"
    assert summaries[1].has_refresh_token is False

    serialized = json.dumps([s.to_wire() for s in summaries])
    assert "tok-a-secret" not in serialized
    assert "rt-a-secret" not in serialized
    assert "tok-b-secret" not in serialized

    # Tampered entry whose key does not match entry.resource is ignored on read.
    tampered = {
        "version": 1,
        "entries": {
            "https://victim.example.com/mcp": _make_entry(
                resource="https://other.example.com/mcp"
            ).to_wire(),
        },
    }
    store_path.write_text(json.dumps(tampered))
    _make_private(store_path)
    assert get_stored_token("https://victim.example.com/mcp", store_path) is None


def test_deletes_individual_entries_conditional_refresh_and_clears_all(private_dir: Path) -> None:
    store_path = private_dir / "tokens.json"
    save_stored_token(
        _make_entry(resource="https://a.example.com/mcp", refresh_token="rt-1"), store_path
    )
    save_stored_token(_make_entry(resource="https://b.example.com/mcp"), store_path)

    # Conditional delete does not remove when refresh token does not match.
    assert (
        delete_stored_token_if_refresh_matches_unlocked(
            "https://a.example.com/mcp", "rt-stale", store_path
        )
        is False
    )
    assert get_stored_token("https://a.example.com/mcp", store_path) is not None

    # Conditional delete removes when refresh token matches.
    assert (
        delete_stored_token_if_refresh_matches_unlocked(
            "https://a.example.com/mcp", "rt-1", store_path
        )
        is True
    )
    assert get_stored_token("https://a.example.com/mcp", store_path) is None
    assert delete_stored_token("https://a.example.com/mcp", store_path) is False

    assert clear_stored_tokens(store_path) == 1
    assert clear_stored_tokens(store_path) == 0
    assert list_stored_tokens(store_path) == []


def test_refuses_corrupted_or_unsupported_version_token_files(private_dir: Path) -> None:
    store_path = private_dir / "tokens.json"
    store_path.write_text("not-json")
    _make_private(store_path)
    with pytest.raises(TokenStoreError, match="not valid JSON"):
        read_token_store(store_path)

    store_path.write_text(json.dumps({"version": 99, "entries": {}}))
    _make_private(store_path)
    with pytest.raises(TokenStoreError, match="unsupported format or version"):
        read_token_store(store_path)


def test_reads_client_secret_file_and_strips_one_trailing_newline(private_dir: Path) -> None:
    secret_path = private_dir / "client.secret"
    secret_path.write_bytes(b"super-secret-value\r\n")
    _make_private(secret_path)
    assert read_secret_file(secret_path) == "super-secret-value"

    empty_path = private_dir / "empty.secret"
    empty_path.write_bytes(b"\n")
    _make_private(empty_path)
    with pytest.raises(TokenStoreError, match="is empty"):
        read_secret_file(empty_path)

    with pytest.raises(TokenStoreError, match="cannot be read"):
        read_secret_file(private_dir / "missing.secret")


def test_os_lock_acquires_over_leftover_lockfile_and_blocks_concurrent_holder(
    private_dir: Path,
) -> None:
    store_path = private_dir / "tokens.json"
    lock_path = Path(f"{store_path}.lock")
    lock_path.write_text("99999:0\n")
    old_time = time.time() - 60.0
    os.utime(lock_path, (old_time, old_time))

    ran = with_token_store_lock(store_path, lambda: "ok")
    assert ran == "ok"
    # Live lockfile is kept in place for OS-enforced flock/msvcrt locking (never unlinked).
    assert lock_path.exists()

    import threading

    entered = threading.Event()
    release = threading.Event()
    errors: list[BaseException] = []

    def holder() -> None:
        try:

            def _hold() -> None:
                entered.set()
                release.wait(timeout=5.0)

            with_token_store_lock(store_path, _hold, timeout_s=2.0)
        except BaseException as exc:  # pragma: no cover - defensive
            errors.append(exc)

    thread = threading.Thread(target=holder)
    thread.start()
    try:
        assert entered.wait(timeout=2.0)
        with pytest.raises(TokenStoreError, match="Timed out waiting for OAuth token store lock"):
            with_token_store_lock(store_path, lambda: "should-not-run", timeout_s=0.1)
    finally:
        release.set()
        thread.join(timeout=5.0)
    assert errors == []


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX file permission semantics")
def test_posix_enforces_0600_file_0700_dir_and_refuses_symlinks(private_dir: Path) -> None:
    store_path = private_dir / "tokens.json"
    save_stored_token(_make_entry(), store_path)
    assert stat.S_IMODE(os.stat(store_path).st_mode) == 0o600

    os.chmod(store_path, 0o644)
    with pytest.raises(TokenStoreError, match="overly broad permissions") as exc_info:
        read_token_store(store_path)
    assert "chmod 600" in exc_info.value.suggestion
    os.chmod(store_path, 0o600)

    # Group-readable parent directory is refused on read, and restrict_state_file narrows it to 0700.
    os.chmod(private_dir, 0o755)
    with pytest.raises(TokenStoreError, match="overly broad permissions") as dir_exc:
        read_token_store(store_path)
    assert "chmod 700" in dir_exc.value.suggestion
    (private_dir / "state.json").write_text("{}")
    with pytest.raises(TokenStoreError, match="overly broad permissions"):
        get_stored_token("https://loam.example.com/mcp", store_path)

    restrict_state_file(private_dir / "state.json")
    assert stat.S_IMODE(os.stat(private_dir).st_mode) == 0o700
    assert "https://loam.example.com/mcp" in read_token_store(store_path).entries

    # Symlinked token file is refused.
    link_path = private_dir / "link-tokens.json"
    target_path = private_dir / "real-tokens.json"
    target_path.write_text(json.dumps({"version": 1, "entries": {}}))
    os.chmod(target_path, 0o600)
    os.symlink(target_path, link_path)
    with pytest.raises(TokenStoreError, match="regular file"):
        read_token_store(link_path)

    # A dangling store is not a state-only profile. Never silently connect anonymously.
    target_path.unlink()
    with pytest.raises(TokenStoreError, match="regular file"):
        get_stored_token("https://loam.example.com/mcp", link_path)

    # Group-readable client secret file is refused.
    loose_secret = private_dir / "loose.secret"
    loose_secret.write_text("secret")
    os.chmod(loose_secret, 0o644)
    with pytest.raises(TokenStoreError, match="overly broad permissions"):
        read_secret_file(loose_secret)


@pytest.mark.skipif(sys.platform != "win32", reason="Windows ACL semantics")
def test_windows_enforces_private_acls(private_dir: Path) -> None:
    store_path = private_dir / "tokens.json"
    save_stored_token(_make_entry(), store_path)
    assert "https://loam.example.com/mcp" in read_token_store(store_path).entries

    root = os.environ.get("SYSTEMROOT")
    icacls = str(Path(root) / "System32" / "icacls.exe") if root else "icacls.exe"
    subprocess.run([icacls, str(store_path), "/grant", "*S-1-1-0:(R)"], check=True)
    with pytest.raises(TokenStoreError, match="overly broad Windows permissions"):
        read_token_store(store_path)
    (private_dir / "state.json").write_text("{}")
    with pytest.raises(TokenStoreError, match="overly broad Windows permissions"):
        get_stored_token("https://loam.example.com/mcp", store_path)

    loose_secret = private_dir / "loose.secret"
    loose_secret.write_text("secret")
    subprocess.run([icacls, str(loose_secret), "/grant", "*S-1-1-0:(R)"], check=True)
    with pytest.raises(TokenStoreError, match="overly broad Windows permissions"):
        read_secret_file(loose_secret)


def test_windows_sddl_parser_accepts_la_alias_only_for_rid_500() -> None:
    from afd.cli.token_store import _parse_and_validate_windows_sddl

    sddl = "D:P(A;;FA;;;LA)(A;;FA;;;SY)(A;;FA;;;BA)"
    # Built-in Local Administrator (RID -500) is abbreviated as LA by Windows SDDL.
    _parse_and_validate_windows_sddl(
        sddl,
        r"C:\Users\runneradmin\.afd\tokens.json",
        "OAuth token store",
        "S-1-5-21-2315611937-1800655502-2561009274-500",
    )
    # A non-RID-500 account must still reject an unexpected LA grant.
    with pytest.raises(TokenStoreError, match=r"accessible to LA"):
        _parse_and_validate_windows_sddl(
            sddl,
            r"C:\Users\alice\.afd\tokens.json",
            "OAuth token store",
            "S-1-5-21-2315611937-1800655502-2561009274-1001",
        )
    # World-readable (WD / Everyone) is always rejected.
    with pytest.raises(TokenStoreError, match=r"accessible to WD"):
        _parse_and_validate_windows_sddl(
            "D:P(A;;FA;;;LA)(A;;FA;;;SY)(A;;FA;;;BA)(A;;FR;;;WD)",
            r"C:\Users\runneradmin\.afd\tokens.json",
            "OAuth token store",
            "S-1-5-21-2315611937-1800655502-2561009274-500",
        )
