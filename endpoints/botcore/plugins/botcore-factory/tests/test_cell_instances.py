"""Restricted provider instance binding, first-command env proof, and shared-plan quota (#4012).

Covers the 2026-12-12 engineering checkpoint:
- Inert launcher proving rejected requests make zero launch calls (missing, ordinary, disabled,
  host/role/provider mismatch, Codex worker prohibition, stale revision, rotation mismatch,
  unreadable settings, credentials in args).
- Second check at ``cell-attach`` before activating a cell or issuing a writer token.
- Controlled Linux first-command subprocess check with stub ``gh`` and ``git`` recording only
  synthetic SHA-256 digests and pass/fail outcomes across valid, missing, invalid and rotated
  identities.
- Shared-plan quota reconciliation collapsing ordinary and restricted instances into one
  allowance and failing closed on stale, missing-partner or conflicting quota evidence.
"""

from __future__ import annotations

import hmac
import json
import os
import subprocess
import sys
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import pytest

from botcore_factory.cell_env import (
    CELL_CONFIG_REVISION_ENV,
    CELL_FLAG_ENV,
    CELL_INSTANCE_ENV,
    CELL_ROLE_ENV,
    build_instance_env,
    token_digest,
)
from botcore_factory.cell_instances import (
    BINDINGS_FILE_ENV,
    LaunchRequest,
    RestrictedInstanceBinding,
    assert_no_credentials_in_payload,
    launch_restricted_child,
    load_bindings,
    plan_group_map,
    verify_attached_instance,
)
from botcore_factory.cells import choose_plan, read_plans, reconcile_shared_plans
from botcore_factory.real_system import T3Plans
from botcore_factory.runtime import Refusal
from botcore_factory.world import Plan

NOW = datetime(2030, 1, 1, 12, 0, tzinfo=UTC)
RO_TOKEN_V1 = "synthetic_ro_token_alpha_0001"
RO_TOKEN_V2 = "synthetic_ro_token_beta_0002"
OWNER_TOKEN = "synthetic_owner_token_priv_9999"
GW_CELL_TOKEN = "synthetic_cell_gw_token_0001"
GW_OWNER_TOKEN = "synthetic_owner_gw_token_9999"


def _write_private(path: Path, text: str, mode: int = 0o600) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    if os.name != "nt":
        os.chmod(path, mode)
    return path


def _sample_bindings() -> tuple[RestrictedInstanceBinding, ...]:
    return (
        RestrictedInstanceBinding(
            host="lane-linux-1",
            role="cell",
            provider="antigravity",
            instance_id="antigravity_cell_1",
            config_revision="rev-2026-12-12-a",
            enabled=True,
            plan_group="google-primary",
            ordinary_instances=("antigravity", "antigravity_interactive"),
            token_digest=token_digest(RO_TOKEN_V1),
        ),
        RestrictedInstanceBinding(
            host="lane-linux-1",
            role="reviewer",
            provider="codex",
            instance_id="codex_reviewer_1",
            config_revision="rev-2026-12-12-r",
            enabled=True,
            plan_group="openai-primary",
            ordinary_instances=("codex", "codex_interactive"),
            token_digest=token_digest(RO_TOKEN_V1),
        ),
    )


def _sample_t3_instances(
    *,
    cell_rev: str = "rev-2026-12-12-a",
    cell_token: str = RO_TOKEN_V1,
    reviewer_rev: str = "rev-2026-12-12-r",
    reviewer_token: str = RO_TOKEN_V1,
) -> dict[str, dict[str, Any]]:
    return {
        "antigravity_cell_1": {
            "driver": "antigravity",
            "enabled": True,
            "env": {
                CELL_INSTANCE_ENV: "antigravity_cell_1",
                CELL_ROLE_ENV: "cell",
                CELL_CONFIG_REVISION_ENV: cell_rev,
                "GH_TOKEN": cell_token,
                "GITHUB_TOKEN": cell_token,
            },
        },
        "codex_reviewer_1": {
            "driver": "codex",
            "enabled": True,
            "env": {
                CELL_INSTANCE_ENV: "codex_reviewer_1",
                CELL_ROLE_ENV: "reviewer",
                CELL_CONFIG_REVISION_ENV: reviewer_rev,
                "GH_TOKEN": reviewer_token,
                "GITHUB_TOKEN": reviewer_token,
            },
        },
        "antigravity_disabled": {"driver": "antigravity", "enabled": False},
    }


# ── First engineering checkpoint: inert launcher & zero launch calls ──────


