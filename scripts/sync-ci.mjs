#!/usr/bin/env node
/**
 * Synchronizes CI workflow path filters from `scripts/ci/workflow-graph.mjs` and generates
 * `scripts/affected/suites.generated.mjs` directly from `.github/workflows/*.yml` (#1800).
 *
 * Each generated local step built from a workflow step names that step as its `origin` (`local`), so
 * a local run of it is a run of that check; the module's `CHECK` names the `ci.yml` step that
 * `pnpm verify`'s first step, `pnpm check`, stands in for.
 *
 * Usage:
 *   node scripts/sync-ci.mjs --check   # exit 1 on any drift between graph, workflows, and suites
 *   node scripts/sync-ci.mjs --write   # rewrite drifted workflow paths, scope checkouts and suites.generated.mjs
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateWorkflowYaml, workflowYamlProblems } from './ci/check-workflow-yaml.mjs';
import { parseWorkflow } from './ci/parse-workflow.mjs';
import { resolveWorkflowPaths, WORKFLOW_GRAPH } from './ci/workflow-graph.mjs';

const UNFILTERED = new Set(['ci.yml', 'ci-ok.yml', 'author-gate.yml']);

/**
 * Local suite extraction specification per path-filtered workflow.
 *
 * Steps are extracted from the parsed workflow YAML jobs (verified against the workflow's actual
 * steps and gates) with minimal local adaptations (adding `--no-fail-fast` to `cargo test`,
 * stripping CI-only `--reporter=github-actions`, and naming remote-only legs).
 */
