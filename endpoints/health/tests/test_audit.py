"""Audit behavior on disposable fixtures that have no AFD, Botcore or Health dependency."""

from __future__ import annotations

import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from lushly_health import ArtifactScope, Policy, Target, audit, capabilities, onboard, write_report
from lushly_health.core import CHECKS, STATUSES, CheckSpec


class HealthFixture(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.repo = self.root / "unrelated-project"
        self.repo.mkdir()
        self.target = Target("sample-project", self.repo, "typescript")

    def write(self, relative, content):
        path = self.repo / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content)

    def run_check(self, check_id):
        return audit((self.target,), Policy((check_id,)))["outcomes"][0]

    def snapshot(self):
        return {
            str(p.relative_to(self.repo)): p.read_bytes()
            for p in self.repo.rglob("*")
            if p.is_file()
        }

    def test_unrelated_repository_without_author_inventory_or_afd_dependency(self):
        self.write(
            "package.json", '{"name":"sample-project","private":true,"engines":{"node":">=22"}}'
        )
        self.write(".nvmrc", "24\n")
        self.write(".gitattributes", "* text=auto eol=lf\n")
        before = self.snapshot()
        with patch("socket.socket", side_effect=AssertionError("Audit must not use network")):
            report = audit((self.target,), Policy(("node_version_alignment", "gitattributes_lf")))
        self.assertEqual(report["summary"]["passed"], 2)
        self.assertEqual(report["summary"]["skipped"], 0)
        self.assertEqual(self.snapshot(), before)
        self.assertEqual(report["artifacts_written"], [])
        self.assertEqual(set(report["summary"]), set(STATUSES))
        self.assertTrue(all(o["schema_version"] == "1.3" for o in report["outcomes"]))
        self.assertEqual(report["measures"], [])
        self.assertEqual(report["outcomes"][0]["target"], "sample-project")

    def test_missing_version_is_failure_with_remediation(self):
        result = self.run_check("node_version_alignment")
        self.assertEqual(result["status"], "failed")
        self.assertTrue(result["remediation"])
        self.assertIn(".nvmrc", result["evidence"]["paths"])

    def test_disagreeing_local_versions(self):
        self.write(".nvmrc", "24\n")
        self.write(".node-version", "22\n")
        self.assertEqual(self.run_check("node_version_alignment")["status"], "failed")

    def test_engine_floor(self):
        self.write(".nvmrc", "22\n")
        self.write("package.json", '{"engines":{"node":">=24.0.0"}}')
        self.assertEqual(self.run_check("node_version_alignment")["status"], "failed")

    def test_unknown_node_inputs_are_not_passed(self):
        self.write(".nvmrc", "24\n")
        self.write("package.json", '{"engines":{"node":"<24"}}')
        self.assertEqual(self.run_check("node_version_alignment")["status"], "warn")
        self.write("package.json", '{"engines":{"node":">=22"}}')
        self.write(".github/workflows/ci.yml", "node-version: ${{ inputs.node }}\n")
        self.assertEqual(self.run_check("node_version_alignment")["status"], "warn")
        self.write("package.json", "{")
        self.assertEqual(self.run_check("node_version_alignment")["status"], "error")

    def test_ci_mismatch(self):
        self.write(".nvmrc", "22\n")
        self.write(".github/workflows/ci.yml", "node-version: 24\n")
        self.assertEqual(self.run_check("node_version_alignment")["status"], "failed")

    def test_ci_folded_expression_and_lists_are_read(self):
        self.write(".nvmrc", "26\n")
        self.write(
            ".github/workflows/ci.yml",
            "matrix:\n"
            "  node-version: >-\n"
            "    ${{ fromJSON(github.event_name == 'schedule'\n"
            '    && \'["22.x", "26.x"]\' || \'["26.x"]\') }}\n'
            "steps:\n"
            "  - with:\n"
            "      node-version: ${{ matrix.node-version }}\n",
        )
        result = self.run_check("node_version_alignment")
        self.assertEqual(result["status"], "passed")
        self.assertIn("CI=[22, 26]", result["message"])
        self.write(".nvmrc", "24\n")
        result = self.run_check("node_version_alignment")
        self.assertEqual(result["status"], "failed")
        self.assertIn("[22, 26]", result["message"])
        self.write(
            ".github/workflows/ci.yml",
            "matrix:\n  node-version: [22.x, '24']  # both\n"
            "node-version: ${{ matrix.node-version }}\n",
        )
        self.assertEqual(self.run_check("node_version_alignment")["status"], "passed")
        self.write(
            ".github/workflows/ci.yml",
            "matrix:\n  node-version:\n    - 22.x\n    - 24.x\n",
        )
        result = self.run_check("node_version_alignment")
        self.assertEqual(result["status"], "passed")
        self.assertIn("CI=[22, 24]", result["message"])

    def test_ci_majors_elsewhere_do_not_hide_the_matching_one(self):
        self.write(".nvmrc", "26\n")
        self.write("package.json", '{"engines":{"node":">=27"}}')
        self.write(
            ".github/workflows/ci.yml",
            "node-version: 22.x\n---\nnode-version: >-\n  ${{ fromJSON('[\"26.x\"]') }}\n",
        )
        result = self.run_check("node_version_alignment")
        self.assertEqual(result["status"], "failed")
        self.assertIn("engines minimum 27", result["message"])
        self.write("package.json", '{"engines":{"node":">=22"}}')
        result = self.run_check("node_version_alignment")
        self.assertEqual(result["status"], "passed")
        self.assertIn("CI=[22, 26], engines>=22", result["message"])

    def test_ci_expressions_that_select_nothing_literal_still_warn(self):
        self.write(".nvmrc", "26\n")
        self.write(
            ".github/workflows/ci.yml",
            "matrix:\n  node-version: ${{ fromJSON(inputs.versions) }}\n"
            "node-version: ${{ matrix.node-version }}\n",
        )
        result = self.run_check("node_version_alignment")
        self.assertEqual(result["status"], "warn")
        self.assertIn("ci.yml", result["message"])
        self.write(".github/workflows/ci.yml", "node-version: ${{ matrix.node-version }}\n")
        self.assertEqual(self.run_check("node_version_alignment")["status"], "warn")

    def test_ci_present_ignores_workflows_that_only_publish(self):
        publish = "on:\n  push:\n    tags: ['v*']\n  release:\n    types: [published]\n"
        self.write(".github/workflows/a-publish.yml", f"{publish}jobs: {{test: 1, build: 1}}\n")
        result = self.run_check("ci_present")
        self.assertEqual(result["status"], "failed")
        self.assertIn("runs on pushes or pull requests", result["message"])
        self.write(".github/workflows/z-ci.yml", "on: [pull_request]\njobs: {test: 1, build: 1}\n")
        self.write(
            ".github/workflows/m-main.yml",
            "on:\n  push:\n    branches: [main]\njobs: {test: 1, build: 1}\n",
        )
        result = self.run_check("ci_present")
        self.assertEqual(result["status"], "passed")
        self.assertEqual(result["message"], "CI workflow found: z-ci.yml")

    def test_ci_present_accepts_a_branch_push_and_ignores_commented_triggers(self):
        self.write(
            ".github/workflows/nightly.yml",
            "on:\n  # pull_request: disabled\n  schedule:\n    - cron: '0 0 * * *'\n"
            "jobs: {test: 1, build: 1}\n",
        )
        self.assertEqual(self.run_check("ci_present")["status"], "failed")
        self.write(
            ".github/workflows/main.yml",
            "on:\n  push:\n    branches: [main]\n    tags: ['v*']\njobs: {test: 1, build: 1}\n",
        )
        self.assertEqual(self.run_check("ci_present")["message"], "CI workflow found: main.yml")

    def test_ci_quoted_references_and_values_that_are_not_versions(self):
        self.write(".nvmrc", "24\n")
        for reference in ('"${{ matrix.node }}"', "'${{ matrix.node }}'"):
            self.write(
                ".github/workflows/ci.yml",
                f"matrix:\n  node: [24.x]\nnode-version: {reference}\n",
            )
            self.assertEqual(self.run_check("node_version_alignment")["status"], "passed")
        for expression in (
            'fromJSON(\'["24","lts/*"]\')',
            "fromJSON(inputs.versions || '[\"24\"]')",
        ):
            self.write(".github/workflows/ci.yml", f"node-version: ${{{{ {expression} }}}}\n")
            self.assertEqual(self.run_check("node_version_alignment")["status"], "warn")

    def test_ci_list_items_and_inputs_named_node_version(self):
        self.write(".nvmrc", "24\n")
        self.write(
            ".github/workflows/ci.yml",
            "on:\n  workflow_dispatch:\n    inputs:\n      node-version:\n"
            "        description: Which Node\n"
            "matrix:\n  include:\n    - node-version: 24.x\n    - os: linux\n"
            "steps:\n  - with:\n      node-version:\n  - run: test\n",
        )
        result = self.run_check("node_version_alignment")
        self.assertEqual(result["status"], "passed")
        self.assertIn("CI=[24]", result["message"])

    def test_ci_workflow_dispatch_choice_options_are_ignored(self):
        self.write(".nvmrc", "24\n")
        for options, job in (
            ("          - '20'\n          - '22'\n", "node-version-file: .nvmrc"),
            ("          - lts/*\n          - current\n", "node-version: 24.x"),
        ):
            self.write(
                ".github/workflows/ci.yml",
                "on:\n  workflow_dispatch:\n    inputs:\n      node-version:\n"
                f"        # Which Node\n        type: choice\n        options:\n{options}"
                f"jobs:\n  test:\n    steps:\n      - with:\n          {job}\n",
            )
            result = self.run_check("node_version_alignment")
            self.assertEqual(result["status"], "passed", result["message"])
        self.assertIn("CI=[24]", result["message"])

    def test_ci_direct_list_is_read_past_comments(self):
        self.write(".nvmrc", "24\n")
        self.write(
            ".github/workflows/ci.yml",
            "matrix:\n  node-version:\n  # supported\n\n"
            "  - 22.x  # oldest\n      # - 18.x\n  - 24.x\n  os:\n    - linux\n",
        )
        result = self.run_check("node_version_alignment")
        self.assertEqual(result["status"], "passed")
        self.assertIn("CI=[22, 24]", result["message"])

    def test_ci_present_trigger_forms(self):
        job = "jobs: {test: 1, build: 1}\n"
        cases = {
            "on:\n- push\n- pull_request\n": "passed",
            "on:\n# comment\n  pull_request:\n": "passed",
            "on: workflow_call\n": "passed",
            "on: {push: {tags: [v1]}}\n": "failed",
            "on:\n  pull_request_review:\n": "failed",
            "on:\n  workflow_dispatch:\n    inputs:\n      x:\n"
            "        description: push image\n": "failed",
            "on:\n  push:\n    tags-ignore: [v1]\n": "passed",
        }
        for triggers, expected in cases.items():
            self.write(".github/workflows/ci.yml", triggers + job)
            self.assertEqual(self.run_check("ci_present")["status"], expected, triggers)

    def test_ci_matrix_and_env(self):
        self.write(".nvmrc", "24\n")
        self.write(
            ".github/workflows/ci.yml",
            "matrix:\n  node: [22.x, 24.x]\nnode-version: ${{ matrix.node }}\n",
        )
        self.assertEqual(self.run_check("node_version_alignment")["status"], "passed")
        self.write(
            ".github/workflows/ci.yml",
            "env:\n  NODE_VERSION: '24'\nnode-version: ${{ env.NODE_VERSION }}\n",
        )
        self.assertEqual(self.run_check("node_version_alignment")["status"], "passed")

    def link(self, relative, target):
        path = self.repo / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        # A Path target gets the system's separators, which Windows needs to resolve a link,
        # and Windows makes a file link unless told the relative target is a directory.
        path.symlink_to(Path(target), target_is_directory=True)

    def test_live_skill_mirror(self):
        self.write(".claude/skills/shared/SKILL.md", "# Shared\n")
        self.link(".agents/skills", "../.claude/skills")
        self.assertEqual(self.run_check("agent_skills_mirror")["status"], "passed")

    def test_legacy_codex_mirror_warns(self):
        self.write(".claude/skills/shared/SKILL.md", "# Shared\n")
        self.link(".codex/skills", "../.claude/skills")
        result = self.run_check("agent_skills_mirror")
        self.assertEqual(result["status"], "warn")
        self.assertIn(".agents/skills", result["remediation"])

    def test_leftover_codex_beside_live_mirror_warns(self):
        self.write(".claude/skills/shared/SKILL.md", "# Shared\n")
        self.link(".agents/skills", "../.claude/skills")
        self.write(".codex/skills/shared/SKILL.md", "# Stale\n")
        result = self.run_check("agent_skills_mirror")
        self.assertEqual(result["status"], "warn")
        self.assertIn("Remove .codex/skills", result["remediation"])

    def test_missing_and_divergent_mirror(self):
        self.write(".claude/skills/shared/SKILL.md", "# Shared\n")
        self.assertEqual(self.run_check("agent_skills_mirror")["status"], "failed")
        self.write(".agents/skills/shared/SKILL.md", "# Different\n")
        result = self.run_check("agent_skills_mirror")
        self.assertEqual(result["status"], "failed")
        self.assertIn("Divergent", result["message"])
        self.write(".agents/skills/extra/SKILL.md", "# Extra\n")
        self.assertIn("Mirror-only items", self.run_check("agent_skills_mirror")["message"])

    def test_identical_copy_and_other_link_are_not_live(self):
        self.write(".claude/skills/shared/SKILL.md", "# Shared\n")
        self.write(".agents/skills/shared/SKILL.md", "# Shared\n")
        result = self.run_check("agent_skills_mirror")
        self.assertEqual(result["status"], "failed")
        self.assertIn("exists separately", result["message"])
        shutil.rmtree(self.repo / ".agents")
        self.write("elsewhere/shared/SKILL.md", "# Shared\n")
        self.link(".agents/skills", "../elsewhere")
        self.assertIn("exists separately", self.run_check("agent_skills_mirror")["message"])

    def test_file_or_dangling_mirror_is_not_a_directory(self):
        self.write(".claude/skills/shared/SKILL.md", "# Shared\n")
        self.write(".agents/skills", "../.claude/skills")
        result = self.run_check("agent_skills_mirror")
        self.assertEqual(result["status"], "failed")
        self.assertIn("not a directory mirror", result["message"])
        (self.repo / ".agents/skills").unlink()
        self.link(".agents/skills", "../.claude/missing")
        self.assertIn("not a directory mirror", self.run_check("agent_skills_mirror")["message"])

    def test_missing_canonical_skills(self):
        self.link(".agents/skills", "../.claude/skills")
        result = self.run_check("agent_skills_mirror")
        self.assertEqual(result["status"], "failed")
        self.assertIn(".claude/skills/", result["message"])

    def test_escaping_mirror_is_unavailable(self):
        self.write(".claude/skills/shared/SKILL.md", "# Shared\n")
        self.link(".agents/skills", str(self.root))
        self.assertEqual(self.run_check("agent_skills_mirror")["status"], "unavailable")

    def test_divergent_legacy_mirror_points_at_agents(self):
        self.write(".claude/skills/shared/SKILL.md", "# Shared\n")
        self.write(".codex/skills/shared/SKILL.md", "# Different\n")
        result = self.run_check("agent_skills_mirror")
        self.assertEqual(result["status"], "failed")
        self.assertIn("Divergent", result["message"])
        self.assertIn("create .agents/skills", result["remediation"])

    def test_declared_input_outside_the_target_is_unavailable(self):
        outside = self.root / "outside.txt"
        outside.write_text("24\n")
        (self.repo / ".nvmrc").symlink_to(outside)
        result = self.run_check("node_version_alignment")
        self.assertEqual(result["status"], "unavailable")
        self.assertIn("outside the selected target", result["message"])

    def test_linked_directory_contents_outside_the_target_are_unavailable(self):
        self.write(".gitattributes", "* text=auto eol=lf\n")
        (self.root / "shared-workflows").mkdir()
        (self.repo / ".github").mkdir()
        (self.repo / ".github/workflows").symlink_to(self.root / "shared-workflows")
        self.assertEqual(self.run_check("ci_present")["status"], "unavailable")
        internal = self.repo / "ci"
        (internal / "nested").mkdir(parents=True)
        (internal / "nested/escape.yml").symlink_to(self.root / "shared-workflows")
        (self.repo / ".github/workflows").unlink()
        (self.repo / ".github/workflows").symlink_to(internal)
        self.assertEqual(self.run_check("ci_present")["status"], "unavailable")
        # Unrelated inputs are unaffected by the link.
        self.assertEqual(self.run_check("gitattributes_lf")["status"], "passed")

    def test_unrelated_external_links_do_not_block_checks(self):
        self.write(".nvmrc", "24\n")
        (self.repo / ".venv/bin").mkdir(parents=True)
        (self.repo / ".venv/bin/python").symlink_to(self.root)
        self.assertEqual(self.run_check("node_version_alignment")["status"], "passed")

    def test_git_metric_never_reads_an_enclosing_repository(self):
        with patch("lushly_health.core.subprocess.run") as run:
            result = self.run_check("last_commit")
        self.assertEqual(result["status"], "unavailable")
        run.assert_not_called()

    def test_disabled_is_its_own_status_and_inapplicable_is_skipped(self):
        disabled = audit(
            (self.target,),
            Policy(("node_version_alignment",), frozenset({"node_version_alignment"})),
        )
        self.assertEqual(disabled["summary"]["disabled"], 1)
        self.assertEqual(disabled["summary"]["skipped"], 0)
        other = Target("other", self.repo, "rust")
        self.assertEqual(
            audit((other,), Policy(("node_version_alignment",)))["summary"]["skipped"], 1
        )

    def test_missing_target_and_tool_are_unavailable(self):
        missing = Target("missing", self.root / "missing", "typescript")
        self.assertEqual(audit((missing,), Policy(("ci_present",)))["summary"]["unavailable"], 1)
        with patch("lushly_health.core.shutil.which", return_value=None):
            self.assertEqual(self.run_check("last_commit")["status"], "unavailable")

    @patch.dict("os.environ", {"GIT_DIR": "elsewhere"})
    def test_git_metric_is_bounded_and_read_only(self):
        (self.repo / ".git").mkdir()
        completed = subprocess.CompletedProcess([], 0, "12345\n", "")
        with (
            patch("lushly_health.core.shutil.which", return_value="/tool/git"),
            patch("lushly_health.core.subprocess.run", return_value=completed) as run,
        ):
            result = self.run_check("last_commit")
        self.assertEqual(result["evidence"]["metric"], "12345")
        self.assertEqual(run.call_args.kwargs["timeout"], 5)
        self.assertEqual(run.call_args.args[0][1], "--no-optional-locks")
        self.assertFalse(any(key.startswith("GIT_") for key in run.call_args.kwargs["env"]))

    @unittest.skipUnless(__import__("shutil").which("git"), "Git is unavailable")
    def test_real_git_checkout_fixture_without_target_mutation(self):
        commands = [
            ["git", "init", "--quiet"],
            [
                "git",
                "-c",
                "user.name=Fixture",
                "-c",
                "user.email=fixture@example.invalid",
                "-c",
                "commit.gpgsign=false",
                "commit",
                "--quiet",
                "--allow-empty",
                "-m",
                "fixture",
            ],
        ]
        for command in commands:
            subprocess.run(command, cwd=self.repo, check=True, capture_output=True)
        before = self.snapshot()
        result = self.run_check("last_commit")
        self.assertEqual(result["status"], "passed")
        self.assertTrue(result["evidence"]["metric"].isdigit())
        self.assertEqual(self.snapshot(), before)

    def test_git_timeout_does_not_become_zero_or_pass(self):
        (self.repo / ".git").mkdir()
        with (
            patch("lushly_health.core.shutil.which", return_value="/tool/git"),
            patch(
                "lushly_health.core.subprocess.run",
                side_effect=subprocess.TimeoutExpired("git", 5),
            ),
        ):
            self.assertEqual(self.run_check("last_commit")["status"], "unavailable")

    def test_check_exception_is_redacted_error(self):
        def broken(*args):
            raise RuntimeError("potentially sensitive diagnostic")

        with patch.dict(CHECKS, {"ci_present": CheckSpec(broken)}):
            result = self.run_check("ci_present")
        self.assertEqual(result["status"], "error")
        self.assertEqual(result["evidence"]["error_type"], "RuntimeError")
        self.assertNotIn("sensitive", json.dumps(result))

    def test_existing_partial_policy_warning(self):
        self.write(".changeset/config.json", "{}")
        self.assertEqual(self.run_check("changesets_configured")["status"], "warn")

    def test_policy_validation(self):
        for ids, disabled in [
            (("unknown",), frozenset()),
            (("ci_present", "ci_present"), frozenset()),
            ((), frozenset({"ci_present"})),
        ]:
            with self.assertRaises(ValueError):
                Policy(ids, disabled)
        with self.assertRaises(ValueError):
            audit((self.target, self.target), Policy(()))

    def test_all_local_checks_on_disposable_fixture_do_not_mutate(self):
        self.write("package.json", '{"private":true}')
        before = self.snapshot()
        selected = tuple(key for key in CHECKS if key != "last_commit")
        report = audit((self.target,), Policy(selected))
        self.assertEqual(len(report["outcomes"]), 12)
        self.assertEqual(self.snapshot(), before)
        self.assertEqual(report["summary"]["error"], 0)

    def test_report_explicit_output_and_no_implicit_rerun(self):
        report = audit((self.target,), Policy(("ci_present",)))
        scope = ArtifactScope(self.root / "artifacts")
        with patch("lushly_health.core.audit", side_effect=AssertionError("No implicit audit")):
            receipt = write_report(report, scope)
        self.assertEqual(receipt["effects"], ["artifact_write"])
        stored = json.loads((scope.root / "health-report.json").read_text())
        self.assertEqual(stored, report)
        with self.assertRaises(FileExistsError):
            write_report(report, scope)
        with self.assertRaises(ValueError):
            write_report(report, ArtifactScope(self.repo / "reports"))
        with self.assertRaises(ValueError):
            write_report(report, scope, "../escape.json")

    def test_onboard_requires_selection_scope_and_existing_git(self):
        scope = ArtifactScope(self.root / "config")
        with self.assertRaises(ValueError):
            onboard(self.target, scope)
        with self.assertRaises(ValueError):
            onboard(self.target, scope, selected=True)
        (self.repo / ".git").mkdir()
        before = self.snapshot()
        receipt = onboard(self.target, scope, selected=True)
        self.assertEqual(len(receipt["artifacts_written"]), 1)
        self.assertEqual(self.snapshot(), before)
        with self.assertRaises(ValueError):
            onboard(self.target, ArtifactScope(self.repo), selected=True)

    def test_capabilities_declare_effects_and_tools(self):
        declared = capabilities()
        git = next(c for c in declared["checks"] if c["check_id"] == "last_commit")
        self.assertEqual(git["required_tools"], ["git"])
        self.assertEqual(git["effects"], ["target_read", "subprocess"])
        self.assertTrue(all(not c["network"] for c in declared["checks"]))
        self.assertEqual(declared["commands"]["audit"]["effects"], ["target_read"])
        self.assertEqual(declared["statuses"], list(STATUSES))
        self.assertEqual({c["check_id"] for c in declared["checks"]}, set(CHECKS))

    def test_severity_is_policy_driven_and_reported(self):
        policy = Policy(("ci_present", "gitattributes_lf"), severity={"ci_present": "advisory"})
        outcomes = audit((self.target,), policy)["outcomes"]
        self.assertEqual([o["severity"] for o in outcomes], ["advisory", "required"])
        self.assertEqual(
            audit((self.target,), policy)["policy"]["severity"]["gitattributes_lf"], "required"
        )
        for severity, remediation in [
            ({"ci_present": "blocker"}, "none"),
            ({"dependabot_configured": "advisory"}, "none"),
            ({}, "apply"),
        ]:
            with self.assertRaises(ValueError):
                Policy(("ci_present",), severity=severity, remediation=remediation)

    def test_every_status_is_distinguishable(self):
        self.write(".nvmrc", "24\n")
        self.write(".gitattributes", "* text=auto eol=lf\n")
        self.write(".changeset/config.json", "{}")

        def broken(*args):
            raise RuntimeError("boom")

        rust = Target("rust-app", self.repo, "rust")
        missing = Target("missing", self.root / "missing", "typescript")
        with (
            patch.dict(CHECKS, {"lefthook_configured": CheckSpec(broken)}),
            patch("lushly_health.core.shutil.which", return_value=None),
        ):
            report = audit(
                (self.target, rust, missing),
                Policy(
                    (
                        "gitattributes_lf",
                        "ci_present",
                        "changesets_configured",
                        "commitlint_configured",
                        "lefthook_configured",
                        "last_commit",
                    ),
                    frozenset({"ci_present"}),
                ),
            )
        statuses = {(o["target"], o["check_id"]): o["status"] for o in report["outcomes"]}
        self.assertEqual(statuses["sample-project", "gitattributes_lf"], "passed")
        self.assertEqual(statuses["sample-project", "commitlint_configured"], "failed")
        self.assertEqual(statuses["sample-project", "changesets_configured"], "warn")
        self.assertEqual(statuses["sample-project", "ci_present"], "disabled")
        self.assertEqual(statuses["rust-app", "commitlint_configured"], "skipped")
        self.assertEqual(statuses["sample-project", "last_commit"], "unavailable")
        self.assertEqual(statuses["missing", "gitattributes_lf"], "unavailable")
        self.assertEqual(statuses["sample-project", "lefthook_configured"], "error")
        self.assertTrue(all(report["summary"][status] for status in STATUSES))

    def test_coverage_thresholds_counts_coverage_ratchets_in_monorepo(self):
        self.write(
            "packages/alpha/vitest.config.ts",
            "export default { test: { coverage: { thresholds: { lines: 80 } } } };\n",
        )
        self.write("packages/beta/vitest.config.ts", "export default { test: {} };\n")
        self.write(
            "scripts/policy/coverage-ratchets.json",
            json.dumps(
                {
                    "units": [
                        {
                            "path": "packages/beta",
                            "groups": [
                                {"name": "beta", "paths": ["src/**"], "floors": {"lines": 80}}
                            ],
                        }
                    ]
                }
            ),
        )
        result = self.run_check("coverage_thresholds")
        self.assertEqual(result["status"], "passed")
        self.assertEqual(result["evidence"]["metric"], "2/2")
        self.assertIn("scripts/policy/coverage-ratchets.json", result["evidence"]["paths"])
        self.assertIn("scripts/policy/coverage-ratchets.json", result["message"])
        self.assertNotIn("base", result["evidence"])

    def test_coverage_thresholds_matches_single_unit_via_repository_root_ratchets(self):
        self.write("packages/core/vitest.config.ts", "export default { test: {} };\n")
        self.write("packages/other/vitest.config.ts", "export default { test: {} };\n")
        self.write(
            "scripts/policy/coverage-ratchets.json",
            json.dumps(
                {
                    "units": [
                        {
                            "path": "packages/core",
                            "groups": [
                                {"name": "core", "paths": ["src/**"], "floors": {"lines": 80}}
                            ],
                        }
                    ]
                }
            ),
        )
        core_with_root = Target("core", self.repo / "packages/core", "typescript", self.repo)
        core_no_root = Target("core-plain", self.repo / "packages/core", "typescript")
        other_with_root = Target("other", self.repo / "packages/other", "typescript", self.repo)
        report = audit(
            (core_with_root, core_no_root, other_with_root), Policy(("coverage_thresholds",))
        )
        outcomes = {o["target"]: o for o in report["outcomes"]}

        self.assertEqual(outcomes["core"]["status"], "passed")
        self.assertEqual(outcomes["core"]["evidence"]["base"], "repository_root")
        self.assertEqual(
            outcomes["core"]["evidence"]["paths"], ["scripts/policy/coverage-ratchets.json"]
        )
        self.assertIn("scripts/policy/coverage-ratchets.json", outcomes["core"]["message"])

        # Without repository_root, Health never reads above the selected target.
        self.assertEqual(outcomes["core-plain"]["status"], "failed")
        # An unlisted sibling unit must not pass just because another unit is in ratchets,
        # and its evidence records the repository-root ratchets config that was inspected.
        self.assertEqual(outcomes["other"]["status"], "failed")
        self.assertEqual(outcomes["other"]["evidence"]["base"], "repository_root")
        self.assertIn(
            "scripts/policy/coverage-ratchets.json", outcomes["other"]["evidence"]["paths"]
        )

    def test_coverage_thresholds_nested_monorepo_and_edge_cases(self):
        # Nested monorepo target whose packages are split between its own and ancestor ratchets.
        self.write("sub/packages/a/vitest.config.ts", "export default { test: {} };\n")
        self.write("sub/packages/b/vitest.config.ts", "export default { test: {} };\n")
        self.write(
            "sub/scripts/policy/coverage-ratchets.json",
            json.dumps(
                {
                    "units": [
                        {
                            "path": "packages/a",
                            "groups": [{"name": "a", "paths": ["src/**"], "floors": {"lines": 80}}],
                        }
                    ]
                }
            ),
        )
        self.write(
            "scripts/policy/coverage-ratchets.json",
            json.dumps(
                {
                    "units": [
                        {
                            "path": "sub/packages/b",
                            "groups": [{"name": "b", "paths": ["src/**"], "floors": {"lines": 80}}],
                        }
                    ]
                }
            ),
        )
        nested = Target("sub", self.repo / "sub", "typescript", self.repo)
        nested_outcome = audit((nested,), Policy(("coverage_thresholds",)))["outcomes"][0]
        self.assertEqual(nested_outcome["status"], "passed")
        self.assertEqual(nested_outcome["evidence"]["metric"], "2/2")
        self.assertEqual(nested_outcome["evidence"]["base"], "repository_root")
        self.assertEqual(
            nested_outcome["evidence"]["paths"],
            [
                "sub/packages/*/vitest.config.ts",
                "sub/scripts/policy/coverage-ratchets.json",
                "scripts/policy/coverage-ratchets.json",
            ],
        )
        self.assertIn("sub/scripts/policy/coverage-ratchets.json", nested_outcome["message"])
        self.assertIn("scripts/policy/coverage-ratchets.json", nested_outcome["message"])

        # A self-gated vitest.config.ts still passes even if an ancestor ratchets file is broken.
        self.write(
            "packages/selfgated/vitest.config.ts",
            "export default { test: { coverage: { thresholds: { lines: 80 } } } };\n",
        )
        self.write("scripts/policy/coverage-ratchets.json", "{broken")
        self_gated = Target("selfgated", self.repo / "packages/selfgated", "typescript", self.repo)
        self.assertEqual(
            audit((self_gated,), Policy(("coverage_thresholds",)))["outcomes"][0]["status"],
            "passed",
        )

        # A Python target with repository_root is unaffected by an escaping root ratchets symlink.
        outside = self.root / "outside-py-ratchets.json"
        outside.write_text('{"units": []}')
        (self.repo / "scripts/policy/coverage-ratchets.json").unlink()
        (self.repo / "scripts/policy/coverage-ratchets.json").symlink_to(outside)
        self.write("py-unit/botcore.toml", "coverage_threshold = 80\n")
        py_unit = Target("py-unit", self.repo / "py-unit", "python", self.repo)
        self.assertEqual(
            audit((py_unit,), Policy(("coverage_thresholds",)))["outcomes"][0]["status"], "passed"
        )

    def test_coverage_thresholds_own_ratchets_requires_existing_ts_unit(self):
        self.write(
            "scripts/policy/coverage-ratchets.json",
            json.dumps(
                {
                    "units": [
                        {
                            "path": "packages/ghost",
                            "groups": [{"name": "g", "paths": ["src/**"], "floors": {"lines": 80}}],
                        }
                    ]
                }
            ),
        )
        self.assertEqual(self.run_check("coverage_thresholds")["status"], "failed")
        self.write("packages/ghost/package.json", '{"name": "ghost"}\n')
        result = self.run_check("coverage_thresholds")
        self.assertEqual(result["status"], "passed")
        self.assertEqual(result["evidence"]["metric"], "1")

    def test_coverage_thresholds_ratchets_rejects_zero_floors_bad_json_and_escaping_link(self):
        self.write("packages/core/vitest.config.ts", "export default { test: {} };\n")
        self.write(
            "scripts/policy/coverage-ratchets.json",
            json.dumps(
                {
                    "units": [
                        {
                            "path": "packages/core",
                            "groups": [
                                {"name": "core", "paths": ["src/**"], "floors": {"lines": 0}}
                            ],
                        }
                    ]
                }
            ),
        )
        unit = Target("core", self.repo / "packages/core", "typescript", self.repo)
        self.assertEqual(
            audit((unit,), Policy(("coverage_thresholds",)))["outcomes"][0]["status"], "failed"
        )

        self.write("scripts/policy/coverage-ratchets.json", "{broken")
        errored = audit((unit,), Policy(("coverage_thresholds",)))["outcomes"][0]
        self.assertEqual(errored["status"], "error")
        self.assertEqual(errored["evidence"]["error_type"], "JSONDecodeError")

        outside = self.root / "outside-ratchets.json"
        outside.write_text('{"units": []}')
        (self.repo / "scripts/policy/coverage-ratchets.json").unlink()
        (self.repo / "scripts/policy/coverage-ratchets.json").symlink_to(outside)
        escaped = audit((unit,), Policy(("coverage_thresholds",)))["outcomes"][0]
        self.assertEqual(escaped["status"], "unavailable")

    def test_coverage_thresholds_accepts_unit_own_ratchets_config(self):
        self.write("vitest.config.ts", "export default { test: {} };\n")
        self.write(
            "scripts/policy/coverage-ratchets.json",
            json.dumps(
                {
                    "units": [
                        {
                            "path": ".",
                            "groups": [
                                {"name": "root", "paths": ["src/**"], "floors": {"lines": 85}}
                            ],
                        }
                    ]
                }
            ),
        )
        result = self.run_check("coverage_thresholds")
        self.assertEqual(result["status"], "passed")
        self.assertIn("scripts/policy/coverage-ratchets.json", result["evidence"]["paths"])
        self.assertIn("scripts/policy/coverage-ratchets.json", result["message"])


if __name__ == "__main__":
    unittest.main()