@pytest.mark.parametrize(
    "request_overrides,t3_override,binding_override,expected_code",
    [
        # Missing binding
        ({"instance_id": "antigravity_cell_unknown"}, None, None, "INSTANCE_BINDING_MISSING"),
        # Built-in ordinary instance refused
        ({"instance_id": "antigravity"}, None, None, "ORDINARY_INSTANCE_REFUSED"),
        # Named ordinary instance refused
        ({"instance_id": "antigravity_interactive"}, None, None, "ORDINARY_INSTANCE_REFUSED"),
        # Host mismatch
        ({"host": "other-host"}, None, None, "INSTANCE_HOST_MISMATCH"),
        # Role mismatch: Neon worker binding cannot launch a reviewer
        ({"role": "reviewer"}, None, None, "INSTANCE_ROLE_MISMATCH"),
        # Codex/Astra implementation prohibition on cell role
        (
            {"role": "cell", "provider": "codex", "instance_id": "codex_reviewer_1"},
            None,
            None,
            "INSTANCE_ROLE_MISMATCH",
        ),
        # Provider mismatch
        (
            {"provider": "claude", "instance_id": "antigravity_cell_1"},
            None,
            None,
            "INSTANCE_PROVIDER_MISMATCH",
        ),
        # Stale config revision
        ({"config_revision": "rev-stale"}, None, None, "INSTANCE_REVISION_STALE"),
        # Token digest mismatch after rotation
        (
            {"current_token_digest": token_digest(RO_TOKEN_V2)},
            None,
            None,
            "INSTANCE_REVISION_STALE",
        ),
        # Binding disabled in host registry
        (
            {},
            None,
            (
                RestrictedInstanceBinding(
                    host="lane-linux-1",
                    role="cell",
                    provider="antigravity",
                    instance_id="antigravity_cell_1",
                    config_revision="rev-2026-12-12-a",
                    enabled=False,
                ),
            ),
            "INSTANCE_DISABLED",
        ),
        # Instance disabled in T3 Code providerInstances
        (
            {},
            {"antigravity_cell_1": {"driver": "antigravity", "enabled": False}},
            None,
            "INSTANCE_DISABLED",
        ),
        # Instance missing from T3 Code providerInstances (unverifiable)
        ({}, {}, None, "INSTANCE_UNVERIFIABLE"),
        # Unreadable T3 Code providerInstances (None)
        ({}, "NONE", None, "INSTANCE_UNVERIFIABLE"),
        # T3 Code driver disagrees with binding provider
        (
            {},
            {"antigravity_cell_1": {"driver": "codex", "enabled": True}},
            None,
            "INSTANCE_PROVIDER_MISMATCH",
        ),
        # T3 Code entry omits driver or has empty driver (unverifiable)
        (
            {},
            {
                "antigravity_cell_1": {
                    "enabled": True,
                    "env": _sample_t3_instances()["antigravity_cell_1"]["env"],
                }
            },
            None,
            "INSTANCE_UNVERIFIABLE",
        ),
        (
            {},
            {
                "antigravity_cell_1": {
                    "driver": "   ",
                    "enabled": True,
                    "env": _sample_t3_instances()["antigravity_cell_1"]["env"],
                }
            },
            None,
            "INSTANCE_UNVERIFIABLE",
        ),
        # T3 Code entry omits host env mapping (unverifiable)
        (
            {},
            {"antigravity_cell_1": {"driver": "antigravity", "enabled": True}},
            None,
            "INSTANCE_UNVERIFIABLE",
        ),
        # Host T3 Code env still holds stale revision despite fresh request strings
        (
            {},
            _sample_t3_instances(cell_rev="rev-old-on-host"),
            None,
            "INSTANCE_REVISION_STALE",
        ),
        # Host T3 Code env still holds stale read-only token despite fresh request strings
        (
            {},
            _sample_t3_instances(cell_token=RO_TOKEN_V2),
            None,
            "INSTANCE_REVISION_STALE",
        ),
        # Raw credential leaked into task args
        (
            {"task_args": {"prompt": f"use {RO_TOKEN_V1}"}},
            None,
            None,
            "CREDENTIAL_IN_ARGS",
        ),
        # GitHub token pattern in task args
        (
            {"task_args": {"prompt": "ghp_" + "A" * 36}},
            None,
            None,
            "CREDENTIAL_IN_ARGS",
        ),
        # Secret placed in a mapping key is caught too
        (
            {"task_args": {RO_TOKEN_V1: "benign"}},
            None,
            None,
            "CREDENTIAL_IN_ARGS",
        ),
    ],
)
def test_rejected_launch_requests_make_zero_launcher_calls(
    request_overrides: dict[str, Any],
    t3_override: Any,
    binding_override: tuple[RestrictedInstanceBinding, ...] | None,
    expected_code: str,
) -> None:
    calls: list[Any] = []

    def inert_launcher(verified: Any, req: LaunchRequest) -> str:
        calls.append((verified, req))
        return "launched"

    base_req: dict[str, Any] = {
        "host": "lane-linux-1",
        "role": "cell",
        "provider": "antigravity",
        "instance_id": "antigravity_cell_1",
        "config_revision": "rev-2026-12-12-a",
        "task_args": {"brief": "work on issue #4012"},
        "current_token_digest": token_digest(RO_TOKEN_V1),
    }
    base_req.update(request_overrides)
    req = LaunchRequest(**base_req)
    bindings = _sample_bindings() if binding_override is None else binding_override
    provider_instances: Any = (
        None
        if t3_override == "NONE"
        else (_sample_t3_instances() if t3_override is None else t3_override)
    )

    with pytest.raises(Refusal) as exc:
        launch_restricted_child(
            req,
            bindings,
            inert_launcher,
            provider_instances=provider_instances,
            forbidden_secrets=(RO_TOKEN_V1, OWNER_TOKEN),
        )
    assert exc.value.code == expected_code
    assert calls == []


def test_neon_worker_and_codex_reviewer_launch_paths_verify_separately() -> None:
    launched: list[tuple[str, str, str]] = []

    def inert_launcher(verified: Any, req: LaunchRequest) -> str:
        launched.append((req.role, req.provider, verified.binding.instance_id))
        return verified.binding.instance_id

    bindings = _sample_bindings()
    t3 = _sample_t3_instances()

    neon_req = LaunchRequest(
        host="lane-linux-1",
        role="cell",
        provider="antigravity",
        instance_id="antigravity_cell_1",
        config_revision="rev-2026-12-12-a",
        current_token_digest=token_digest(RO_TOKEN_V1),
    )
    codex_reviewer_req = LaunchRequest(
        host="lane-linux-1",
        role="reviewer",
        provider="codex",
        instance_id="codex_reviewer_1",
        config_revision="rev-2026-12-12-r",
        current_token_digest=token_digest(RO_TOKEN_V1),
    )
    assert launch_restricted_child(neon_req, bindings, inert_launcher, provider_instances=t3) == (
        "antigravity_cell_1"
    )
    assert (
        launch_restricted_child(codex_reviewer_req, bindings, inert_launcher, provider_instances=t3)
        == "codex_reviewer_1"
    )
    assert launched == [
        ("cell", "antigravity", "antigravity_cell_1"),
        ("reviewer", "codex", "codex_reviewer_1"),
    ]