const SUITE_CONFIG = [
	{
		workflow: 'violet.yml',
		tools: ['chromium'],
		extract(wf) {
			requireGate(wf, 'run');
			requireStepRun(wf, 'suites-and-consumers', 'lint');
			requireStepRun(wf, 'suites-and-consumers', 'test:db');
			requireStepRun(wf, 'suites-and-consumers', 'verify-artifacts.mjs');
			const lintStep = findStep(wf, 'suites-and-consumers', (s) => /violet-api lint$/.test(s.run));
			const testStep = findStep(wf, 'suites-and-consumers', (s) => /violet-api test$/.test(s.run));
			return [
				// A root script that runs more than one workflow step, so a check of its own
				{ gate: 'run', run: 'pnpm test:violet' },
				local(lintStep, { gate: 'run' }),
				local(testStep, {
					gate: 'run',
					run: testStep.run.replace(/^pnpm -F /, 'pnpm --no-bail -F '),
				}),
			];
		},
	},
	{
		workflow: 'fast-af.yml',
		tools: ['chromium'],
		remote:
			'fast-element on Firefox and WebKit (daily) and its upstream test:ci documentation checks, and violet-elements on Firefox and WebKit (run locally with pnpm -F @lushly-dev/violet-elements test:browser:all)',
		extract(wf) {
			requireGate(wf, 'runtime');
			requireGate(wf, 'components');
			const runtimeBuild = findStep(
				wf,
				'runtime',
				(s) => s.run === 'pnpm -F @lushly-dev/fast-element build'
			);
			requireStepRun(wf, 'runtime', 'test:chromium');
			const compBuild = findStep(wf, 'components', (s) =>
				s.run.includes('violet-elements..." build')
			);
			const compTypecheck = findStep(wf, 'components', (s) =>
				s.run.includes('violet-elements typecheck')
			);
			const compExports = findStep(wf, 'components', (s) =>
				s.run.includes('violet-elements verify:exports')
			);
			requireStepRun(wf, 'components', 'theme:build');
			const compTaxonomy = findStep(wf, 'components', (s) =>
				s.run.includes('violet-elements taxonomy:check')
			);
			const compLint = findStep(wf, 'components', (s) => s.run.includes('violet-elements lint'));
			const compBrowser = findStep(
				wf,
				'components',
				(s) => s.run === 'pnpm -F @lushly-dev/violet-elements test:browser'
			);
			requireStepRun(wf, 'components', 'violet-elements test:browser:firefox');
			requireStepRun(wf, 'components', 'violet-elements test:browser:webkit');
			const artifacts = findStep(wf, 'components', (s) =>
				s.run.includes('tests/consumers/fast-af/verify-artifacts.mjs')
			);
			return [
				local(runtimeBuild, { gate: 'runtime' }),
				// One script of the step's loop, so a check of its own
				{ gate: 'runtime', run: 'pnpm -F @lushly-dev/fast-element test:chromium' },
				local(compBuild, { gate: 'components' }),
				local(compTypecheck, { gate: 'components' }),
				local(compExports, { gate: 'components' }),
				{ gate: 'components', run: 'node scripts/fast-af-generated.mjs' },
				local(compTaxonomy, { gate: 'components' }),
				local(compLint, { gate: 'components' }),
				local(compBrowser, { gate: 'components' }),
				local(artifacts, {
					gate: 'components',
					run: 'node tests/consumers/fast-af/verify-artifacts.mjs --browser chromium',
				}),
			];
		},
	},
	{
		workflow: 'specimen.yml',
		tools: ['chromium', 'cargo'],
		remote:
			"the prebuilt hosts of the other platforms (host-packages); pnpm test:specimen packs this one's",
		extract(wf) {
			requireGate(wf, 'run');
			requireGate(wf, 'stories');
			requireGate(wf, 'host');
			requireGate(wf, 'hosts');
			requireGate(wf, 'patterns');
			requireStepRun(wf, 'browser-and-consumers', 'specimen test:browser:prebuilt');
			requireStepRun(wf, 'stories', 'test:stories');
			requireStepRun(wf, 'host-packages', 'build:host');
			const hostSteps = extractCargoSteps(wf, 'host', { gate: 'host' });
			return [
				// Root scripts that run more than one workflow step, so checks of their own
				{ gate: 'run', run: 'pnpm test:specimen' },
				{ gate: 'stories', run: 'pnpm test:stories' },
				...hostSteps,
				{
					gate: 'hosts',
					run: 'pnpm -F @lushly-dev/specimen build:host && pnpm -F @lushly-dev/specimen stage:host',
				},
				...[
					findStep(wf, 'patterns', (step) => step.run.includes('specimen-server..." build')),
					findStep(wf, 'linux-host', (step) => step.run.startsWith('cargo build --release')),
					findStep(wf, 'patterns', (step) => step.run.startsWith('cargo build')),
					findStep(wf, 'patterns', (step) => step.run.includes('test:scenarios')),
				].map((step) => {
					return local(step, {
						gate: 'patterns',
						...(step.workingDirectory ? { cwd: step.workingDirectory } : {}),
					});
				}),
			];
		},
	},
	{
		workflow: 'health-dashboard.yml',
		tools: ['chromium', 'uv'],
		extract(wf) {
			requireGate(wf, 'run');
			const picks = [
				(s) => s.run.includes('health-dashboard..." build'),
				(s) => s.run.includes('fixtures:check'),
				(s) => s.run.includes('verify-health-isolation.mjs'),
				(s) => s.run.includes('test:browser'),
			];
			return picks.map((pred) => local(findStep(wf, 'dashboard', pred), { gate: 'run' }));
		},
	},
	{
		workflow: 'loam.yml',
		tools: ['chromium', 'cargo', 'openssl'],
		remote:
			'the daily/manual long editor walk (run locally with pnpm -F @lushly-dev/loam-web test:walk:long)',
		extract(wf) {
			requireGate(wf, 'run');
			requireGate(wf, 'mounted');
			requireGate(wf, 'hosted');
			const steps = [];
			const find = (job, pred) => findStep(wf, job, pred);
			steps.push(
				local(
					find('loam', (s) => s.run.includes('loam-web..."')),
					{ gate: 'run' }
				)
			);
			steps.push(
				local(
					find('loam', (s) => s.run.includes('typecheck')),
					{ gate: 'run' }
				)
			);
			const unit = find('loam', (s) => s.run.includes('test --coverage'));
			steps.push(
				local(unit, {
					gate: 'run',
					run: stripCiReporter(unit.run).replace(/^pnpm -F /, 'pnpm --no-bail -F '),
				})
			);
			// Phase 7's P7-A5 timing, uninstrumented beside the covered units (#4489).
			steps.push(
				local(
					find('loam', (s) => s.run.includes('test:p7-a5-timing')),
					{ gate: 'run' }
				)
			);
			for (const name of ["AFD's lean path", "AFD's identity path"]) {
				const step = find('loam', (s) => s.name === name);
				for (const line of splitCommands(step.run)) {
					steps.push(local(step, { gate: 'run', run: stripCiReporter(line) }));
				}
			}
			for (const pred of [
				(s) => s.run.includes('theme:check'),
				(s) => s.run.includes('lint:tokens'),
			]) {
				steps.push(local(find('loam', pred), { gate: 'run' }));
			}
			// CI splits the Chromium suite between the `loam` job (shard 1 and conformance) and the `chromium` jobs, and the
			// walk's seeds between the `walk` jobs (#902); a local run takes each whole, so the steps are its own, with no
			// origin. The shards' order and count are held by scripts/repository-contract.test.mjs.
			requireStepRun(wf, 'loam', 'test:browser:shard --shard=');
			requireStepRun(wf, 'loam', 'test:conformance');
			requireStepRun(wf, 'chromium', 'test:browser:shard --shard=');
			steps.push({ gate: 'run', run: 'pnpm -F @lushly-dev/loam-web test:browser' });
			// The renderer frame's own suite (phase 7's P7-A2) shares the `loam` job's Chromium step.
			requireStepRun(wf, 'loam', 'loam-renderer test:browser --project chromium');
			steps.push({
				gate: 'run',
				run: 'pnpm -F @lushly-dev/loam-renderer test:browser --project chromium',
			});
			requireStepRun(wf, 'walk', 'test:walk');
			requireStepRun(wf, 'walk-long', 'test:walk:long');
			steps.push({ gate: 'run', run: 'pnpm -F @lushly-dev/loam-web test:walk' });
			// Each engine's step runs the web host's suite, then the renderer frame's: a local step for each line.
			const firefox = find('firefox', (s) => s.run.includes('test:firefox'));
			for (const line of splitCommands(firefox.run))
				steps.push(local(firefox, { gate: 'run', run: line }));
			const webkit = find('webkit', (s) => s.run.includes('test:webkit'));
			for (const line of splitCommands(webkit.run))
				steps.push(local(webkit, { gate: 'run', platform: 'darwin', run: line }));
			steps.push(
				local(
					find('loam', (s) => s.run.includes('budget')),
					{ gate: 'run' }
				)
			);
			steps.push(
				local(
					find('mounted', (s) => s.run.includes('loam-web..."')),
					{ gate: 'mounted' }
				)
			);
			steps.push(
				local(
					find('mounted', (s) => s.run.includes('test:mounted')),
					{ gate: 'mounted' }
				)
			);
			const hostedBuild = find('hosted', (s) => s.run.includes('loam-host..." build'));
			steps.push(local(hostedBuild, { gate: 'hosted' }));
			const hostedTypecheck = find('hosted', (s) => s.run.includes('typecheck:hosted'));
			for (const line of splitCommands(hostedTypecheck.run)) {
				steps.push(local(hostedTypecheck, { gate: 'hosted', run: line }));
			}
			const hostedUnit = find('hosted', (s) => s.run.includes('loam-host test --coverage'));
			steps.push(local(hostedUnit, { gate: 'hosted', run: stripCiReporter(hostedUnit.run) }));
			const hostPath = find('hosted', (s) => s.name === "AFD's host path");
			for (const line of splitCommands(hostPath.run)) {
				steps.push(local(hostPath, { gate: 'hosted', run: stripCiReporter(line) }));
			}
			steps.push(
				local(
					find('hosted', (s) => s.run.includes('test:hosted')),
					{ gate: 'hosted' }
				)
			);
			steps.push(
				local(
					find('hosted', (s) => s.run.includes('test:production')),
					{ gate: 'hosted' }
				)
			);
			steps.push(
				local(
					find('hosted', (s) => s.run.includes('test:mounted:hosted')),
					{ gate: 'hosted' }
				)
			);
			steps.push(
				local(
					find('image', (s) => s.run.includes('test:image')),
					{ gate: 'hosted', optionalTools: ['docker', 'openssl'] }
				)
			);
			return steps;
		},
	},
	{
		workflow: 'auth-browser.yml',
		tools: ['chromium'],
		extract(wf) {
			const build = findStep(
				wf,
				'browser',
				(s) => s.run.includes('afd-auth') && s.run.includes('build')
			);
			const test = findStep(wf, 'browser', (s) => s.run.includes('test:browser'));
			return [
				local(build, {
					run: build.run.replace(/@lushly-dev\/afd-auth\.\.\./, '"@lushly-dev/afd-auth..."'),
				}),
				local(test),
			];
		},
	},
	{
		workflow: 'site.yml',
		tools: ['chromium'],
		extract(wf) {
			const fixtures = findStep(wf, 'width', (s) =>
				s.run.includes('check-site-width.browser.test.mjs')
			);
			const check = findStep(wf, 'width', (s) => s.run === 'node scripts/check-site-width.mjs');
			return [local(fixtures), local(check)];
		},
	},
	{
		workflow: 'hosted-fixtures.yml',
		tools: ['chromium', 'openssl'],
		extract(wf) {
			const step = findStep(wf, 'local', (s) => s.run.includes('test:hosted:local'));
			return [local(step)];
		},
	},
	{
		workflow: 'python.yml',
		tools: ['uv'],
		remote:
			'Python 3.11 to 3.14, the wheel install smoke test per extra, the Windows test job, and the API break check against the last python-v* tag',
		extract(wf) {
			return extractUvSteps(wf, 'test', { includeRuffFormat: true });
		},
	},
	{
		workflow: 'alfred.yml',
		tools: ['uv'],
		remote: 'Python 3.11 and the isolated wheel smoke test',
		extract(wf) {
			return extractUvSteps(wf, 'test-and-package', {
				includeRuffFormat: true,
				rewrite: (cmd) => cmd.replace(/pytest tests\/ -v$/, 'pytest tests/ -q'),
			});
		},
	},
	{
		workflow: 'botcore.yml',
		tools: ['uv'],
		remote: 'Python 3.11',
		extract(wf) {
			const buildStep = findStep(wf, 'core-and-package', (s) =>
				s.run.includes('afd-testing..." build')
			);
			// The tag fetch stays remote: a local run uses the clone's tags (fetch them to be current),
			// and the check names the tag it compared with.
			const skillStep = findStep(wf, 'core-and-package', (s) =>
				s.run.includes('check-skill-versions.mjs')
			);
			const steps = [local(skillStep), local(buildStep)];
			steps.push(...extractUvSteps(wf, 'core-and-package', { includeRuffFormat: true }));
			for (const script of ['scripts/package_tests.py', 'scripts/package_smoke.py']) {
				const s = findStep(wf, 'core-and-package', (st) => st.run.includes(script));
				steps.push(local(s, { cwd: wf.jobs['core-and-package'].defaultWorkingDirectory }));
			}
			return steps;
		},
	},
	{
		workflow: 'botcore-factory.yml',
		tools: ['uv'],
		remote: 'Python 3.11, and the suite on Linux, macOS and Windows',
		extract(wf) {
			const buildStep = findStep(wf, 'plugin', (s) => s.run.includes('afd-testing..." build'));
			const buildLine = splitCommands(buildStep.run).find((l) => l.includes('afd-testing'));
			const uvSteps = extractUvSteps(wf, 'plugin', {
				includeRuffFormat: true,
				rewrite: (cmd) => cmd.replace(/ --python \$\{\{[^}]+\}\}/g, ''),
			});
			return [local(buildStep, { run: buildLine }), ...uvSteps];
		},
	},
	{
		workflow: 'health.yml',
		tools: ['uv'],
		remote: 'Python 3.11',
		extract(wf) {
			const steps = extractUvSteps(wf, 'test-and-package', {
				includeRuffFormat: true,
				rewrite: (cmd) => cmd.replace(/ --python \$\{\{[^}]+\}\}/g, ''),
			});
			const smoke = findStep(wf, 'test-and-package', (s) => s.run.includes('package_smoke.py'));
			steps.push(local(smoke, { cwd: wf.jobs['test-and-package'].defaultWorkingDirectory }));
			return steps;
		},
	},
	{
		workflow: 'rust.yml',
		tools: ['cargo'],
		remote:
			'the wasm32 checks and tests, the MSRV matrix, the docs.rs build, cargo semver-checks, and the Windows test job',
		extract(wf) {
			return extractCargoSteps(wf, 'check', {
				skip: (cmd) =>
					(cmd.includes('journal-file-shared') && cmd.startsWith('cargo clippy')) ||
					cmd.includes('--target wasm32-unknown-unknown'),
			});
		},
	},
	{
		workflow: 'loam-plugins.yml',
		tools: ['cargo', 'chromium'],
		remote:
			'Linux, the release-profile test-doubles check, the Linux scenario run against loam-mail test-world, and the mail engine suite on macOS and Windows (daily/manual)',
		extract(wf) {
			requireGate(wf, 'mail');
			requireGate(wf, 'mailapp');
			requireGate(wf, 'violet');
			requireGate(wf, 'health');
			const mailSteps = extractCargoSteps(wf, 'mail', { gate: 'mail' }).map((step) => ({
				...step,
				tools: ['cargo'],
			}));
			// A plugin app's job: its pnpm steps, under the gate of the same name.
			const pnpmSteps = (job) => {
				const found = wf.jobs[job];
				if (!found) throw new Error(`loam-plugins.yml is missing job "${job}"`);
				const steps = found.steps
					.filter((s) => typeof s.run === 'string' && s.run.startsWith('pnpm '))
					.map((s) =>
						local(stepOf(wf, job, s), {
							gate: job,
							tools: s.run.includes('test:specimen')
								? ['cargo', 'chromium']
								: s.run.includes('test:browser')
									? ['chromium']
									: [],
						})
					);
				if (steps.length === 0) throw new Error(`loam-plugins.yml job "${job}" has no pnpm steps`);
				return steps;
			};
			return [
				...mailSteps,
				...pnpmSteps('mailapp'),
				...pnpmSteps('violet'),
				...pnpmSteps('health'),
			];
		},
	},
	{
		workflow: 'loam-desktop.yml',
		tools: ['cargo'],
		remote:
			"the WebDriver suite (P6-D1 to P6-D4, P6-D6 to P6-D8, P5-A1, P5-A2, P5-A6, P5-A8, P5-A9 with the mail engine's test build) under tauri-driver on Linux (PRs) and Windows (daily/manual), the macOS WKWebView checks (test:macos), each OS's unsigned installers and P6-D5 HTTPS updater suite (Build the installers), and the copilot keys through a real Secret Service or login keychain and a terminal (#3576)",
		extract(wf) {
			requireGate(wf, 'run');
			// #3576's step runs inside a D-Bus session with an unlocked gnome-keyring, which no local run has: remote only.
			// The skip holds only while that step holds its one keychain command, so moving or removing it fails here.
			const KEYCHAIN = 'cargo test --locked --lib keychain::';
			const secretService = findStep(wf, 'linux', (s) => s.name?.includes('(#3576)'));
			if (splitCommands(secretService.run).filter((cmd) => cmd.startsWith(KEYCHAIN)).length !== 1)
				throw new Error(`loam-desktop.yml: the #3576 step no longer runs "${KEYCHAIN}" once`);
			let skipped = 0;
			const cargo = extractCargoSteps(wf, 'linux', {
				gate: 'run',
				skip: (cmd) => cmd.startsWith(KEYCHAIN) && ++skipped > 0,
			});
			if (skipped !== 1)
				throw new Error(
					`loam-desktop.yml: "${KEYCHAIN}" must run once in the Linux job, in the #3576 step`
				);
			// P6-D8's store suite (phase 6 specification, 10.5): Node against the Rust store, no WebDriver.
			const store = findStep(wf, 'linux', (s) =>
				s.run.startsWith('pnpm -F @lushly-dev/loam-desktop test:store')
			);
			return [
				...cargo,
				local(store, { gate: 'run' }),
				// No workflow step runs this build alone, so a check of its own
				{
					gate: 'run',
					cwd: 'endpoints/loam/packages/desktop/src-tauri',
					run: 'cargo build --locked',
				},
			];
		},
	},
	{
		workflow: 'umbel-release-build.yml',
		tools: ['cargo'],
		remote:
			'the multi-platform release matrix (Linux x86_64/AArch64, universal macOS, plus Windows when enabled), native smoke tests, SHA256SUMS, and two-platform OCI image index',
		extract(wf) {
			const buildFirstParty = findStep(
				wf,
				'build',
				(s) =>
					s.run ===
					'cargo build --locked --release -p umbel-first-party --features store-postgres --bin umbel-first-party'
			);
			const buildHook = findStep(
				wf,
				'build',
				(s) => s.run === 'cargo build --locked --release -p umbel-hook --bin umbel-hook'
			);
			requireStepRun(wf, 'build', 'pack-umbel-release.py');
			requireStepRun(wf, 'smoke', 'workspace doctor');
			requireStepRun(wf, 'assemble', 'pack-umbel-release.py assemble');
			return [
				local(buildFirstParty, { tools: ['cargo'], cwd: buildFirstParty.workingDirectory }),
				local(buildHook, { tools: ['cargo'], cwd: buildHook.workingDirectory }),
			];
		},
	},
	{
		workflow: 'umbel.yml',
		tools: ['cargo', 'initdb', 'postgres', 'psql', 'pg_dump', 'softhsm2-util'],
		remote:
			"Linux (including PostgreSQL 16, 18 and 19 backends, and 17 daily), the per-feature and wasm32-wasip2 clippy legs, the AVX2 check of the onnx job's runner, the Umbel Windows suite (clippy and workspace tests minus PostgreSQL) and the Loam OS host's Windows suite, plugin isolation, and daily macOS guides, PostgreSQL 18 + SoftHSM and MSRV 1.97 checks",
		extract(wf) {
			requireGate(wf, 'host');
			requireGate(wf, 'loamos');
			requireGate(wf, 'conformance');
			requireGate(wf, 'embedonnx');
			requireGate(wf, 'guides');
			const cwd = wf.jobs.check.defaultWorkingDirectory;
			const guidesCwd = wf.jobs.guides?.defaultWorkingDirectory;
			const guidesSteps = [
				findStep(wf, 'guides', (s) =>
					s.run.startsWith('cargo build --locked -p umbel-hook --bin umbel-hook')
				),
				findStep(wf, 'guides', (s) =>
					s.run.startsWith(
						'cargo test --locked --no-fail-fast -p umbel --test it -- guide_references::'
					)
				),
				findStep(wf, 'guides', (s) =>
					s.run.startsWith(
						'cargo test --locked --no-fail-fast -p umbel-first-party --test it -- guide_walk::'
					)
				),
			].map((step) => local(step, { gate: 'guides', tools: ['cargo'], cwd: guidesCwd }));
			// The `embed-onnx` job's cargo steps (#4097); its AVX2 step reads the runner's
			// /proc/cpuinfo, which says nothing of the machine running verify.
			const embedOnnxCwd = wf.jobs['embed-onnx']?.defaultWorkingDirectory;
			const embedOnnxSteps = [
				findStep(wf, 'embed-onnx', (s) =>
					s.run.startsWith('cargo clippy --locked -p umbel-embed --features onnx')
				),
				findStep(wf, 'embed-onnx', (s) =>
					s.run.startsWith(
						'cargo clippy --locked -p umbel --lib --no-default-features --features embed-onnx'
					)
				),
				findStep(wf, 'embed-onnx', (s) =>
					s.run.startsWith('cargo test --locked --no-fail-fast -p umbel-embed --features onnx')
				),
			].map((step) => local(step, { gate: 'embedonnx', tools: ['cargo'], cwd: embedOnnxCwd }));
			// The refusal itself, not the step's diagnostic line, which reads /proc/cpuinfo too
			requireStepRun(wf, 'embed-onnx', 'grep -qw avx2 /proc/cpuinfo');
			const loamOsCwd = wf.jobs['loam-os']?.defaultWorkingDirectory;
			const loamOsSteps = [
				findStep(wf, 'loam-os', (s) => s.run === 'cargo fmt --all --check'),
				findStep(wf, 'loam-os', (s) => s.run.startsWith('cargo clippy --locked')),
				findStep(wf, 'loam-os', (s) => s.run.startsWith('cargo test --no-fail-fast')),
			].map((step) => local(step, { gate: 'loamos', tools: ['cargo'], cwd: loamOsCwd }));
			const fmt = findStep(wf, 'check', (s) => s.run === 'cargo fmt --all --check');
			const clippy = findStep(wf, 'check', (s) =>
				s.run.startsWith('cargo clippy --locked --workspace')
			);
			const buildComp = findStep(wf, 'check', (s) =>
				s.run.startsWith('cargo build --locked --release --target wasm32-wasip2')
			);
			const buildHello = findStep(wf, 'check', (s) =>
				s.run.startsWith('cargo build --locked -p umbel-plugin-hello')
			);
			const clippySdkAll = findStep(wf, 'check', (s) =>
				s.run.includes('cargo clippy --locked -p umbel-sdk --all-features --all-targets')
			);
			const testSdkAll = findStep(wf, 'check', (s) =>
				s.run.startsWith('cargo test --locked --no-fail-fast -p umbel-sdk --all-features')
			);
			const pkgStore = findStep(wf, 'check', (s) =>
				s.run.startsWith('cargo package --locked -p umbel-store')
			);
			const pkgSdk = findStep(
				wf,
				'check',
				(s) => s.run.startsWith('cargo package --locked') && s.run.includes('-p umbel-sdk')
			);
			requireStepRun(wf, 'knowledge', 'umbel-store-embedded');
			// The `hosted` job (phase 5's exit) runs `umbel-first-party`'s `exit_hosted` and
			// `hosted_` tests, which the workspace test step below runs locally too.
			requireStepRun(wf, 'hosted', 'exit_hosted');
			const backendsClippy = findStep(wf, 'backends', (s) =>
				s.run.startsWith('cargo clippy --locked -p umbel-testkit-pg')
			);
			const backendsHostClippy = findStep(wf, 'backends', (s) =>
				s.run.startsWith('cargo clippy --locked -p umbel --features store-postgres')
			);
			const backendsHostPgOnlyClippy = findStep(wf, 'backends', (s) =>
				s.run.startsWith(
					'cargo clippy --locked -p umbel --lib --no-default-features --features store-postgres'
				)
			);
			const backendsFirstPartyClippy = findStep(wf, 'backends', (s) =>
				s.run.startsWith('cargo clippy --locked -p umbel-first-party --features store-postgres')
			);
			const backendsTest = findStep(wf, 'backends', (s) =>
				s.run.startsWith('cargo test --locked --no-fail-fast -p umbel-testkit-pg')
			);
			const backendsHostUnitTest = findStep(wf, 'backends', (s) =>
				s.run.startsWith(
					'cargo test --locked --no-fail-fast -p umbel --features store-postgres --lib'
				)
			);
			const backendsHostTest = findStep(wf, 'backends', (s) =>
				s.run.startsWith(
					'cargo test --locked --no-fail-fast -p umbel --features store-postgres --test it'
				)
			);
			const backendsExitTest = findStep(wf, 'backends', (s) =>
				s.run.startsWith(
					'cargo test --locked --release --no-fail-fast -p umbel-first-party --features store-postgres --test it -- exit_backends::'
				)
			);
			const backendsHostedExitTest = findStep(wf, 'backends', (s) =>
				s.run.startsWith(
					'cargo test --locked --release --no-fail-fast -p umbel-first-party --features store-postgres --test it -- exit_hosted::'
				)
			);
			const confSteps = wf.jobs.conformance.steps
				.filter(
					(s) =>
						s.run &&
						(s.run.includes('afd-cli') ||
							s.run.includes('test:conformance:umbel') ||
							s.run.includes('external-clients.sh'))
				)
				.map((s) => {
					const step = stepOf(wf, 'conformance', s);
					if (s.run.includes('afd-cli'))
						return local(step, {
							gate: 'conformance',
							tools: [],
							run: 'pnpm -F "@lushly-dev/afd-cli..." build',
						});
					if (s.run.includes('external-clients.sh'))
						return local(step, {
							gate: 'conformance',
							tools: ['cargo'],
							run: 'bash endpoints/umbel/tests/scripts/external-clients.sh',
						});
					return local(step, { gate: 'conformance', tools: ['cargo'] });
				});
			return [
				local(fmt, { gate: 'host', tools: ['cargo'], cwd }),
				local(clippy, { gate: 'host', tools: ['cargo'], cwd }),
				...clippySdkAll.run
					.split('\n')
					.map((run) => run.trim())
					.filter((run) => run && !run.startsWith('#'))
					.map((run) => local(clippySdkAll, { gate: 'host', tools: ['cargo'], cwd, run })),
				// The rest but the two builds run what several jobs split between them, so they are
				// checks of their own
				{
					gate: 'host',
					tools: ['cargo'],
					cwd,
					run: 'cargo clippy --locked --target wasm32-wasip2 -p umbel-plugin-components --features component -- -D warnings',
				},
				local(buildComp, { gate: 'host', tools: ['cargo'], cwd }),
				local(buildHello, { gate: 'host', tools: ['cargo'], cwd }),
				{
					gate: 'host',
					tools: ['cargo'],
					cwd,
					run: 'cargo test --no-fail-fast --locked --workspace --exclude umbel-store-embedded --exclude umbel-testkit-pg --exclude umbel-store-postgres',
				},
				local(testSdkAll, { gate: 'host', tools: ['cargo'], cwd }),
				// Local packaging allows uncommitted working-tree edits, so these are checks of their own
				{
					gate: 'host',
					tools: ['cargo'],
					cwd,
					run: pkgStore.run.replace(
						'cargo package --locked ',
						'cargo package --locked --allow-dirty '
					),
				},
				{
					gate: 'host',
					tools: ['cargo'],
					cwd,
					run: pkgSdk.run.replace(
						'cargo package --locked ',
						'cargo package --locked --allow-dirty '
					),
				},
				{
					gate: 'host',
					tools: ['cargo'],
					cwd,
					run: 'cargo clippy --locked -p umbel-store -p umbel-store-embedded --all-targets -- -D warnings',
				},
				{
					gate: 'host',
					tools: ['cargo'],
					cwd,
					run: 'cargo test --no-fail-fast --locked -p umbel-store -p umbel-store-embedded',
				},
				local(backendsClippy, {
					gate: 'host',
					platform: ['linux', 'darwin'],
					tools: ['cargo'],
					cwd,
				}),
				local(backendsHostClippy, {
					gate: 'host',
					platform: ['linux', 'darwin'],
					tools: ['cargo'],
					cwd,
				}),
				local(backendsHostPgOnlyClippy, {
					gate: 'host',
					platform: ['linux', 'darwin'],
					tools: ['cargo'],
					cwd,
				}),
				local(backendsFirstPartyClippy, {
					gate: 'host',
					platform: ['linux', 'darwin'],
					tools: ['cargo'],
					cwd,
				}),
				local(backendsTest, {
					gate: 'host',
					platform: ['linux', 'darwin'],
					tools: ['cargo', 'initdb', 'postgres', 'psql', 'softhsm2-util'],
					cwd,
				}),
				local(backendsHostUnitTest, {
					gate: 'host',
					platform: ['linux', 'darwin'],
					tools: ['cargo'],
					cwd,
				}),
				local(backendsHostTest, {
					gate: 'host',
					platform: ['linux', 'darwin'],
					tools: ['cargo', 'initdb', 'postgres', 'psql', 'softhsm2-util'],
					cwd,
				}),
				local(backendsExitTest, {
					gate: 'host',
					platform: ['linux', 'darwin'],
					tools: ['cargo', 'initdb', 'postgres', 'psql', 'pg_dump', 'softhsm2-util'],
					cwd,
				}),
				local(backendsHostedExitTest, {
					gate: 'host',
					platform: ['linux', 'darwin'],
					tools: ['cargo'],
					cwd,
				}),
				...embedOnnxSteps,
				...guidesSteps,
				...loamOsSteps,
				...confSteps,
			];
		},
	},
	{
		workflow: 'cpp.yml',
		tools: ['cmake'],
		remote:
			'clang-format, the sanitizer and no-exceptions legs, and MSVC on the dev preset; daily: TSan, macOS, MSVC release, clang-cl, Emscripten, packaging, benchmarks and fuzz',
		extract(wf) {
			const buildStep = findStep(wf, 'build', (s) => s.run.includes('cmake --build --preset'));
			const testStep = findStep(wf, 'build', (s) => s.run.includes('ctest --preset'));
			const cwd = wf.jobs.build.defaultWorkingDirectory;
			const localPreset = (cmd) => cmd.replaceAll('${{ matrix.preset }}', 'dev').trim();
			return [
				// The configure step's script also sets the benchmarks option, so a check of its own
				{ cwd, run: 'cmake --preset dev' },
				local(buildStep, { cwd, run: localPreset(buildStep.run) }),
				local(testStep, { cwd, run: localPreset(testStep.run) }),
			];
		},
	},
	{
		workflow: 'conformance.yml',
		tools: ['uv', 'cargo', 'cmake'],
		remote:
			"every backend's MCP 2026-07-28 runs (--mode modern), the TypeScript and Python confirmation suites, the Rust backend's fmt and clippy, the C++ backend unit tests, and the C++ backend's MSVC build on Windows",
		extract(wf) {
			requireGate(wf, 'todo');
			requireGate(wf, 'rust');
			requireGate(wf, 'cpp');
			const steps = [];
			const todoJob = wf.jobs.todo;
			for (const s of todoJob.steps) {
				if (!s.run) continue;
				const step = stepOf(wf, 'todo', s);
				for (const line of splitCommands(s.run)) {
					if (line === 'pnpm build') {
						steps.push(local(step, { gate: 'todo', tools: [], run: line }));
					} else if (
						s.workingDirectory === 'packages/examples/todo/backends/python' &&
						/^uv (?:sync|run)\b/.test(line)
					) {
						steps.push(
							local(step, { gate: 'todo', tools: ['uv'], cwd: s.workingDirectory, run: line })
						);
					}
				}
			}
			const rustTest = findStep(wf, 'todo-rust', (s) => s.run.startsWith('cargo test'));
			steps.push(
				local(rustTest, {
					gate: 'rust',
					tools: ['cargo'],
					cwd: rustTest.workingDirectory,
					run: withNoFailFast(rustTest.run),
				})
			);
			for (const s of todoJob.steps) {
				if (!s.run) continue;
				const r = s.run.trim();
				if (r.includes('--suite confirmations')) continue;
				if (r.includes('--mode modern') && !r.includes('--suite tasks')) continue;
				if (
					r.startsWith('pnpm --dir packages/examples/todo test:') ||
					r.startsWith('node tests/consumers/afd/verify-artifacts.mjs') ||
					r.startsWith('pnpm -F @afd/example-todo-directclient-page test:browser')
				) {
					const needsUv = r.includes(':py') || r.includes('test:interop');
					steps.push(
						local(stepOf(wf, 'todo', s), { gate: 'todo', tools: needsUv ? ['uv'] : [], run: r })
					);
				}
			}
			for (const [jobId, gate, tool] of [
				['todo-rust', 'rust', 'cargo'],
				['todo-cpp', 'cpp', 'cmake'],
			]) {
				for (const s of wf.jobs[jobId].steps) {
					if (!s.run) continue;
					const r = s.run.trim();
					if (!r.startsWith('pnpm --dir packages/examples/todo test:conformance:')) continue;
					if (r.includes('--mode modern') && !r.includes('--suite tasks')) continue;
					steps.push(local(stepOf(wf, jobId, s), { gate, tools: [tool], run: r }));
				}
			}
			return steps;
		},
	},
];

