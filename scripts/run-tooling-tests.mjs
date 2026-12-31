#!/usr/bin/env node
/**
 * Runs the repository tooling tests. Git hooks export repository-local variables; fixtures must
 * never inherit them.
 *
 * The release-tooling suites exercise release scripts against temporary fixture repositories and
 * read only release inputs, so they are skipped when the change since the merge base with
 * origin/main (or AFD_BASE) touches none of RELEASE_INPUTS. `--all` or AFD_SCOPE=all runs them all.
 */
import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_BASES, resolveScope } from './affected/scope.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const testFiles = [
	'scripts/bloat-sweeper.test.mjs',
	'scripts/test-sweep-items-3-5.test.mjs',
	'scripts/defect-sweep-commands.test.mjs',
	'scripts/defect-sweep.test.mjs',
	'scripts/sweep-bugs.test.mjs',
	'scripts/build-site-afd-theme.test.mjs',
	'scripts/build-site-specimen.test.mjs',
	'scripts/build-site-umbel.test.mjs',
	'scripts/build-site-violet.test.mjs',
	'scripts/build-umbel-person-style.test.mjs',
	'scripts/umbel-shared-rules.test.mjs',
	'scripts/checkout-recovery.test.mjs',
	'scripts/playwright-install.test.mjs',
	'scripts/commit-credit.test.mjs',
	'scripts/merge-lane-attribution.test.mjs',
	'scripts/check-file-size.test.mjs',
	'scripts/check-clone-spread.test.mjs',
	'scripts/check-new-file-size.test.mjs',
	'scripts/check-portability.test.mjs',
	'scripts/check-skill-versions.test.mjs',
	'scripts/check-doc-lines.test.mjs',
	'scripts/check-doc-scenarios.test.mjs',
	'scripts/check-doc-links.test.mjs',
	'scripts/check-store-capabilities.test.mjs',
	'scripts/check-tailnet-literals.test.mjs',
	'scripts/generate-error-codes.test.mjs',
	'scripts/epic-cost.test.mjs',
	'scripts/check-process.test.mjs',
	'scripts/check-vector-drift.test.mjs',
	'scripts/check-capabilities.test.mjs',
	'scripts/check-spec-registry.test.mjs',
	'scripts/maturity.test.mjs',
	'scripts/site-indexing.test.mjs',
	'scripts/check-site.test.mjs',
	'scripts/check-site-width.test.mjs',
	'scripts/gate-discipline.test.mjs',
	'scripts/discovery-runners.test.mjs',
	'scripts/check-coverage-ratchets.test.mjs',
	'scripts/health-history.test.mjs',
	'scripts/measures-producers.test.mjs',
	'scripts/check-versions.test.mjs',
	'scripts/stamp-site-versions.test.mjs',
	'scripts/repository-contract.test.mjs',
	'scripts/check-boundaries.test.mjs',
	'scripts/check-kernel-domains.test.mjs',
	'scripts/check-loam-app-state.test.mjs',
	'scripts/skill-profiles.test.mjs',
	'scripts/specimen-provenance.test.mjs',
	'scripts/fast-af-provenance.test.mjs',
	'scripts/violet-provenance.test.mjs',
	'scripts/plugin-manifest.test.mjs',
	'scripts/loam-exit-check.test.mjs',
	'scripts/release-control.test.mjs',
	'scripts/release-prerelease.test.mjs',
	'scripts/release-track.test.mjs',
	'scripts/release/api-report.test.mjs',
	'scripts/release/changeset.test.mjs',
	'scripts/release/control.test.mjs',
	'scripts/release/fragments.test.mjs',
	'scripts/release/language.test.mjs',
	'scripts/release/major-windows.test.mjs',
	'scripts/release/manifest-requirements.test.mjs',
	'scripts/release/manifest-breaks.test.mjs',
	'scripts/release/provenance.test.mjs',
	'scripts/release/scoped-majors.test.mjs',
	'scripts/release/binding-wiring.test.mjs',
	'scripts/release-native.test.mjs',
	'scripts/release-finalize.test.mjs',
	'scripts/release-claim.test.mjs',
	'scripts/release-pr-author.test.mjs',
	'scripts/release-version-pr.test.mjs',
	'scripts/release-readback.test.mjs',
	'scripts/registry-readback.test.mjs',
	'scripts/release-recovery-approval.test.mjs',
	'scripts/release-stranded.test.mjs',
	'scripts/run-tooling-tests.test.mjs',
	'scripts/affected.test.mjs',
	'scripts/factory-units.test.mjs',
	'scripts/factory-site-server.test.mjs',
	'scripts/cargo-target.test.mjs',
	'scripts/rust-semver-release-type.test.mjs',
	'scripts/python-api-break.test.mjs',
	'scripts/rust-sweep.test.mjs',
	'scripts/umbel-components.test.mjs',
	'scripts/factory-gateway-mcp.test.mjs',
	'scripts/factory-cell-hook.test.mjs',
	'scripts/ci/check-workflow-yaml.test.mjs',
	'scripts/ci-verdict.test.mjs',
	'scripts/check-workflow-inputs.test.mjs',
	'scripts/merge-group-contract.test.mjs',
	'scripts/check-pr-title.test.mjs',
	'scripts/check-pr-author.test.mjs',
	'scripts/push-tested.test.mjs',
	'scripts/scheduled-failure-issue.test.mjs',
	'scripts/dependency-upkeep.test.mjs',
	'scripts/prune-codeql-trap-caches.test.mjs',
	'scripts/sync-ci.test.mjs',
	'scripts/verify-record.test.mjs',
	'scripts/verify-carry.test.mjs',
	'scripts/verify-steps.test.mjs',
	'scripts/verify-runs.test.mjs',
	'scripts/review-record.test.mjs',
	'scripts/findings.test.mjs',
	'scripts/findings-lists.test.mjs',
	'scripts/findings-cpp.test.mjs',
	'scripts/findings-cpp-make.test.mjs',
	'scripts/findings-prove.test.mjs',
	'scripts/findings-prove-added.test.mjs',
	'scripts/gate-decisions.test.mjs',
	'scripts/gate-decisions-archived-moves.test.mjs',
	'scripts/provenance-merge.test.mjs',
	'scripts/generated-tables-merge.test.mjs',
	'scripts/base-sync.test.mjs',
	'scripts/branch-squash.test.mjs',
	'scripts/found-by.test.mjs',
	'scripts/scoped-major-binding.test.mjs',
	'scripts/components-brief-hook.test.mjs',
	'scripts/components-brief.test.mjs',
	'scripts/page-check.test.mjs',
	'scripts/issue-labels.test.mjs',
	'scripts/issue-claim.test.mjs',
	'scripts/triage-gate-decisions.test.mjs',
	'scripts/codemods/violet-prefix.test.mjs',
	'scripts/release/exec-tool.test.mjs',
	'tests/consumers/pnpm.test.mjs',
];