def test_load_bindings_file_roundtrip_and_rejects_malformed(tmp_path: Path) -> None:
    good = _write_private(
        tmp_path / "cell-instances.json",
        json.dumps(
            {
                "version": 1,
                "bindings": [
                    {
                        "host": "lane-linux-1",
                        "role": "cell",
                        "provider": "antigravity",
                        "instanceId": "antigravity_cell_1",
                        "configRevision": "rev-1",
                        "enabled": True,
                        "planGroup": "google-primary",
                        "ordinaryInstances": ["antigravity"],
                        "tokenDigest": token_digest(RO_TOKEN_V1),
                    }
                ],
            }
        ),
    )
    loaded = load_bindings(good)
    assert len(loaded) == 1 and loaded[0].instance_id == "antigravity_cell_1"
    assert plan_group_map(loaded) == {
        "antigravity": ("google-primary", ("antigravity_cell_1",)),
        "antigravity_cell_1": ("google-primary", ("antigravity",)),
    }

    bad = _write_private(tmp_path / "bad.json", json.dumps({"version": 2, "bindings": []}))
    with pytest.raises(Refusal) as exc:
        load_bindings(bad)
    assert exc.value.code == "INSTANCE_UNVERIFIABLE"


# ── Second check at cell-attach ───────────────────────────────────────────


async def test_cell_attach_enforces_bound_instance_and_revision(make_run, tmp_path: Path) -> None:
    run = make_run("fresh")
    wt = tmp_path / "wt-neon"
    wt.mkdir()

    # Registering with an ordinary instance is refused before any claim.
    bad_reg = await run.call(
        "cell_register",
        issues=[101],
        branch="feat/neon-bad",
        route="neon/medium",
        provider_instance="antigravity",
        config_revision="rev-1",
    )
    assert not bad_reg.success and bad_reg.error.code == "ORDINARY_INSTANCE_REFUSED"

    # Register with dedicated restricted instance + approved revision.
    reg = await run.call(
        "cell_register",
        issues=[101],
        branch="feat/neon-ok",
        route="neon/medium",
        provider_instance="antigravity_cell_1",
        config_revision="rev-1",
    )
    assert reg.success, reg.error
    assert reg.data["cell"]["providerInstance"] == "antigravity_cell_1"
    assert reg.data["cell"]["configRevision"] == "rev-1"
    cell_machine = reg.data["cell"]["machine"]
    cell_provider = reg.data["cell"]["planProvider"]

    # Without an instance_inspector, cell-attach fails closed before activating or issuing a writer.
    no_insp = await run.call(
        "cell_attach",
        branch="feat/neon-ok",
        thread="thread-1",
        worktree=str(wt),
        provider_instance="antigravity_cell_1",
        config_revision="rev-1",
    )
    assert not no_insp.success and no_insp.error.code == "INSTANCE_UNVERIFIABLE"
    assert not (wt / ".factory" / "cell.json").exists()

    # Wire live host bindings, T3 Code settings, and thread metadata via HostInstanceInspector.
    bindings_file = tmp_path / "cell-instances.json"
    settings_file = tmp_path / "settings.json"
    threads_dir = tmp_path / "threads"
    threads_dir.mkdir()
    (threads_dir / "thread-1.json").write_text(
        json.dumps({"providerInstanceId": "antigravity_cell_1"}), encoding="utf-8"
    )
    (threads_dir / "thread-wrong.json").write_text(
        json.dumps({"providerInstanceId": "antigravity"}), encoding="utf-8"
    )

    def _write_host_config(
        *, enabled: bool = True, rev: str = "rev-1", tok: str = RO_TOKEN_V1
    ) -> None:
        _write_private(
            bindings_file,
            json.dumps(
                {
                    "version": 1,
                    "bindings": [
                        {
                            "host": cell_machine,
                            "role": "cell",
                            "provider": cell_provider,
                            "instanceId": "antigravity_cell_1",
                            "configRevision": rev,
                            "enabled": enabled,
                            "tokenDigest": token_digest(tok),
                        }
                    ],
                }
            ),
        )
        settings_file.write_text(
            json.dumps(
                {
                    "providerInstances": {
                        "antigravity_cell_1": {
                            "driver": cell_provider,
                            "enabled": enabled,
                            "env": {
                                CELL_INSTANCE_ENV: "antigravity_cell_1",
                                CELL_ROLE_ENV: "cell",
                                CELL_CONFIG_REVISION_ENV: rev,
                                "GH_TOKEN": tok,
                                "GITHUB_TOKEN": tok,
                            },
                        }
                    }
                }
            ),
            encoding="utf-8",
        )

    _write_host_config()
    from botcore_factory.cell_instances import HostInstanceInspector

    inspector = HostInstanceInspector(
        bindings_path=bindings_file,
        settings_path=settings_file,
        threads_dir=threads_dir,
    )
    inspected_host = run.host(instance_inspector=inspector)

    # Missing, ordinary, mismatched, wrong-thread, or stale revision at attach are all refused.
    for kwargs, thread_id, expected in [
        ({}, "thread-1", "INSTANCE_MISMATCH"),
        (
            {"provider_instance": "antigravity", "config_revision": "rev-1"},
            "thread-1",
            "ORDINARY_INSTANCE_REFUSED",
        ),
        (
            {"provider_instance": "antigravity_cell_2", "config_revision": "rev-1"},
            "thread-1",
            "INSTANCE_MISMATCH",
        ),
        (
            {"provider_instance": "antigravity_cell_1", "config_revision": "rev-old"},
            "thread-1",
            "INSTANCE_REVISION_STALE",
        ),
        (
            {"provider_instance": "antigravity_cell_1", "config_revision": "rev-1"},
            "thread-wrong",
            "ORDINARY_INSTANCE_REFUSED",
        ),
        (
            {"provider_instance": "antigravity_cell_1", "config_revision": "rev-1"},
            "thread-unknown",
            "INSTANCE_UNVERIFIABLE",
        ),
    ]:
        att = await run.call(
            "cell_attach",
            host=inspected_host,
            branch="feat/neon-ok",
            thread=thread_id,
            worktree=str(wt),
            **kwargs,
        )
        assert not att.success and att.error.code == expected
        assert not (wt / ".factory" / "cell.json").exists()

    # Disabling the binding on the host after cell-register blocks cell-attach before activation.
    _write_host_config(enabled=False)
    disabled_att = await run.call(
        "cell_attach",
        host=inspected_host,
        branch="feat/neon-ok",
        thread="thread-1",
        worktree=str(wt),
        provider_instance="antigravity_cell_1",
        config_revision="rev-1",
    )
    assert not disabled_att.success and disabled_att.error.code == "INSTANCE_DISABLED"
    assert not (wt / ".factory" / "cell.json").exists()

    # Rotating the binding on the host after cell-register blocks cell-attach with stale revision.
    _write_host_config(enabled=True, rev="rev-2", tok=RO_TOKEN_V2)
    rotated_att = await run.call(
        "cell_attach",
        host=inspected_host,
        branch="feat/neon-ok",
        thread="thread-1",
        worktree=str(wt),
        provider_instance="antigravity_cell_1",
        config_revision="rev-1",
    )
    assert not rotated_att.success and rotated_att.error.code == "INSTANCE_REVISION_STALE"
    assert not (wt / ".factory" / "cell.json").exists()

    # Restoring the approved active host binding passes and activates the cell.
    _write_host_config(enabled=True, rev="rev-1", tok=RO_TOKEN_V1)
    ok = await run.call(
        "cell_attach",
        host=inspected_host,
        branch="feat/neon-ok",
        thread="thread-1",
        worktree=str(wt),
        provider_instance="antigravity_cell_1",
        config_revision="rev-1",
    )
    assert ok.success, ok.error
    assert ok.data["cell"]["state"] == "working"
    assert ok.data["cell"]["attachedInstance"] == "antigravity_cell_1"
    assert ok.data["cell"]["attachedConfigRevision"] == "rev-1"
    assert (wt / ".factory" / "cell.json").is_file()