function requireGate(wf, gateId) {
	if (!wf.gates.has(gateId)) {
		throw new Error(`Workflow "${wf.name}" is missing expected gate step "${gateId}"`);
	}
}

/**
 * A workflow step with the check it is, its `origin`:
 *
 * - `job`: the job as the workflow file names it, its `name` or its id where it has none, which is
 *   how Botcore's gate outcome commands key a job (`Job.template` in
 *   `botcore/commands/gate_outcome/checks.py`).
 * - `leg`: the job as GitHub names it for the run a local step stands in for, where there is one:
 *   the job's name when it has no matrix and its name carries no expression. A matrix job is
 *   null: a local run takes this machine's OS and Python, which is none of its legs, and the legs
 *   of a matrix an expression decides are known only from the runs a collection has seen.
 * - `step`: the step by its name, or by the first line of its command where it has none.
 *
 * With the workflow's file name, the leg (or a leg of the job) and the step make the check's id
 * (`ci.yml / <leg> / <step>`).
 */
export function stepOf(wf, jobId, step) {
	const job = wf.jobs[jobId];
	if (!job) throw new Error(`Workflow "${wf.name}" is missing job "${jobId}"`);
	// As Botcore's checks.py reads it: the first line that is not blank, a comment included
	const first = (step.run ?? '')
		.split('\n')
		.map((line) => line.trim())
		.find(Boolean);
	const name = step.name?.trim() || first;
	if (!name) throw new Error(`Workflow "${wf.name}" job "${jobId}" has a step with no name or run`);
	const template = job.name?.trim() || jobId;
	const leg = job.matrix || template.includes('${{') ? null : template;
	return { ...step, origin: { job: template, leg, step: name } };
}