/** Suites that test the release tooling with fixture repositories. */
export const releaseTestFiles = testFiles.filter((file) =>
	/^scripts\/(release[-/]|registry-readback)/.test(file)
);

/** Repository paths the release-tooling suites read; a change to any of them runs the suites. */
export const RELEASE_INPUTS = [
	'.changeset/',
	'.github/workflows/',
	'.nvmrc',
	'.release/',
	'package.json',
	'pnpm-lock.yaml',
	'scripts/',
];

/** The test files to run for a resolved scope, and the reason any were skipped. */
export function selectToolingTests(scope, files = testFiles) {
	if (scope.mode === 'all') return { files };
	if (scope.files.some((file) => RELEASE_INPUTS.some((input) => file.startsWith(input))))
		return { files };
	return {
		files: files.filter((file) => !releaseTestFiles.includes(file)),
		skipped: `release-tooling suites skipped: no change to ${RELEASE_INPUTS.join(', ')}`,
	};
}

export function fixtureEnvironment(environment = process.env) {
	return Object.fromEntries(
		Object.entries(environment).filter(
			([name]) =>
				!name.startsWith('GIT_') && name !== 'NODE_TEST_CONTEXT' && name !== 'AFD_VERIFY_RUN_ID'
		)
	);
}

export function runToolingTests({
	directory = root,
	files = testFiles,
	environment = process.env,
} = {}) {
	return execFileSync(process.execPath, ['--test', ...files], {
		cwd: directory,
		env: fixtureEnvironment(environment),
		stdio: 'inherit',
	});
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		const scope = resolveScope({
			root,
			all: process.argv.includes('--all') || process.env.AFD_SCOPE === 'all',
			bases: process.env.AFD_BASE ? [process.env.AFD_BASE] : DEFAULT_BASES,
		});
		const { files, skipped } = selectToolingTests(scope);
		if (skipped) console.error(`[affected] ${skipped}`);
		runToolingTests({ files });
	} catch (error) {
		process.exitCode = error.status || 1;
	}
}