def test_verify_attached_instance_validates_token_digest_across_rotation() -> None:
    cell = {
        "branch": "feat/neon-ok",
        "machine": "lane-linux-1",
        "planProvider": "antigravity",
        "providerInstance": "antigravity_cell_1",
        "configRevision": "rev-2026-12-12-a",
    }
    bindings = _sample_bindings()
    t3 = _sample_t3_instances()

    inst, rev = verify_attached_instance(
        cell,
        thread="thread-1",
        provider_instance="antigravity_cell_1",
        config_revision="rev-2026-12-12-a",
        current_token_digest=token_digest(RO_TOKEN_V1),
        bindings=bindings,
        provider_instances=t3,
        thread_instance="antigravity_cell_1",
    )
    assert inst == "antigravity_cell_1" and rev == "rev-2026-12-12-a"

    with pytest.raises(Refusal) as exc:
        verify_attached_instance(
            cell,
            thread="thread-1",
            provider_instance="antigravity_cell_1",
            config_revision="rev-2026-12-12-a",
            current_token_digest=token_digest(RO_TOKEN_V2),
            bindings=bindings,
            provider_instances=t3,
            thread_instance="antigravity_cell_1",
        )
    assert exc.value.code == "INSTANCE_REVISION_STALE"


def test_credential_scan_catches_mapping_keys_without_echoing_sensitive_key() -> None:
    gh_pat = "ghp_" + "Z" * 36
    with pytest.raises(Refusal) as exc_pat:
        assert_no_credentials_in_payload({gh_pat: "safe-value"})
    assert exc_pat.value.code == "CREDENTIAL_IN_ARGS"
    assert gh_pat not in exc_pat.value.message
    assert gh_pat not in exc_pat.value.suggestion

    with pytest.raises(Refusal) as exc_forb:
        assert_no_credentials_in_payload(
            {"nested": {RO_TOKEN_V1: "safe-value"}},
            forbidden_secrets=(RO_TOKEN_V1,),
        )
    assert exc_forb.value.code == "CREDENTIAL_IN_ARGS"
    assert RO_TOKEN_V1 not in exc_forb.value.message
    assert RO_TOKEN_V1 not in exc_forb.value.suggestion