/**
 * A local step that stands in for a workflow step, or for one of its lines: the step's command,
 * or `fields.run` when the generator adapts it (a flag added or dropped, a matrix value fixed),
 * with the step's origin. Where a workflow step's lines run as several local steps, each has its
 * origin, and together they are that check: it passed only where all of them passed. A local
 * step that runs more or other than workflow steps' lines (a root script running several steps,
 * one script of a step's loop, a build no step runs alone) is written without `local`, has no
 * origin and is a check of its own.
 */
function local(step, fields = {}) {
	return { ...fields, run: fields.run ?? step.run, origin: step.origin };
}

function findStep(wf, jobId, predicate) {
	const job = wf.jobs[jobId];
	if (!job) throw new Error(`Workflow "${wf.name}" is missing job "${jobId}"`);
	const step = job.steps.find((s) => s.run && predicate(s));
	if (!step) throw new Error(`Workflow "${wf.name}" job "${jobId}" is missing expected step`);
	return stepOf(wf, jobId, step);
}

function requireStepRun(wf, jobId, needle) {
	findStep(wf, jobId, (s) => s.run.includes(needle));
}

function splitCommands(runText) {
	return runText
		.split('\n')
		.map((l) => l.trim())
		.filter((l) => l && !l.startsWith('#'));
}