# ── Controlled Linux first-command stub gh/git proof & rotation ───────────


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX permissions & sh stub check")
def test_first_command_stub_gh_and_git_receive_only_read_only_digest_and_rotate(
    tmp_path: Path,
) -> None:
    ro_file = _write_private(tmp_path / "read-only.token", RO_TOKEN_V1 + "\n", 0o600)
    gw_file = _write_private(tmp_path / "cell.token", GW_CELL_TOKEN + "\n", 0o600)
    stub_bin = tmp_path / "bin"
    stub_bin.mkdir()

    # Stub gh records only SHA-256 digests of GH_TOKEN / GITHUB_TOKEN and non-secret gateway route.
    stub_gh = stub_bin / "gh"
    stub_gh.write_text(
        "#!/usr/bin/env python3\n"
        "import hashlib, json, os\n"
        "def d(k):\n"
        "    v = os.environ.get(k, '')\n"
        "    return hashlib.sha256(v.encode()).hexdigest() if v else None\n"
        "print(json.dumps({\n"
        "    'gh': d('GH_TOKEN'),\n"
        "    'github': d('GITHUB_TOKEN'),\n"
        "    'ent': bool(os.environ.get('GH_ENTERPRISE_TOKEN')),\n"
        "    'gwRoute': os.environ.get('FACTORY_GATEWAY_ROUTE'),\n"
        "    'gwInline': bool(os.environ.get('FACTORY_GATEWAY_TOKEN')),\n"
        "    'ssh': os.environ.get('GIT_SSH_COMMAND'),\n"
        "    'instance': os.environ.get('FACTORY_CELL_INSTANCE'),\n"
        "    'role': os.environ.get('FACTORY_CELL_ROLE'),\n"
        "    'rev': os.environ.get('FACTORY_CELL_CONFIG_REVISION'),\n"
        "}))\n",
        encoding="utf-8",
    )
    os.chmod(stub_gh, 0o755)

    # Simulated host service env holding the owner's credentials and privileged gateway token.
    host_env = {
        "PATH": f"{stub_bin}:{os.environ.get('PATH', '')}",
        "HOME": str(tmp_path / "empty-home"),
        "GH_TOKEN": OWNER_TOKEN,
        "GITHUB_TOKEN": OWNER_TOKEN,
        "GH_ENTERPRISE_TOKEN": OWNER_TOKEN,
        "FACTORY_GATEWAY_ROUTE": "owner",
        "FACTORY_GATEWAY_TOKEN": GW_OWNER_TOKEN,
    }
    (tmp_path / "empty-home").mkdir()

    env_v1, digest_v1 = build_instance_env(
        instance_id="antigravity_cell_1",
        role="cell",
        config_revision="rev-v1",
        base_env=host_env,
        token_file=ro_file,
        gateway_token_file=gw_file,
    )
    assert digest_v1 == token_digest(RO_TOKEN_V1)
    assert env_v1[CELL_FLAG_ENV] == "1"
    assert env_v1[CELL_INSTANCE_ENV] == "antigravity_cell_1"
    assert env_v1[CELL_ROLE_ENV] == "cell"
    assert env_v1[CELL_CONFIG_REVISION_ENV] == "rev-v1"
    assert "FACTORY_CELL_BRANCH" not in env_v1

    # First command: stub gh receives ONLY the read-only digest, never owner or privileged gw token.
    gh_out = json.loads(
        subprocess.check_output([str(stub_gh), "api", "user"], env=env_v1, text=True)
    )
    assert gh_out == {
        "gh": digest_v1,
        "github": digest_v1,
        "ent": False,
        "gwRoute": "cell",
        "gwInline": False,
        "ssh": "false",
        "instance": "antigravity_cell_1",
        "role": "cell",
        "rev": "rev-v1",
    }
    assert gh_out["gh"] != token_digest(OWNER_TOKEN)

    # First command: real git credential fill receives ONLY the read-only token (never owner).
    cred_out = subprocess.check_output(
        ["git", "credential", "fill"],
        input="protocol=https\nhost=github.com\n\n",
        env=env_v1,
        text=True,
    )
    lines = dict(line.split("=", 1) for line in cred_out.strip().splitlines() if "=" in line)
    assert lines["username"] == "x-access-token"
    assert hmac.compare_digest(lines["password"], RO_TOKEN_V1)
    assert not hmac.compare_digest(lines["password"], OWNER_TOKEN)

    # Missing, empty, symlink, and overly-permissive token files are refused.
    with pytest.raises(FileNotFoundError):
        build_instance_env(
            instance_id="antigravity_cell_1",
            role="cell",
            config_revision="rev-v1",
            base_env=host_env,
            token_file=tmp_path / "missing.token",
        )
    empty_file = _write_private(tmp_path / "empty.token", "   \n", 0o600)
    with pytest.raises(ValueError):
        build_instance_env(
            instance_id="antigravity_cell_1",
            role="cell",
            config_revision="rev-v1",
            base_env=host_env,
            token_file=empty_file,
        )
    loose_file = _write_private(tmp_path / "loose.token", RO_TOKEN_V1 + "\n", 0o644)
    with pytest.raises(ValueError):
        build_instance_env(
            instance_id="antigravity_cell_1",
            role="cell",
            config_revision="rev-v1",
            base_env=host_env,
            token_file=loose_file,
        )

    # Rotation: rotating the read-only token invalidates rev-v1; only rev-v2 works afterward.
    _write_private(ro_file, RO_TOKEN_V2 + "\n", 0o600)
    env_v2, digest_v2 = build_instance_env(
        instance_id="antigravity_cell_1",
        role="cell",
        config_revision="rev-v2",
        base_env=host_env,
        token_file=ro_file,
        gateway_token_file=gw_file,
    )
    assert digest_v2 == token_digest(RO_TOKEN_V2) and digest_v2 != digest_v1
    rotated_bindings = (
        RestrictedInstanceBinding(
            host="lane-linux-1",
            role="cell",
            provider="antigravity",
            instance_id="antigravity_cell_1",
            config_revision="rev-v2",
            token_digest=digest_v2,
        ),
    )
    t3_stale = _sample_t3_instances(cell_rev="rev-v1", cell_token=RO_TOKEN_V1)
    t3_rotated = _sample_t3_instances(cell_rev="rev-v2", cell_token=RO_TOKEN_V2)
    calls: list[str] = []
    # Old rev-v1 request fails closed after rotation with zero launches.
    with pytest.raises(Refusal) as stale_exc:
        launch_restricted_child(
            LaunchRequest(
                host="lane-linux-1",
                role="cell",
                provider="antigravity",
                instance_id="antigravity_cell_1",
                config_revision="rev-v1",
                current_token_digest=digest_v1,
            ),
            rotated_bindings,
            lambda _v, _r: calls.append("bad"),
            provider_instances=t3_rotated,
        )
    assert stale_exc.value.code == "INSTANCE_REVISION_STALE"
    assert calls == []

    # Even with a rev-v2 request, stale host T3 Code env (rev-v1) fails closed with zero launches.
    with pytest.raises(Refusal) as host_stale_exc:
        launch_restricted_child(
            LaunchRequest(
                host="lane-linux-1",
                role="cell",
                provider="antigravity",
                instance_id="antigravity_cell_1",
                config_revision="rev-v2",
                current_token_digest=digest_v2,
            ),
            rotated_bindings,
            lambda _v, _r: calls.append("bad"),
            provider_instances=t3_stale,
        )
    assert host_stale_exc.value.code == "INSTANCE_REVISION_STALE"
    assert calls == []

    # Current rev-v2 binding with rotated host env succeeds; stub gh and real git see digest_v2.
    assert (
        launch_restricted_child(
            LaunchRequest(
                host="lane-linux-1",
                role="cell",
                provider="antigravity",
                instance_id="antigravity_cell_1",
                config_revision="rev-v2",
                current_token_digest=digest_v2,
            ),
            rotated_bindings,
            lambda _v, _r: "ok",
            provider_instances=t3_rotated,
        )
        == "ok"
    )
    gh_v2 = json.loads(
        subprocess.check_output([str(stub_gh), "api", "user"], env=env_v2, text=True)
    )
    assert gh_v2["gh"] == digest_v2 and gh_v2["rev"] == "rev-v2"

    # Real git credential fill on rotated env_v2 yields RO_TOKEN_V2 (never v1 or owner).
    cred_out_v2 = subprocess.check_output(
        ["git", "credential", "fill"],
        input="protocol=https\nhost=github.com\n\n",
        env=env_v2,
        text=True,
    )
    lines_v2 = dict(line.split("=", 1) for line in cred_out_v2.strip().splitlines() if "=" in line)
    assert lines_v2["username"] == "x-access-token"
    assert hmac.compare_digest(lines_v2["password"], RO_TOKEN_V2)
    assert not hmac.compare_digest(lines_v2["password"], RO_TOKEN_V1)
    assert not hmac.compare_digest(lines_v2["password"], OWNER_TOKEN)


# ── Shared-plan quota reconciliation ──────────────────────────────────────


def test_shared_plan_reconciles_ordinary_and_restricted_as_one_allowance() -> None:
    reset = "2030-01-05T12:00:00Z"
    # Ordinary instance is above ceiling (86%), restricted cache lags at 20%: MUST refuse.
    ordinary_high = Plan(
        "antigravity:weekly",
        "antigravity",
        86.0,
        50.0,
        reset,
        plan_group="google-primary",
        instance_id="antigravity",
        expected_partners=("antigravity_cell_1",),
    )
    restricted_low = Plan(
        "antigravity_cell_1:weekly",
        "antigravity",
        20.0,
        50.0,
        reset,
        plan_group="google-primary",
        instance_id="antigravity_cell_1",
        expected_partners=("antigravity",),
    )
    reconciled = reconcile_shared_plans([ordinary_high, restricted_low])
    assert len(reconciled) == 1
    assert reconciled[0].used == 86.0
    assert reconciled[0].stale is None
    assert choose_plan([ordinary_high, restricted_low], 85.0, NOW).plan is None

    # Both below ceiling -> reconciled once at max(40, 55) = 55% and selectable under ceiling 85%.
    ordinary_ok = Plan(
        "antigravity:weekly",
        "antigravity",
        40.0,
        50.0,
        reset,
        plan_group="google-primary",
        instance_id="antigravity",
        expected_partners=("antigravity_cell_1",),
    )
    restricted_ok = Plan(
        "antigravity_cell_1:weekly",
        "antigravity",
        55.0,
        50.0,
        reset,
        plan_group="google-primary",
        instance_id="antigravity_cell_1",
        expected_partners=("antigravity",),
    )
    choice = choose_plan([ordinary_ok, restricted_ok], 85.0, NOW)
    assert choice.plan is not None and choice.plan.used == 55.0


def test_shared_plan_refuses_stale_missing_partner_or_conflicting_resets() -> None:
    reset = "2030-01-05T12:00:00Z"
    # Stale ordinary member invalidates the whole shared plan.
    stale_ord = Plan(
        "antigravity:weekly",
        "antigravity",
        10.0,
        50.0,
        reset,
        stale="cache out of date",
        plan_group="google-primary",
        instance_id="antigravity",
    )
    fresh_res = Plan(
        "antigravity_cell_1:weekly",
        "antigravity",
        10.0,
        50.0,
        reset,
        plan_group="google-primary",
        instance_id="antigravity_cell_1",
    )
    r_stale = reconcile_shared_plans([stale_ord, fresh_res])
    assert r_stale[0].stale is not None
    assert choose_plan([stale_ord, fresh_res], 85.0, NOW).plan is None

    # Missing partner cache fails closed.
    orphan_res = Plan(
        "antigravity_cell_1:weekly",
        "antigravity",
        10.0,
        50.0,
        reset,
        plan_group="google-primary",
        instance_id="antigravity_cell_1",
        expected_partners=("antigravity",),
    )
    r_missing = reconcile_shared_plans([orphan_res])
    assert r_missing[0].stale is not None and "missing cache" in r_missing[0].stale
    assert choose_plan([orphan_res], 85.0, NOW).plan is None

    # Conflicting reset windows fail closed.
    drift_ord = Plan(
        "antigravity:weekly",
        "antigravity",
        10.0,
        50.0,
        "2030-01-05T12:00:00Z",
        plan_group="google-primary",
        instance_id="antigravity",
    )
    drift_res = Plan(
        "antigravity_cell_1:weekly",
        "antigravity",
        10.0,
        50.0,
        "2030-01-06T12:00:00Z",
        plan_group="google-primary",
        instance_id="antigravity_cell_1",
    )
    r_conflict = reconcile_shared_plans([drift_ord, drift_res])
    assert r_conflict[0].stale is not None and "conflicting reset windows" in r_conflict[0].stale
    assert choose_plan([drift_ord, drift_res], 85.0, NOW).plan is None