function stripCiReporter(cmd) {
	return cmd.replace(/\s+--reporter=github-actions\b/g, '');
}

function withNoFailFast(cmd) {
	if (!cmd.startsWith('cargo test') || cmd.includes('--no-fail-fast')) return cmd;
	return cmd.replace(/^cargo test\b/, 'cargo test --no-fail-fast');
}

function extractCargoSteps(wf, jobId, { gate, skip } = {}) {
	const job = wf.jobs[jobId];
	if (!job) throw new Error(`Workflow "${wf.name}" is missing job "${jobId}"`);
	const out = [];
	for (const step of job.steps) {
		if (!step.run) continue;
		const cwd = step.workingDirectory ?? job.defaultWorkingDirectory;
		for (const raw of splitCommands(step.run)) {
			if (!/^cargo (?:fmt|clippy|test|doc)\b/.test(raw)) continue;
			if (skip?.(raw)) continue;
			const cmd = withNoFailFast(raw);
			out.push(
				local(stepOf(wf, jobId, step), {
					...(gate ? { gate } : {}),
					...(cwd ? { cwd } : {}),
					run: cmd,
				})
			);
		}
	}
	return out;
}

function extractUvSteps(wf, jobId, { includeRuffFormat = false, rewrite = (c) => c } = {}) {
	const job = wf.jobs[jobId];
	if (!job) throw new Error(`Workflow "${wf.name}" is missing job "${jobId}"`);
	const out = [];
	for (const step of job.steps) {
		if (!step.run) continue;
		const cwd = step.workingDirectory ?? job.defaultWorkingDirectory;
		for (const raw of splitCommands(step.run)) {
			const isUv =
				/^uv lock --check\b/.test(raw) ||
				/^uv sync\b/.test(raw) ||
				/^uv run\b.*\bruff check\b/.test(raw) ||
				(includeRuffFormat && /^uv run\b.*\bruff format --check\b/.test(raw)) ||
				/^uv run\b.*\bmypy\b/.test(raw) ||
				/^uv run\b.*\bpytest\b/.test(raw);
			if (!isUv) continue;
			out.push(local(stepOf(wf, jobId, step), { ...(cwd ? { cwd } : {}), run: rewrite(raw) }));
		}
	}
	return out;
}