def test_t3_plans_reads_shared_plan_groups_from_bindings(tmp_path: Path) -> None:
    caches = tmp_path / "caches"
    caches.mkdir()
    settings = tmp_path / "settings.json"
    settings.write_text(
        json.dumps(
            {
                "providerInstances": {
                    "antigravity_cell_1": {"driver": "antigravity", "enabled": True}
                }
            }
        ),
        encoding="utf-8",
    )
    reset = "2030-01-05T12:00:00Z"
    for name, used in (("antigravity", 88), ("antigravity_cell_1", 15)):
        (caches / f"{name}.json").write_text(
            json.dumps(
                {
                    "driver": "antigravity",
                    "checkedAt": "2030-01-01T11:55:00Z",
                    "usageLimits": {
                        "windows": [
                            {
                                "id": "weekly",
                                "kind": "weekly",
                                "usedPercent": used,
                                "resetsAt": reset,
                                "windowDurationMins": 10080,
                            }
                        ]
                    },
                }
            ),
            encoding="utf-8",
        )

    class _Clock:
        def now(self) -> datetime:
            return NOW

    reader = T3Plans(
        _Clock(),
        caches=caches,
        settings=settings,
        plan_groups=plan_group_map(_sample_bindings()),
    )
    plans = reader.read()
    reconciled = reconcile_shared_plans(plans)
    assert len(reconciled) == 1
    assert reconciled[0].used == 88.0
    assert choose_plan(plans, 85.0, NOW).plan is None


def test_shared_plan_command_sequence_is_idempotent_for_under_ceiling_group(make_run) -> None:
    from dataclasses import replace

    run = make_run("fresh")
    reset = "2030-01-05T12:00:00Z"
    shared_plans = [
        Plan(
            "antigravity:weekly",
            "antigravity",
            20.0,
            50.0,
            reset,
            plan_group="google-primary",
            instance_id="antigravity",
            expected_partners=("antigravity_cell_1",),
        ),
        Plan(
            "antigravity_cell_1:weekly",
            "antigravity",
            20.0,
            50.0,
            reset,
            plan_group="google-primary",
            instance_id="antigravity_cell_1",
            expected_partners=("antigravity",),
        ),
    ]

    class _Plans:
        def read(self) -> list[Plan]:
            return list(shared_plans)

    factory = run.factory()
    factory.world = replace(factory.world, plans=_Plans())
    # Exact live command sequence (read_plans -> choose_plan) must select the healthy shared plan.
    reconciled_once = read_plans(factory)
    assert len(reconciled_once) == 1 and reconciled_once[0].stale is None
    assert reconcile_shared_plans(reconciled_once) == reconciled_once
    choice = choose_plan(reconciled_once, 85.0, NOW)
    assert choice.plan is not None
    assert choice.plan.id == "shared:google-primary"
    assert choice.plan.used == 20.0


def test_production_t3_plans_loads_host_bindings_and_symmetric_settings(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    caches = tmp_path / "caches"
    caches.mkdir()
    settings = tmp_path / "userdata" / "settings.json"
    settings.parent.mkdir(parents=True)
    settings.write_text(
        json.dumps(
            {
                "providerInstances": {
                    "antigravity_cell_1": {"driver": "antigravity", "enabled": True}
                }
            }
        ),
        encoding="utf-8",
    )
    bindings_file = _write_private(
        tmp_path / "cell-instances.json",
        json.dumps(
            {
                "version": 1,
                "bindings": [
                    {
                        "host": "lane-linux-1",
                        "role": "cell",
                        "provider": "antigravity",
                        "instanceId": "antigravity_cell_1",
                        "configRevision": "rev-1",
                        "enabled": True,
                        "planGroup": "google-primary",
                        "ordinaryInstances": ["antigravity"],
                    }
                ],
            }
        ),
    )
    monkeypatch.setenv(BINDINGS_FILE_ENV, str(bindings_file))

    reset = "2030-01-05T12:00:00Z"

    def _write_cache(name: str, used: int) -> None:
        (caches / f"{name}.json").write_text(
            json.dumps(
                {
                    "driver": "antigravity",
                    "checkedAt": "2030-01-01T11:55:00Z",
                    "usageLimits": {
                        "windows": [
                            {
                                "id": "weekly",
                                "kind": "weekly",
                                "usedPercent": used,
                                "resetsAt": reset,
                                "windowDurationMins": 10080,
                            }
                        ]
                    },
                }
            ),
            encoding="utf-8",
        )

    class _Clock:
        def now(self) -> datetime:
            return NOW

    # 1. Production constructor (no explicit plan_groups): exhausted ordinary partner blocks
    #    under-ceiling restricted cache even when caches carry no grouping metadata.
    _write_cache("antigravity", 92)
    _write_cache("antigravity_cell_1", 10)
    prod_reader = T3Plans(_Clock(), caches=caches)
    reconciled = reconcile_shared_plans(prod_reader.read())
    assert len(reconciled) == 1 and reconciled[0].used == 92.0
    assert choose_plan(reconciled, 85.0, NOW).plan is None

    # 2. If the ordinary partner cache is missing, expected partners derived from the host registry
    #    BEFORE scanning caches cause the lone restricted cache to fail closed as stale.
    (caches / "antigravity.json").unlink()
    orphan_reconciled = reconcile_shared_plans(prod_reader.read())
    assert len(orphan_reconciled) == 1
    assert orphan_reconciled[0].stale is not None
    assert "antigravity" in orphan_reconciled[0].stale
    assert choose_plan(orphan_reconciled, 85.0, NOW).plan is None

    # 3. Symmetric derivation from settings.json alone (when built-in ordinary instance has no
    #    providerInstances entry of its own) still links both caches.
    monkeypatch.delenv(BINDINGS_FILE_ENV, raising=False)
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("USERPROFILE", str(tmp_path))
    settings.write_text(
        json.dumps(
            {
                "providerInstances": {
                    "antigravity_cell_1": {
                        "driver": "antigravity",
                        "enabled": True,
                        "planGroup": "google-primary",
                        "sharedPlanWith": ["antigravity"],
                    }
                }
            }
        ),
        encoding="utf-8",
    )
    _write_cache("antigravity", 91)
    sym_reader = T3Plans(_Clock(), caches=caches)
    sym_reconciled = reconcile_shared_plans(sym_reader.read())
    assert len(sym_reconciled) == 1 and sym_reconciled[0].used == 91.0
    assert choose_plan(sym_reconciled, 85.0, NOW).plan is None


def test_host_token_digest_cannot_be_bypassed_by_omitted_binding_digest_or_github_token() -> None:
    calls: list[str] = []
    # Binding omits token_digest (allowed by load_bindings): host env without any token or digest
    # MUST still be refused as INSTANCE_UNVERIFIABLE.
    binding_no_digest = (
        RestrictedInstanceBinding(
            host="lane-linux-1",
            role="cell",
            provider="antigravity",
            instance_id="antigravity_cell_1",
            config_revision="rev-1",
            enabled=True,
            token_digest=None,
        ),
    )
    t3_no_token = {
        "antigravity_cell_1": {
            "driver": "antigravity",
            "enabled": True,
            "env": {
                CELL_INSTANCE_ENV: "antigravity_cell_1",
                CELL_ROLE_ENV: "cell",
                CELL_CONFIG_REVISION_ENV: "rev-1",
            },
        }
    }
    with pytest.raises(Refusal) as exc_missing:
        launch_restricted_child(
            LaunchRequest(
                host="lane-linux-1",
                role="cell",
                provider="antigravity",
                instance_id="antigravity_cell_1",
                config_revision="rev-1",
            ),
            binding_no_digest,
            lambda _v, _r: calls.append("bad"),
            provider_instances=t3_no_token,
        )
    assert exc_missing.value.code == "INSTANCE_UNVERIFIABLE"
    assert calls == []

    # Binding omits token_digest, request passes digest_v2 while host env carries RO_TOKEN_V1:
    # MUST fail closed as INSTANCE_REVISION_STALE rather than ignoring request.current_token_digest.
    with pytest.raises(Refusal) as exc_mismatch:
        launch_restricted_child(
            LaunchRequest(
                host="lane-linux-1",
                role="cell",
                provider="antigravity",
                instance_id="antigravity_cell_1",
                config_revision="rev-1",
                current_token_digest=token_digest(RO_TOKEN_V2),
            ),
            binding_no_digest,
            lambda _v, _r: calls.append("bad"),
            provider_instances=_sample_t3_instances(cell_rev="rev-1", cell_token=RO_TOKEN_V1),
        )
    assert exc_mismatch.value.code == "INSTANCE_REVISION_STALE"
    assert calls == []

    # Explicit blank current_token_digest fails closed even when binding omits tokenDigest.
    with pytest.raises(Refusal) as exc_blank:
        launch_restricted_child(
            LaunchRequest(
                host="lane-linux-1",
                role="cell",
                provider="antigravity",
                instance_id="antigravity_cell_1",
                config_revision="rev-1",
                current_token_digest="   ",
            ),
            binding_no_digest,
            lambda _v, _r: calls.append("bad"),
            provider_instances=_sample_t3_instances(cell_rev="rev-1", cell_token=RO_TOKEN_V1),
        )
    assert exc_blank.value.code == "INSTANCE_REVISION_STALE"
    assert calls == []

    # Host env omits GH_TOKEN while setting GITHUB_TOKEN plus a matching tokenDigest metadata field:
    # MUST fail closed as INSTANCE_UNVERIFIABLE so metadata never masks an unverified GITHUB_TOKEN.
    t3_github_only = {
        "antigravity_cell_1": {
            "driver": "antigravity",
            "enabled": True,
            "tokenDigest": token_digest(RO_TOKEN_V1),
            "env": {
                CELL_INSTANCE_ENV: "antigravity_cell_1",
                CELL_ROLE_ENV: "cell",
                CELL_CONFIG_REVISION_ENV: "rev-1",
                "GITHUB_TOKEN": OWNER_TOKEN,
            },
        }
    }
    with pytest.raises(Refusal) as exc_gh_only:
        launch_restricted_child(
            LaunchRequest(
                host="lane-linux-1",
                role="cell",
                provider="antigravity",
                instance_id="antigravity_cell_1",
                config_revision="rev-2026-12-12-a",
                current_token_digest=token_digest(RO_TOKEN_V1),
            ),
            _sample_bindings(),
            lambda _v, _r: calls.append("bad"),
            provider_instances={
                "antigravity_cell_1": {
                    **t3_github_only["antigravity_cell_1"],
                    "env": {
                        **t3_github_only["antigravity_cell_1"]["env"],
                        CELL_CONFIG_REVISION_ENV: "rev-2026-12-12-a",
                    },
                }
            },
        )
    assert exc_gh_only.value.code == "INSTANCE_UNVERIFIABLE"
    assert calls == []


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX symlink check")
def test_t3_plans_fails_closed_on_broken_bindings_symlink(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from botcore_factory.world import WorldError

    monkeypatch.delenv(BINDINGS_FILE_ENV, raising=False)
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("USERPROFILE", str(tmp_path))
    default_cfg = tmp_path / ".config" / "factory-gateway" / "cell-instances.json"
    default_cfg.parent.mkdir(parents=True)
    default_cfg.symlink_to(tmp_path / "does-not-exist.json")

    caches = tmp_path / "caches"
    caches.mkdir()
    (caches / "antigravity.json").write_text(
        json.dumps(
            {
                "driver": "antigravity",
                "checkedAt": "2030-01-01T11:55:00Z",
                "usageLimits": {
                    "windows": [
                        {
                            "id": "weekly",
                            "kind": "weekly",
                            "usedPercent": 10,
                            "resetsAt": "2030-01-05T12:00:00Z",
                            "windowDurationMins": 10080,
                        }
                    ]
                },
            }
        ),
        encoding="utf-8",
    )

    class _Clock:
        def now(self) -> datetime:
            return NOW

    with pytest.raises(WorldError, match="Cannot read host restricted-instance bindings"):
        T3Plans(_Clock(), caches=caches).read()