/**
 * Replace `paths:` lists under `on.push:` and `on.pull_request:` in workflow YAML text
 * with the canonical path list from `workflow-graph.mjs`, preserving the rest of the file.
 */
export function rewriteWorkflowPaths(text, paths) {
	const eol = text.includes('\r\n') ? '\r\n' : '\n';
	const lines = text.replaceAll('\r\n', '\n').split('\n');
	const out = [];
	let inOn = false;
	let trigger = null;

	const stripInlineComment = (raw) => {
		let quote = null;
		for (let j = 0; j < raw.length; j++) {
			const ch = raw[j];
			if (quote) {
				if (ch === quote) quote = null;
			} else if (ch === "'" || ch === '"') {
				quote = ch;
			} else if (ch === '#' && (j === 0 || /\s/.test(raw[j - 1]))) {
				return raw.slice(0, j).trim();
			}
		}
		return raw.trim();
	};

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		if (/^on:(?:\s+#.*)?\s*$/.test(line)) {
			inOn = true;
			trigger = null;
			out.push(line);
			continue;
		}
		if (inOn && /^[a-zA-Z_]/.test(line)) {
			inOn = false;
			trigger = null;
		}
		if (inOn) {
			const trigMatch =
				/^ {2}(push|pull_request|merge_group|schedule|workflow_dispatch|workflow_call):(?:\s+#.*)?\s*$/.exec(
					line
				);
			if (trigMatch) {
				trigger = trigMatch[1];
				out.push(line);
				continue;
			}
			if ((trigger === 'push' || trigger === 'pull_request') && /^ {4}paths:(.*)$/.test(line)) {
				const rest = stripInlineComment(/^ {4}paths:(.*)$/.exec(line)[1]);
				out.push('    paths:');
				for (const p of paths) out.push(`      - '${p}'`);
				if (!rest) {
					// Consume the existing block sequence (including comments/blank lines inside it).
					while (i + 1 < lines.length && /^( {6}(- |#)|\s*$)/.test(lines[i + 1])) {
						// Stop if the blank line precedes a sibling key or next trigger.
						if (
							lines[i + 1].trim() === '' &&
							i + 2 < lines.length &&
							!/^ {6}(- |#)/.test(lines[i + 2])
						) {
							break;
						}
						i++;
					}
				}
				continue;
			}
		}
		out.push(line);
	}
	return out.join(eol);
}

/**
 * The step of `ci.yml` that runs `pnpm check`, which `pnpm verify` runs first as
 * `check (ci.yml)`: the TypeScript job's quality gate.
 */
export function checkStep(wf) {
	const found = Object.keys(wf.jobs).flatMap((jobId) =>
		wf.jobs[jobId].steps
			.filter((step) => step.run?.trim() === 'pnpm check')
			.map((step) => stepOf(wf, jobId, step))
	);
	if (found.length !== 1)
		throw new Error(`ci.yml has ${found.length} steps that run \`pnpm check\`; expected one`);
	return { workflow: 'ci.yml', run: 'pnpm check', origin: found[0].origin };
}

export function renderSuitesModule(suites, check) {
	const header = [
		'// Auto-generated from .github/workflows/*.yml by scripts/sync-ci.mjs (#1800).',
		'// Do not edit by hand; run `pnpm ci:sync` after changing workflow steps or gates.',
		'',
		'/**',
		' * A local step with an `origin` stands in for that workflow step: the job as the workflow file',
		' * names it, the job as GitHub names it where it has one leg (null for a matrix), and the step',
		' * by its name, or the first line of its command. One without an origin is a check of its own',
		' * (scripts/sync-ci.mjs, `stepOf` and `local`).',
		' * @typedef {{ job: string, leg: string | null, step: string }} Origin',
		' */',
		'',
		'/** @type {{ workflow: string, run: string, origin: Origin }} */',
		`export const CHECK = ${JSON.stringify(check, null, '\t')};`,
		'',
		'/** @type {{ workflow: string, tools: string[], steps: { run: string, cwd?: string, gate?: string, platform?: string | string[], tools?: string[], origin?: Origin }[], remote?: string }[]} */',
		`export const SUITES = ${JSON.stringify(suites, null, '\t')};`,
		'',
	].join('\n');
	return header;
}

// A local action isn't available until checkout, and a reusable workflow can't supply
// steps inside the job that runs the gates. Generate those steps from queue.yml (#5398).
function scopeCheckout(queue) {
	const lines = queue.split(/\r?\n/);
	const first = lines.indexOf('      - id: first');
	const confirm = lines.indexOf('      - name: Confirm the commit under test');
	const next = lines.findIndex((line, i) => i > confirm && line.startsWith('      - '));
	if (first < 0 || confirm <= first || next < 0)
		throw new Error('queue.yml: cannot find the checkout steps');
	// Scope always needs the checkout. Only queue has a different path on other events.
	return lines
		.slice(first, next)
		.filter(
			(line) =>
				line !== "        if: github.event_name == 'merge_group'" && !line.startsWith('      #')
		);
}

function rewriteScopeCheckout(file, text, steps) {
	const eol = text.includes('\r\n') ? '\r\n' : '\n';
	const lines = text.split(eol);
	const start = lines.indexOf('      # Generated from queue.yml by pnpm ci:sync (#5398).');
	const end = lines.indexOf('      # End of generated checkout.');
	if (start < 0 || end <= start) throw new Error(`${file}: missing scope checkout markers`);
	lines.splice(start + 1, end - start - 1, ...steps);
	return lines.join(eol);
}

export function syncCi(root, { write = false } = {}) {
	const yamlProblems = workflowYamlProblems(root);
	if (yamlProblems.length > 0) {
		throw new Error(`invalid workflow YAML:\n${yamlProblems.join('\n')}`);
	}

	const wfDir = join(root, '.github/workflows');
	const allWorkflows = readdirSync(wfDir)
		.filter((f) => /\.ya?ml$/.test(f))
		.sort();

	const parsed = new Map();
	const filteredWorkflows = [];
	for (const file of allWorkflows) {
		const text = readFileSync(join(wfDir, file), 'utf8');
		const wf = parseWorkflow(text);
		parsed.set(file, { text, wf });
		if (wf.triggers.pull_request && !UNFILTERED.has(file)) {
			filteredWorkflows.push(file);
		}
	}

	const drifted = [];

	// 1. Check graph coverage in both directions.
	const graphKeys = Object.keys(WORKFLOW_GRAPH).sort();
	for (const file of filteredWorkflows) {
		if (!Object.hasOwn(WORKFLOW_GRAPH, file)) {
			throw new Error(
				`Path-filtered workflow "${file}" is missing from scripts/ci/workflow-graph.mjs`
			);
		}
	}
	for (const file of graphKeys) {
		if (!filteredWorkflows.includes(file)) {
			throw new Error(
				`WORKFLOW_GRAPH lists "${file}", which is not a path-filtered pull_request workflow`
			);
		}
	}

	// 2. Sync workflow paths and the checkout before affected.mjs gate.
	const checkout = scopeCheckout(parsed.get('queue.yml').text);
	for (const file of graphKeys) {
		const { text, wf } = parsed.get(file);
		const expectedPaths = resolveWorkflowPaths(file);
		const paths = rewriteWorkflowPaths(text, expectedPaths);
		const updated = wf.gates.size ? rewriteScopeCheckout(file, paths, checkout) : paths;
		if (updated !== text) {
			const rewrittenYaml = validateWorkflowYaml(updated);
			if (!rewrittenYaml.valid) {
				throw new Error(
					`${file}: rewritten workflow is invalid YAML (${rewrittenYaml.errors.join('; ')})`
				);
			}
		}
		const updatedWf = updated === text ? wf : parseWorkflow(updated);
		const prMatches =
			JSON.stringify(updatedWf.triggers.pull_request?.paths ?? null) ===
			JSON.stringify(expectedPaths);
		const pushMatches =
			!updatedWf.triggers.push ||
			JSON.stringify(updatedWf.triggers.push.paths ?? null) === JSON.stringify(expectedPaths);
		if (!prMatches || !pushMatches) {
			throw new Error(
				`${file}: missing or unreadable push/pull_request paths block (expected ${expectedPaths.length} path(s))`
			);
		}
		if (updated !== text) {
			drifted.push(`.github/workflows/${file}`);
			if (write) {
				writeFileSync(join(wfDir, file), updated, 'utf8');
				parsed.set(file, { text: updated, wf: updatedWf });
			}
		}
	}

	// 3. Generate scripts/affected/suites.generated.mjs from the parsed workflows.
	const suiteNames = SUITE_CONFIG.map((s) => s.workflow).sort();
	if (JSON.stringify(suiteNames) !== JSON.stringify(filteredWorkflows)) {
		throw new Error(
			`SUITE_CONFIG workflows (${suiteNames.join(', ')}) differ from path-filtered workflows (${filteredWorkflows.join(', ')})`
		);
	}
	const generatedSuites = SUITE_CONFIG.map((spec) => {
		const { wf } = parsed.get(spec.workflow);
		const steps = spec.extract(wf);
		const entry = { workflow: spec.workflow, tools: spec.tools };
		if (spec.remote) entry.remote = spec.remote;
		entry.steps = steps;
		return entry;
	});

	const suitesPath = join(root, 'scripts/affected/suites.generated.mjs');
	const check = checkStep(parsed.get('ci.yml').wf);
	const expectedSuitesText = renderSuitesModule(generatedSuites, check);
	let currentSuitesText = null;
	try {
		currentSuitesText = readFileSync(suitesPath, 'utf8').replaceAll('\r\n', '\n');
	} catch {}
	if (currentSuitesText !== expectedSuitesText) {
		drifted.push('scripts/affected/suites.generated.mjs');
		if (write) writeFileSync(suitesPath, expectedSuitesText, 'utf8');
	}

	return { drifted, workflows: graphKeys.length, suites: generatedSuites.length };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const args = process.argv.slice(2);
	const write = args.includes('--write');
	const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
	try {
		const result = syncCi(root, { write });
		if (result.drifted.length === 0) {
			console.log(
				`sync-ci: ${result.workflows} workflow path filters and ${result.suites} generated local suites are in sync.`
			);
		} else if (write) {
			console.log(
				`sync-ci: updated ${result.drifted.length} file(s):\n${result.drifted.join('\n')}`
			);
		} else {
			console.error(
				`sync-ci: ${result.drifted.length} file(s) out of sync (run \`pnpm ci:sync\`):\n${result.drifted.join('\n')}`
			);
			process.exitCode = 1;
		}
	} catch (error) {
		console.error(`sync-ci: ${error.message}`);
		process.exitCode = 1;
	}
}
