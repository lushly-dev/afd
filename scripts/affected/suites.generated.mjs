// Auto-generated from .github/workflows/*.yml by scripts/sync-ci.mjs (#1800).
// Do not edit by hand; run `pnpm ci:sync` after changing workflow steps or gates.

/**
 * A local step with an `origin` stands in for that workflow step: the job as the workflow file
 * names it, the job as GitHub names it where it has one leg (null for a matrix), and the step
 * by its name, or the first line of its command. One without an origin is a check of its own
 * (scripts/sync-ci.mjs, `stepOf` and `local`).
 * @typedef {{ job: string, leg: string | null, step: string }} Origin
 */

/** @type {{ workflow: string, run: string, origin: Origin }} */
export const CHECK = {
	"workflow": "ci.yml",
	"run": "pnpm check",
	"origin": {
		"job": "TypeScript (Node ${{ matrix.node-version }})",
		"leg": null,
		"step": "Quality gate"
	}
};

/** @type {{ workflow: string, tools: string[], steps: { run: string, cwd?: string, gate?: string, platform?: string | string[], tools?: string[], origin?: Origin }[], remote?: string }[]} */
export const SUITES = [
	{
		"workflow": "violet.yml",
		"tools": [
			"chromium"
		],
		"steps": [
			{
				"gate": "run",
				"run": "pnpm test:violet"
			},
			{
				"gate": "run",
				"run": "pnpm -F @lushly-dev/violet-core -F @lushly-dev/violet-runtime -F @lushly-dev/violet-afd -F @lushly-dev/violet-cli -F @lushly-dev/violet-server -F @lushly-dev/violet-api lint",
				"origin": {
					"job": "Violet full suites, upstream lint and packed consumers",
					"leg": "Violet full suites, upstream lint and packed consumers",
					"step": "Violet Biome 2 lint (own configuration)"
				}
			},
			{
				"gate": "run",
				"run": "pnpm --no-bail -F @lushly-dev/violet-runtime -F @lushly-dev/violet-cli -F @lushly-dev/violet-server -F @lushly-dev/violet-api test",
				"origin": {
					"job": "Violet full suites, upstream lint and packed consumers",
					"leg": "Violet full suites, upstream lint and packed consumers",
					"step": "Runtime, CLI, server and service suites"
				}
			}
		]
	},
	{
		"workflow": "fast-af.yml",
		"tools": [
			"chromium"
		],
		"remote": "fast-element on Firefox and WebKit (daily) and its upstream test:ci documentation checks, and violet-elements on Firefox and WebKit (run locally with pnpm -F @lushly-dev/violet-elements test:browser:all)",
		"steps": [
			{
				"gate": "runtime",
				"run": "pnpm -F @lushly-dev/fast-element build",
				"origin": {
					"job": "fast-element build, migration rules and browser suites",
					"leg": "fast-element build, migration rules and browser suites",
					"step": "Build (exports, types, bundles, API reports)"
				}
			},
			{
				"gate": "runtime",
				"run": "pnpm -F @lushly-dev/fast-element test:chromium"
			},
			{
				"gate": "components",
				"run": "pnpm -F \"@lushly-dev/violet-elements...\" build",
				"origin": {
					"job": "violet-elements browser suites, generated artifacts and packed consumers",
					"leg": "violet-elements browser suites, generated artifacts and packed consumers",
					"step": "pnpm -F \"@lushly-dev/violet-elements...\" build"
				}
			},
			{
				"gate": "components",
				"run": "pnpm -F @lushly-dev/violet-elements typecheck",
				"origin": {
					"job": "violet-elements browser suites, generated artifacts and packed consumers",
					"leg": "violet-elements browser suites, generated artifacts and packed consumers",
					"step": "Type-check component specs (stories are checked by Specimen)"
				}
			},
			{
				"gate": "components",
				"run": "pnpm -F @lushly-dev/violet-elements verify:exports",
				"origin": {
					"job": "violet-elements browser suites, generated artifacts and packed consumers",
					"leg": "violet-elements browser suites, generated artifacts and packed consumers",
					"step": "Packed package exports, contents and source maps (upstream check:v3 violet scope)"
				}
			},
			{
				"gate": "components",
				"run": "node scripts/fast-af-generated.mjs"
			},
			{
				"gate": "components",
				"run": "pnpm -F @lushly-dev/violet-elements taxonomy:check",
				"origin": {
					"job": "violet-elements browser suites, generated artifacts and packed consumers",
					"leg": "violet-elements browser suites, generated artifacts and packed consumers",
					"step": "The attribute taxonomy agrees with the custom-elements manifest"
				}
			},
			{
				"gate": "components",
				"run": "pnpm -F @lushly-dev/violet-elements lint",
				"origin": {
					"job": "violet-elements browser suites, generated artifacts and packed consumers",
					"leg": "violet-elements browser suites, generated artifacts and packed consumers",
					"step": "pnpm -F @lushly-dev/violet-elements lint"
				}
			},
			{
				"gate": "components",
				"run": "pnpm -F @lushly-dev/violet-elements test:browser",
				"origin": {
					"job": "violet-elements browser suites, generated artifacts and packed consumers",
					"leg": "violet-elements browser suites, generated artifacts and packed consumers",
					"step": "Component browser suite with coverage thresholds (Chromium)"
				}
			},
			{
				"gate": "components",
				"run": "node tests/consumers/fast-af/verify-artifacts.mjs --browser chromium",
				"origin": {
					"job": "violet-elements browser suites, generated artifacts and packed consumers",
					"leg": "violet-elements browser suites, generated artifacts and packed consumers",
					"step": "Packed-artifact consumers outside the workspace"
				}
			}
		]
	},
	{
		"workflow": "specimen.yml",
		"tools": [
			"chromium",
			"cargo"
		],
		"remote": "the prebuilt hosts of the other platforms (host-packages); pnpm test:specimen packs this one's",
		"steps": [
			{
				"gate": "run",
				"run": "pnpm test:specimen"
			},
			{
				"gate": "stories",
				"run": "pnpm test:stories"
			},
			{
				"gate": "host",
				"cwd": "foundations/specimen/host",
				"run": "cargo fmt --check",
				"origin": {
					"job": "Specimen native host (format, clippy, tests)",
					"leg": "Specimen native host (format, clippy, tests)",
					"step": "Format"
				}
			},
			{
				"gate": "host",
				"cwd": "foundations/specimen/host",
				"run": "cargo clippy --locked --all-targets -- -D warnings",
				"origin": {
					"job": "Specimen native host (format, clippy, tests)",
					"leg": "Specimen native host (format, clippy, tests)",
					"step": "Clippy"
				}
			},
			{
				"gate": "host",
				"cwd": "foundations/specimen/host",
				"run": "cargo test --no-fail-fast --locked",
				"origin": {
					"job": "Specimen native host (format, clippy, tests)",
					"leg": "Specimen native host (format, clippy, tests)",
					"step": "Test"
				}
			},
			{
				"gate": "hosts",
				"run": "pnpm -F @lushly-dev/specimen build:host && pnpm -F @lushly-dev/specimen stage:host"
			},
			{
				"gate": "patterns",
				"run": "pnpm -F \"@lushly-dev/specimen-server...\" build",
				"origin": {
					"job": "Patterns scenarios (Specimen and Umbel)",
					"leg": "Patterns scenarios (Specimen and Umbel)",
					"step": "pnpm -F \"@lushly-dev/specimen-server...\" build"
				}
			},
			{
				"gate": "patterns",
				"cwd": "foundations/specimen/host",
				"run": "cargo build --release --locked --target-dir target",
				"origin": {
					"job": "Linux x64 release host",
					"leg": "Linux x64 release host",
					"step": "Native host release build"
				}
			},
			{
				"gate": "patterns",
				"cwd": "endpoints/umbel",
				"run": "cargo build --locked -p umbel-first-party --bin umbel-first-party",
				"origin": {
					"job": "Patterns scenarios (Specimen and Umbel)",
					"leg": "Patterns scenarios (Specimen and Umbel)",
					"step": "Build umbel-first-party"
				}
			},
			{
				"gate": "patterns",
				"run": "pnpm -F @lushly-dev/specimen-server test:scenarios",
				"origin": {
					"job": "Patterns scenarios (Specimen and Umbel)",
					"leg": "Patterns scenarios (Specimen and Umbel)",
					"step": "The ten Patterns scenarios"
				}
			}
		]
	},
	{
		"workflow": "health-dashboard.yml",
		"tools": [
			"chromium",
			"uv"
		],
		"steps": [
			{
				"gate": "run",
				"run": "pnpm -F \"@lushly-dev/health-dashboard...\" build",
				"origin": {
					"job": "Build, unit, fixtures, Chromium and axe",
					"leg": "Build, unit, fixtures, Chromium and axe",
					"step": "Build the dashboard and its FAST-AF dependencies"
				}
			},
			{
				"gate": "run",
				"run": "pnpm -F @lushly-dev/health-dashboard fixtures:check",
				"origin": {
					"job": "Build, unit, fixtures, Chromium and axe",
					"leg": "Build, unit, fixtures, Chromium and axe",
					"step": "Committed fixtures match the Health CLI's output"
				}
			},
			{
				"gate": "run",
				"run": "node endpoints/health-dashboard/scripts/verify-health-isolation.mjs",
				"origin": {
					"job": "Build, unit, fixtures, Chromium and axe",
					"leg": "Build, unit, fixtures, Chromium and axe",
					"step": "Headless Health wheel has no unconditional or frontend dependency"
				}
			},
			{
				"gate": "run",
				"run": "pnpm -F @lushly-dev/health-dashboard test:browser",
				"origin": {
					"job": "Build, unit, fixtures, Chromium and axe",
					"leg": "Build, unit, fixtures, Chromium and axe",
					"step": "Chromium suite (every status, invalid files, keyboard, CSP, axe WCAG 2.2 AA)"
				}
			}
		]
	},
	{
		"workflow": "loam.yml",
		"tools": [
			"chromium",
			"cargo",
			"openssl"
		],
		"remote": "the daily/manual long editor walk (run locally with pnpm -F @lushly-dev/loam-web test:walk:long)",
		"steps": [
			{
				"gate": "run",
				"run": "pnpm -F \"@lushly-dev/loam-web...\" -F \"@lushly-dev/violet-server...\" -F \"!@lushly-dev/loam-host\" build",
				"origin": {
					"job": "Build, unit and Chromium",
					"leg": "Build, unit and Chromium",
					"step": "Build the web host and its dependencies"
				}
			},
			{
				"gate": "run",
				"run": "pnpm -F \"./endpoints/loam/packages/*\" -F \"./endpoints/loam/apps/*\" -F \"!@lushly-dev/loam-host\" typecheck",
				"origin": {
					"job": "Build, unit and Chromium",
					"leg": "Build, unit and Chromium",
					"step": "Typecheck the packages and apps"
				}
			},
			{
				"gate": "run",
				"run": "pnpm --no-bail -F \"./endpoints/loam/packages/*\" -F \"./endpoints/loam/apps/*\" -F \"!@lushly-dev/loam-host\" test --coverage --reporter=verbose",
				"origin": {
					"job": "Build, unit and Chromium",
					"leg": "Build, unit and Chromium",
					"step": "Unit suites with coverage"
				}
			},
			{
				"gate": "run",
				"run": "pnpm -F @lushly-dev/loam-kernel test:p7-a5-timing",
				"origin": {
					"job": "Build, unit and Chromium",
					"leg": "Build, unit and Chromium",
					"step": "P7-A5's timing, uninstrumented"
				}
			},
			{
				"gate": "run",
				"run": "pnpm -F @lushly-dev/afd-server exec vitest run src/entry-points.test.ts --reporter=verbose",
				"origin": {
					"job": "Build, unit and Chromium",
					"leg": "Build, unit and Chromium",
					"step": "AFD's lean path"
				}
			},
			{
				"gate": "run",
				"run": "node --test --test-reporter=spec scripts/plugin-manifest.test.mjs",
				"origin": {
					"job": "Build, unit and Chromium",
					"leg": "Build, unit and Chromium",
					"step": "AFD's lean path"
				}
			},
			{
				"gate": "run",
				"run": "pnpm -F @lushly-dev/afd-server exec vitest run src/authorization-cases.test.ts src/mcp-auth.test.ts src/mcp-auth-verifier.test.ts src/mcp-auth-scopes.test.ts src/mcp-auth-host.test.ts src/verified-credentials.test.ts --reporter=verbose",
				"origin": {
					"job": "Build, unit and Chromium",
					"leg": "Build, unit and Chromium",
					"step": "AFD's identity path"
				}
			},
			{
				"gate": "run",
				"run": "pnpm -F @lushly-dev/afd-auth exec vitest run --reporter=verbose",
				"origin": {
					"job": "Build, unit and Chromium",
					"leg": "Build, unit and Chromium",
					"step": "AFD's identity path"
				}
			},
			{
				"gate": "run",
				"run": "pnpm -F @lushly-dev/loam-theme theme:check",
				"origin": {
					"job": "Build, unit and Chromium",
					"leg": "Build, unit and Chromium",
					"step": "Theme contract against the tree"
				}
			},
			{
				"gate": "run",
				"run": "pnpm -F @lushly-dev/loam-theme -F @lushly-dev/loam-chrome -F @lushly-dev/loam-console -F @lushly-dev/loam-app-hello -F @lushly-dev/loam-app-tally -F @lushly-dev/loam-app-tasks -F @lushly-dev/loam-app-notes -F @lushly-dev/loam-app-checklist lint:tokens",
				"origin": {
					"job": "Build, unit and Chromium",
					"leg": "Build, unit and Chromium",
					"step": "Token-only lint"
				}
			},
			{
				"gate": "run",
				"run": "pnpm -F @lushly-dev/loam-web test:browser"
			},
			{
				"gate": "run",
				"run": "pnpm -F @lushly-dev/loam-renderer test:browser --project chromium"
			},
			{
				"gate": "run",
				"run": "pnpm -F @lushly-dev/loam-web test:walk"
			},
			{
				"gate": "run",
				"run": "pnpm -F @lushly-dev/loam-web test:firefox",
				"origin": {
					"job": "Firefox suites",
					"leg": "Firefox suites",
					"step": "The mount, the view and the chord in Firefox"
				}
			},
			{
				"gate": "run",
				"run": "pnpm -F @lushly-dev/loam-renderer test:browser --project firefox",
				"origin": {
					"job": "Firefox suites",
					"leg": "Firefox suites",
					"step": "The mount, the view and the chord in Firefox"
				}
			},
			{
				"gate": "run",
				"platform": "darwin",
				"run": "pnpm -F @lushly-dev/loam-web test:webkit",
				"origin": {
					"job": "WebKit suites",
					"leg": "WebKit suites",
					"step": "The mount, the view and the chord in WebKit"
				}
			},
			{
				"gate": "run",
				"platform": "darwin",
				"run": "pnpm -F @lushly-dev/loam-renderer test:browser --project webkit",
				"origin": {
					"job": "WebKit suites",
					"leg": "WebKit suites",
					"step": "The mount, the view and the chord in WebKit"
				}
			},
			{
				"gate": "run",
				"run": "pnpm -F @lushly-dev/loam-web budget",
				"origin": {
					"job": "Build, unit and Chromium",
					"leg": "Build, unit and Chromium",
					"step": "Bundle budget"
				}
			},
			{
				"gate": "mounted",
				"run": "pnpm -F \"@lushly-dev/loam-web...\" -F \"!@lushly-dev/loam-host\" build",
				"origin": {
					"job": "Mounted against Umbel",
					"leg": "Mounted against Umbel",
					"step": "Build the web host and its dependencies"
				}
			},
			{
				"gate": "mounted",
				"run": "pnpm -F @lushly-dev/loam-web test:mounted",
				"origin": {
					"job": "Mounted against Umbel",
					"leg": "Mounted against Umbel",
					"step": "E3, E4 and E9's mounted part, through a test-only relay"
				}
			},
			{
				"gate": "hosted",
				"run": "pnpm -F \"@lushly-dev/loam-web...\" -F \"@lushly-dev/loam-host...\" build",
				"origin": {
					"job": "Hosted development profile",
					"leg": "Hosted development profile",
					"step": "Build the web host, the hosted server and their dependencies"
				}
			},
			{
				"gate": "hosted",
				"run": "pnpm -F @lushly-dev/loam-host typecheck",
				"origin": {
					"job": "Hosted development profile",
					"leg": "Hosted development profile",
					"step": "Typecheck the hosted server and the hosted criterion"
				}
			},
			{
				"gate": "hosted",
				"run": "pnpm -F @lushly-dev/loam-web typecheck:hosted",
				"origin": {
					"job": "Hosted development profile",
					"leg": "Hosted development profile",
					"step": "Typecheck the hosted server and the hosted criterion"
				}
			},
			{
				"gate": "hosted",
				"run": "pnpm -F @lushly-dev/loam-host test --coverage --reporter=verbose",
				"origin": {
					"job": "Hosted development profile",
					"leg": "Hosted development profile",
					"step": "The hosted server's unit suites with coverage"
				}
			},
			{
				"gate": "hosted",
				"run": "pnpm -F @lushly-dev/local-db exec vitest run src/sqlite-adapter.test.ts src/entry.test.ts --reporter=verbose",
				"origin": {
					"job": "Hosted development profile",
					"leg": "Hosted development profile",
					"step": "AFD's host path"
				}
			},
			{
				"gate": "hosted",
				"run": "pnpm -F @lushly-dev/loam-web test:hosted",
				"origin": {
					"job": "Hosted development profile",
					"leg": "Hosted development profile",
					"step": "Hosted criterion against the development profile"
				}
			},
			{
				"gate": "hosted",
				"run": "pnpm -F @lushly-dev/loam-web test:production",
				"origin": {
					"job": "Hosted development profile",
					"leg": "Hosted development profile",
					"step": "Production profile on TLS files and behind a proxy"
				}
			},
			{
				"gate": "hosted",
				"run": "pnpm -F @lushly-dev/loam-web test:mounted:hosted",
				"origin": {
					"job": "Hosted development profile",
					"leg": "Hosted development profile",
					"step": "Mounted suite through the hosted relay"
				}
			},
			{
				"gate": "hosted",
				"optionalTools": [
					"docker",
					"openssl"
				],
				"run": "pnpm -F @lushly-dev/loam-web test:image",
				"origin": {
					"job": "OCI image",
					"leg": "OCI image",
					"step": "Build and run the image"
				}
			}
		]
	},
	{
		"workflow": "auth-browser.yml",
		"tools": [
			"chromium"
		],
		"steps": [
			{
				"run": "pnpm -F \"@lushly-dev/afd-auth...\" build",
				"origin": {
					"job": "Better Auth browser lifecycle (Chromium)",
					"leg": "Better Auth browser lifecycle (Chromium)",
					"step": "pnpm -F @lushly-dev/afd-auth... build"
				}
			},
			{
				"run": "pnpm -F @lushly-dev/afd-auth test:browser",
				"origin": {
					"job": "Better Auth browser lifecycle (Chromium)",
					"leg": "Better Auth browser lifecycle (Chromium)",
					"step": "pnpm -F @lushly-dev/afd-auth test:browser"
				}
			}
		]
	},
	{
		"workflow": "site.yml",
		"tools": [
			"chromium"
		],
		"steps": [
			{
				"run": "node --test scripts/check-site-width.browser.test.mjs",
				"origin": {
					"job": "Page width at phone sizes (Chromium)",
					"leg": "Page width at phone sizes (Chromium)",
					"step": "The width check on fixture sites (overflowing, fitting and clipped pages)"
				}
			},
			{
				"run": "node scripts/check-site-width.mjs",
				"origin": {
					"job": "Page width at phone sizes (Chromium)",
					"leg": "Page width at phone sizes (Chromium)",
					"step": "No public page scrolls sideways at 320 or 375px, light or dark"
				}
			}
		]
	},
	{
		"workflow": "hosted-fixtures.yml",
		"tools": [
			"chromium",
			"openssl"
		],
		"steps": [
			{
				"run": "pnpm test:hosted:local",
				"origin": {
					"job": "HTTPS/OAuth, durable REST and Convex fixture checks",
					"leg": "HTTPS/OAuth, durable REST and Convex fixture checks",
					"step": "pnpm test:hosted:local"
				}
			}
		]
	},
	{
		"workflow": "python.yml",
		"tools": [
			"uv"
		],
		"remote": "Python 3.11 to 3.14, the wheel install smoke test per extra, the Windows test job, and the API break check against the last python-v* tag",
		"steps": [
			{
				"cwd": "python",
				"run": "uv lock --check",
				"origin": {
					"job": "Python ${{ matrix.python-version }}",
					"leg": null,
					"step": "Check lockfile is up to date"
				}
			},
			{
				"cwd": "python",
				"run": "uv sync --frozen --all-extras",
				"origin": {
					"job": "Python ${{ matrix.python-version }}",
					"leg": null,
					"step": "Install dependencies"
				}
			},
			{
				"cwd": "python",
				"run": "uv run ruff check src tests",
				"origin": {
					"job": "Python ${{ matrix.python-version }}",
					"leg": null,
					"step": "Lint"
				}
			},
			{
				"cwd": "python",
				"run": "uv run ruff format --check src tests",
				"origin": {
					"job": "Python ${{ matrix.python-version }}",
					"leg": null,
					"step": "Format check"
				}
			},
			{
				"cwd": "python",
				"run": "uv run mypy src",
				"origin": {
					"job": "Python ${{ matrix.python-version }}",
					"leg": null,
					"step": "Type check"
				}
			},
			{
				"cwd": "python",
				"run": "uv run pytest -q",
				"origin": {
					"job": "Python ${{ matrix.python-version }}",
					"leg": null,
					"step": "Test"
				}
			}
		]
	},
	{
		"workflow": "alfred.yml",
		"tools": [
			"uv"
		],
		"remote": "Python 3.11 and the isolated wheel smoke test",
		"steps": [
			{
				"cwd": "alfred",
				"run": "uv lock --check",
				"origin": {
					"job": "test-and-package",
					"leg": null,
					"step": "Check lock"
				}
			},
			{
				"cwd": "alfred",
				"run": "uv sync --all-extras --dev --frozen",
				"origin": {
					"job": "test-and-package",
					"leg": null,
					"step": "Install development environment"
				}
			},
			{
				"cwd": "alfred",
				"run": "uv run --locked ruff check .",
				"origin": {
					"job": "test-and-package",
					"leg": null,
					"step": "Lint"
				}
			},
			{
				"cwd": "alfred",
				"run": "uv run --locked ruff format --check .",
				"origin": {
					"job": "test-and-package",
					"leg": null,
					"step": "Format check"
				}
			},
			{
				"cwd": "alfred",
				"run": "uv run --locked mypy src",
				"origin": {
					"job": "test-and-package",
					"leg": null,
					"step": "Type check"
				}
			},
			{
				"cwd": "alfred",
				"run": "uv run --locked pytest tests/ -q",
				"origin": {
					"job": "test-and-package",
					"leg": null,
					"step": "Test"
				}
			}
		]
	},
	{
		"workflow": "botcore.yml",
		"tools": [
			"uv"
		],
		"remote": "Python 3.11",
		"steps": [
			{
				"run": "node scripts/check-skill-versions.mjs",
				"origin": {
					"job": "core-and-package",
					"leg": null,
					"step": "Skill versions"
				}
			},
			{
				"run": "pnpm -F \"@lushly-dev/afd-testing...\" build",
				"origin": {
					"job": "core-and-package",
					"leg": null,
					"step": "Build AFD's scenario runner"
				}
			},
			{
				"cwd": "endpoints/botcore",
				"run": "uv lock --check",
				"origin": {
					"job": "core-and-package",
					"leg": null,
					"step": "Verify lock and install core development environment"
				}
			},
			{
				"cwd": "endpoints/botcore",
				"run": "uv sync --frozen --extra dev --extra mcp --extra cdp --group packages",
				"origin": {
					"job": "core-and-package",
					"leg": null,
					"step": "Verify lock and install core development environment"
				}
			},
			{
				"cwd": "endpoints/botcore",
				"run": "uv run --frozen ruff check src/ tests/ scripts/ packages/ botcore-connectors/src/ botcore-connectors/tests/ plugins/botcore-teams/",
				"origin": {
					"job": "core-and-package",
					"leg": null,
					"step": "Lint"
				}
			},
			{
				"cwd": "endpoints/botcore",
				"run": "uv run --frozen ruff format --check src/ tests/ scripts/ packages/ botcore-connectors/src/ botcore-connectors/tests/ plugins/botcore-teams/",
				"origin": {
					"job": "core-and-package",
					"leg": null,
					"step": "Format check"
				}
			},
			{
				"cwd": "endpoints/botcore",
				"run": "uv run --frozen mypy src botcore-connectors/src packages/botcore-agents/src packages/botcore-llm/src packages/botcore-memory/src plugins/botcore-teams/src",
				"origin": {
					"job": "core-and-package",
					"leg": null,
					"step": "Type check"
				}
			},
			{
				"cwd": "endpoints/botcore",
				"run": "uv run --frozen pytest tests/ --ignore=tests/integration -q",
				"origin": {
					"job": "core-and-package",
					"leg": null,
					"step": "Core tests"
				}
			},
			{
				"cwd": "endpoints/botcore",
				"run": "uv run --frozen python scripts/package_tests.py",
				"origin": {
					"job": "core-and-package",
					"leg": null,
					"step": "Sibling packages, plugins and integration scenarios"
				}
			},
			{
				"cwd": "endpoints/botcore",
				"run": "uv run --frozen python scripts/package_smoke.py",
				"origin": {
					"job": "core-and-package",
					"leg": null,
					"step": "Build all distributions and smoke-test isolated wheel assets"
				}
			}
		]
	},
	{
		"workflow": "botcore-factory.yml",
		"tools": [
			"uv"
		],
		"remote": "Python 3.11, and the suite on Linux, macOS and Windows",
		"steps": [
			{
				"run": "pnpm -F \"@lushly-dev/afd-testing...\" build",
				"origin": {
					"job": "Plugin on ${{ matrix.os }}, Python ${{ matrix.python }} (lint, unit tests, jobs through the scenario runner)",
					"leg": null,
					"step": "Build AFD's scenario runner"
				}
			},
			{
				"cwd": "endpoints/botcore/plugins/botcore-factory",
				"run": "uv lock --check",
				"origin": {
					"job": "Plugin on ${{ matrix.os }}, Python ${{ matrix.python }} (lint, unit tests, jobs through the scenario runner)",
					"leg": null,
					"step": "Verify lock and install the plugin's development environment"
				}
			},
			{
				"cwd": "endpoints/botcore/plugins/botcore-factory",
				"run": "uv sync --frozen --extra dev",
				"origin": {
					"job": "Plugin on ${{ matrix.os }}, Python ${{ matrix.python }} (lint, unit tests, jobs through the scenario runner)",
					"leg": null,
					"step": "Verify lock and install the plugin's development environment"
				}
			},
			{
				"cwd": "endpoints/botcore/plugins/botcore-factory",
				"run": "uv run --frozen ruff check src tests",
				"origin": {
					"job": "Plugin on ${{ matrix.os }}, Python ${{ matrix.python }} (lint, unit tests, jobs through the scenario runner)",
					"leg": null,
					"step": "Lint"
				}
			},
			{
				"cwd": "endpoints/botcore/plugins/botcore-factory",
				"run": "uv run --frozen ruff format --check src tests",
				"origin": {
					"job": "Plugin on ${{ matrix.os }}, Python ${{ matrix.python }} (lint, unit tests, jobs through the scenario runner)",
					"leg": null,
					"step": "Lint"
				}
			},
			{
				"cwd": "endpoints/botcore/plugins/botcore-factory",
				"run": "uv run --frozen mypy src",
				"origin": {
					"job": "Plugin on ${{ matrix.os }}, Python ${{ matrix.python }} (lint, unit tests, jobs through the scenario runner)",
					"leg": null,
					"step": "Type check"
				}
			},
			{
				"cwd": "endpoints/botcore/plugins/botcore-factory",
				"run": "uv run --frozen mypy --platform win32 src",
				"origin": {
					"job": "Plugin on ${{ matrix.os }}, Python ${{ matrix.python }} (lint, unit tests, jobs through the scenario runner)",
					"leg": null,
					"step": "Type check"
				}
			},
			{
				"cwd": "endpoints/botcore/plugins/botcore-factory",
				"run": "uv run --frozen pytest -q",
				"origin": {
					"job": "Plugin on ${{ matrix.os }}, Python ${{ matrix.python }} (lint, unit tests, jobs through the scenario runner)",
					"leg": null,
					"step": "Test (units, and the jobs through AFD's TypeScript scenario runner)"
				}
			}
		]
	},
	{
		"workflow": "health.yml",
		"tools": [
			"uv"
		],
		"remote": "Python 3.11",
		"steps": [
			{
				"cwd": "endpoints/health",
				"run": "uv lock --check",
				"origin": {
					"job": "test-and-package",
					"leg": null,
					"step": "Verify lock and install development environment"
				}
			},
			{
				"cwd": "endpoints/health",
				"run": "uv sync --frozen --extra dev",
				"origin": {
					"job": "test-and-package",
					"leg": null,
					"step": "Verify lock and install development environment"
				}
			},
			{
				"cwd": "endpoints/health",
				"run": "uv run --frozen ruff check src tests scripts",
				"origin": {
					"job": "test-and-package",
					"leg": null,
					"step": "Lint"
				}
			},
			{
				"cwd": "endpoints/health",
				"run": "uv run --frozen ruff format --check src tests scripts",
				"origin": {
					"job": "test-and-package",
					"leg": null,
					"step": "Lint"
				}
			},
			{
				"cwd": "endpoints/health",
				"run": "uv run --frozen mypy src",
				"origin": {
					"job": "test-and-package",
					"leg": null,
					"step": "Type check"
				}
			},
			{
				"cwd": "endpoints/health",
				"run": "uv run --frozen pytest -q",
				"origin": {
					"job": "test-and-package",
					"leg": null,
					"step": "Test"
				}
			},
			{
				"cwd": "endpoints/health",
				"run": "uv run --frozen python scripts/package_smoke.py",
				"origin": {
					"job": "test-and-package",
					"leg": null,
					"step": "Build wheel and sdist, scan contents and smoke-test isolated consumers"
				}
			}
		]
	},
	{
		"workflow": "rust.yml",
		"tools": [
			"cargo"
		],
		"remote": "the wasm32 checks and tests, the MSRV matrix, the docs.rs build, cargo semver-checks, and the Windows test job",
		"steps": [
			{
				"cwd": "packages/rust",
				"run": "cargo fmt --check",
				"origin": {
					"job": "Rust (fmt, clippy, test)",
					"leg": "Rust (fmt, clippy, test)",
					"step": "Format"
				}
			},
			{
				"cwd": "packages/rust",
				"run": "cargo clippy --locked --all-targets -- -D warnings",
				"origin": {
					"job": "Rust (fmt, clippy, test)",
					"leg": "Rust (fmt, clippy, test)",
					"step": "Clippy (default features)"
				}
			},
			{
				"cwd": "packages/rust",
				"run": "cargo clippy --locked --all-targets --no-default-features -- -D warnings",
				"origin": {
					"job": "Rust (fmt, clippy, test)",
					"leg": "Rust (fmt, clippy, test)",
					"step": "Clippy (no default features)"
				}
			},
			{
				"cwd": "packages/rust",
				"run": "cargo doc --locked --all-features --no-deps --config \"build.rustdocflags=['-D', 'warnings']\"",
				"origin": {
					"job": "Rust (fmt, clippy, test)",
					"leg": "Rust (fmt, clippy, test)",
					"step": "Docs (all features, warnings denied)"
				}
			},
			{
				"cwd": "packages/rust",
				"run": "cargo test --locked --no-fail-fast",
				"origin": {
					"job": "Rust (fmt, clippy, test)",
					"leg": "Rust (fmt, clippy, test)",
					"step": "Test (default features)"
				}
			},
			{
				"cwd": "packages/rust",
				"run": "cargo test --locked --no-fail-fast --no-default-features",
				"origin": {
					"job": "Rust (fmt, clippy, test)",
					"leg": "Rust (fmt, clippy, test)",
					"step": "Test (no default features)"
				}
			},
			{
				"cwd": "packages/rust",
				"run": "cargo test --locked --no-fail-fast --all-features --lib --test batch_controls_vectors",
				"origin": {
					"job": "Rust (fmt, clippy, test)",
					"leg": "Rust (fmt, clippy, test)",
					"step": "Test (all features, library and batch control vectors)"
				}
			},
			{
				"cwd": "packages/rust",
				"run": "cargo clippy --locked --all-targets --features server -- -D warnings",
				"origin": {
					"job": "Rust (fmt, clippy, test)",
					"leg": "Rust (fmt, clippy, test)",
					"step": "Clippy (server feature)"
				}
			},
			{
				"cwd": "packages/rust",
				"run": "cargo test --locked --no-fail-fast --features server",
				"origin": {
					"job": "Rust (fmt, clippy, test)",
					"leg": "Rust (fmt, clippy, test)",
					"step": "Test (server feature)"
				}
			},
			{
				"cwd": "packages/rust",
				"run": "cargo clippy --locked --all-targets --no-default-features --features server -- -D warnings",
				"origin": {
					"job": "Rust (fmt, clippy, test)",
					"leg": "Rust (fmt, clippy, test)",
					"step": "Clippy (server feature without default features)"
				}
			},
			{
				"cwd": "packages/rust",
				"run": "cargo test --locked --no-fail-fast --no-default-features --features server",
				"origin": {
					"job": "Rust (fmt, clippy, test)",
					"leg": "Rust (fmt, clippy, test)",
					"step": "Test (server feature without default features)"
				}
			},
			{
				"cwd": "packages/rust",
				"run": "cargo clippy --locked --all-targets --features server-auth -- -D warnings",
				"origin": {
					"job": "Rust (fmt, clippy, test)",
					"leg": "Rust (fmt, clippy, test)",
					"step": "Clippy (server-auth feature)"
				}
			},
			{
				"cwd": "packages/rust",
				"run": "cargo test --locked --no-fail-fast --features server-auth",
				"origin": {
					"job": "Rust (fmt, clippy, test)",
					"leg": "Rust (fmt, clippy, test)",
					"step": "Test (server-auth feature)"
				}
			},
			{
				"cwd": "packages/rust",
				"run": "cargo test --locked --no-fail-fast --features journal-file-shared",
				"origin": {
					"job": "Rust (fmt, clippy, test)",
					"leg": "Rust (fmt, clippy, test)",
					"step": "Test (journal-file-shared feature)"
				}
			},
			{
				"cwd": "packages/rust",
				"run": "cargo clippy --locked --all-targets --no-default-features --features frontmatter -- -D warnings",
				"origin": {
					"job": "Rust (fmt, clippy, test)",
					"leg": "Rust (fmt, clippy, test)",
					"step": "Clippy (frontmatter feature alone)"
				}
			},
			{
				"cwd": "packages/rust",
				"run": "cargo test --locked --no-fail-fast --no-default-features --features frontmatter",
				"origin": {
					"job": "Rust (fmt, clippy, test)",
					"leg": "Rust (fmt, clippy, test)",
					"step": "Test (frontmatter feature alone)"
				}
			}
		]
	},
	{
		"workflow": "loam-plugins.yml",
		"tools": [
			"cargo",
			"chromium"
		],
		"remote": "Linux, the release-profile test-doubles check, the Linux scenario run against loam-mail test-world, and the mail engine suite on macOS and Windows (daily/manual)",
		"steps": [
			{
				"gate": "mail",
				"cwd": "endpoints/loam/plugins/mail/engine",
				"run": "cargo fmt -p loam_mail -p loam_mail_windows --check",
				"origin": {
					"job": "Mail engine (fmt, clippy, test)",
					"leg": "Mail engine (fmt, clippy, test)",
					"step": "Format"
				},
				"tools": [
					"cargo"
				]
			},
			{
				"gate": "mail",
				"cwd": "endpoints/loam/plugins/mail/engine",
				"run": "cargo clippy --locked --all-targets -- -D warnings",
				"origin": {
					"job": "Mail engine (fmt, clippy, test)",
					"leg": "Mail engine (fmt, clippy, test)",
					"step": "Clippy"
				},
				"tools": [
					"cargo"
				]
			},
			{
				"gate": "mail",
				"cwd": "endpoints/loam/plugins/mail/engine",
				"run": "cargo clippy --locked --all-targets --features test-doubles -- -D warnings",
				"origin": {
					"job": "Mail engine (fmt, clippy, test)",
					"leg": "Mail engine (fmt, clippy, test)",
					"step": "Clippy (test-doubles)"
				},
				"tools": [
					"cargo"
				]
			},
			{
				"gate": "mail",
				"cwd": "endpoints/loam/plugins/mail/engine",
				"run": "cargo test --no-fail-fast --locked",
				"origin": {
					"job": "Mail engine (fmt, clippy, test)",
					"leg": "Mail engine (fmt, clippy, test)",
					"step": "Test"
				},
				"tools": [
					"cargo"
				]
			},
			{
				"gate": "mail",
				"cwd": "endpoints/loam/plugins/mail/engine",
				"run": "cargo test --no-fail-fast --locked --features test-doubles",
				"origin": {
					"job": "Mail engine (fmt, clippy, test)",
					"leg": "Mail engine (fmt, clippy, test)",
					"step": "Test (test-doubles)"
				},
				"tools": [
					"cargo"
				]
			},
			{
				"gate": "mailapp",
				"tools": [],
				"run": "pnpm -F \"@lushly-dev/loam-app-mail...\" -F \"!@lushly-dev/loam-host\" build",
				"origin": {
					"job": "Mail app (build, typecheck, tests, pack)",
					"leg": "Mail app (build, typecheck, tests, pack)",
					"step": "Build the mail app and workspace dependencies"
				}
			},
			{
				"gate": "mailapp",
				"tools": [],
				"run": "pnpm -F @lushly-dev/loam-app-mail typecheck",
				"origin": {
					"job": "Mail app (build, typecheck, tests, pack)",
					"leg": "Mail app (build, typecheck, tests, pack)",
					"step": "Typecheck"
				}
			},
			{
				"gate": "mailapp",
				"tools": [],
				"run": "pnpm -F @lushly-dev/loam-app-mail lint:tokens",
				"origin": {
					"job": "Mail app (build, typecheck, tests, pack)",
					"leg": "Mail app (build, typecheck, tests, pack)",
					"step": "Lint tokens"
				}
			},
			{
				"gate": "mailapp",
				"tools": [],
				"run": "pnpm -F @lushly-dev/loam-app-mail test",
				"origin": {
					"job": "Mail app (build, typecheck, tests, pack)",
					"leg": "Mail app (build, typecheck, tests, pack)",
					"step": "Tests"
				}
			},
			{
				"gate": "mailapp",
				"tools": [],
				"run": "pnpm -F @lushly-dev/loam-app-mail run pack",
				"origin": {
					"job": "Mail app (build, typecheck, tests, pack)",
					"leg": "Mail app (build, typecheck, tests, pack)",
					"step": "Pack app"
				}
			},
			{
				"gate": "violet",
				"tools": [],
				"run": "pnpm -F \"@lushly-dev/loam-app-violet...\" -F \"!@lushly-dev/loam-host\" build",
				"origin": {
					"job": "Violet plugin (scenarios, Specimen, pack)",
					"leg": "Violet plugin (scenarios, Specimen, pack)",
					"step": "Build Violet plugin and workspace dependencies"
				}
			},
			{
				"gate": "violet",
				"tools": [],
				"run": "pnpm -F @lushly-dev/loam-app-violet typecheck",
				"origin": {
					"job": "Violet plugin (scenarios, Specimen, pack)",
					"leg": "Violet plugin (scenarios, Specimen, pack)",
					"step": "Typecheck"
				}
			},
			{
				"gate": "violet",
				"tools": [],
				"run": "pnpm -F @lushly-dev/loam-app-violet lint:tokens",
				"origin": {
					"job": "Violet plugin (scenarios, Specimen, pack)",
					"leg": "Violet plugin (scenarios, Specimen, pack)",
					"step": "Lint tokens"
				}
			},
			{
				"gate": "violet",
				"tools": [],
				"run": "pnpm -F @lushly-dev/loam-app-violet test",
				"origin": {
					"job": "Violet plugin (scenarios, Specimen, pack)",
					"leg": "Violet plugin (scenarios, Specimen, pack)",
					"step": "Unit and scenario tests"
				}
			},
			{
				"gate": "violet",
				"tools": [
					"cargo",
					"chromium"
				],
				"run": "pnpm -F @lushly-dev/loam-app-violet test:specimen",
				"origin": {
					"job": "Violet plugin (scenarios, Specimen, pack)",
					"leg": "Violet plugin (scenarios, Specimen, pack)",
					"step": "Specimen fixtures"
				}
			},
			{
				"gate": "violet",
				"tools": [],
				"run": "pnpm -F @lushly-dev/loam-app-violet run pack",
				"origin": {
					"job": "Violet plugin (scenarios, Specimen, pack)",
					"leg": "Violet plugin (scenarios, Specimen, pack)",
					"step": "Pack app"
				}
			},
			{
				"gate": "health",
				"tools": [],
				"run": "pnpm -F \"@lushly-dev/loam-app-health...\" -F \"!@lushly-dev/loam-host\" build",
				"origin": {
					"job": "Health native app (build, parity, axe, pack)",
					"leg": "Health native app (build, parity, axe, pack)",
					"step": "Build Health app and workspace dependencies"
				}
			},
			{
				"gate": "health",
				"tools": [],
				"run": "pnpm -F @lushly-dev/loam-app-health typecheck",
				"origin": {
					"job": "Health native app (build, parity, axe, pack)",
					"leg": "Health native app (build, parity, axe, pack)",
					"step": "Typecheck"
				}
			},
			{
				"gate": "health",
				"tools": [],
				"run": "pnpm -F @lushly-dev/loam-app-health lint:tokens",
				"origin": {
					"job": "Health native app (build, parity, axe, pack)",
					"leg": "Health native app (build, parity, axe, pack)",
					"step": "Lint tokens"
				}
			},
			{
				"gate": "health",
				"tools": [],
				"run": "pnpm -F @lushly-dev/loam-app-health test",
				"origin": {
					"job": "Health native app (build, parity, axe, pack)",
					"leg": "Health native app (build, parity, axe, pack)",
					"step": "Unit, parity, and manifest tests"
				}
			},
			{
				"gate": "health",
				"tools": [
					"chromium"
				],
				"run": "pnpm -F @lushly-dev/loam-app-health test:browser",
				"origin": {
					"job": "Health native app (build, parity, axe, pack)",
					"leg": "Health native app (build, parity, axe, pack)",
					"step": "Browser accessibility tests (light, dark, high contrast)"
				}
			},
			{
				"gate": "health",
				"tools": [],
				"run": "pnpm -F @lushly-dev/loam-app-health run pack",
				"origin": {
					"job": "Health native app (build, parity, axe, pack)",
					"leg": "Health native app (build, parity, axe, pack)",
					"step": "Pack app"
				}
			}
		]
	},
	{
		"workflow": "loam-desktop.yml",
		"tools": [
			"cargo"
		],
		"remote": "the WebDriver suite (P6-D1 to P6-D4, P6-D6 to P6-D8, P5-A1, P5-A2, P5-A6, P5-A8, P5-A9 with the mail engine's test build) under tauri-driver on Linux (PRs) and Windows (daily/manual), the macOS WKWebView checks (test:macos), each OS's unsigned installers and P6-D5 HTTPS updater suite (Build the installers), and the copilot keys through a real Secret Service or login keychain and a terminal (#3576)",
		"steps": [
			{
				"gate": "run",
				"cwd": "endpoints/loam/packages/desktop/src-tauri",
				"run": "cargo fmt --check",
				"origin": {
					"job": "Desktop on Linux",
					"leg": "Desktop on Linux",
					"step": "Format"
				}
			},
			{
				"gate": "run",
				"cwd": "endpoints/loam/packages/desktop/src-tauri",
				"run": "cargo clippy --locked --all-targets -- -D warnings",
				"origin": {
					"job": "Desktop on Linux",
					"leg": "Desktop on Linux",
					"step": "Clippy"
				}
			},
			{
				"gate": "run",
				"cwd": "endpoints/loam/packages/desktop/src-tauri",
				"run": "cargo test --no-fail-fast --locked",
				"origin": {
					"job": "Desktop on Linux",
					"leg": "Desktop on Linux",
					"step": "Rust tests, with P6-D4's pin on Tauri's ACL exemptions"
				}
			},
			{
				"gate": "run",
				"run": "pnpm -F @lushly-dev/loam-desktop test:store",
				"origin": {
					"job": "Desktop on Linux",
					"leg": "Desktop on Linux",
					"step": "The store file against the Rust store (P6-D8)"
				}
			},
			{
				"gate": "run",
				"cwd": "endpoints/loam/packages/desktop/src-tauri",
				"run": "cargo build --locked"
			}
		]
	},
	{
		"workflow": "umbel-release-build.yml",
		"tools": [
			"cargo"
		],
		"remote": "the multi-platform release matrix (Linux x86_64/AArch64, universal macOS, plus Windows when enabled), native smoke tests, SHA256SUMS, and two-platform OCI image index",
		"steps": [
			{
				"tools": [
					"cargo"
				],
				"cwd": "endpoints/umbel",
				"run": "cargo build --locked --release -p umbel-first-party --features store-postgres --bin umbel-first-party",
				"origin": {
					"job": "Build (${{ matrix.target }})",
					"leg": null,
					"step": "Build umbel-first-party release binary (store-postgres)"
				}
			},
			{
				"tools": [
					"cargo"
				],
				"cwd": "endpoints/umbel",
				"run": "cargo build --locked --release -p umbel-hook --bin umbel-hook",
				"origin": {
					"job": "Build (${{ matrix.target }})",
					"leg": null,
					"step": "Build umbel-hook release binary"
				}
			}
		]
	},
	{
		"workflow": "umbel.yml",
		"tools": [
			"cargo",
			"initdb",
			"postgres",
			"psql",
			"pg_dump",
			"softhsm2-util"
		],
		"remote": "Linux (including PostgreSQL 16, 18 and 19 backends, and 17 daily), the per-feature and wasm32-wasip2 clippy legs, the AVX2 check of the onnx job's runner, the Umbel Windows suite (clippy and workspace tests minus PostgreSQL) and the Loam OS host's Windows suite, plugin isolation, and daily macOS guides, PostgreSQL 18 + SoftHSM and MSRV 1.97 checks",
		"steps": [
			{
				"gate": "host",
				"tools": [
					"cargo"
				],
				"cwd": "endpoints/umbel",
				"run": "cargo fmt --all --check",
				"origin": {
					"job": "Umbel (fmt, clippy, test)",
					"leg": null,
					"step": "Format"
				}
			},
			{
				"gate": "host",
				"tools": [
					"cargo"
				],
				"cwd": "endpoints/umbel",
				"run": "cargo clippy --locked --workspace --exclude umbel-store-embedded --all-targets -- -D warnings",
				"origin": {
					"job": "Umbel (fmt, clippy, test)",
					"leg": null,
					"step": "Clippy"
				}
			},
			{
				"gate": "host",
				"tools": [
					"cargo"
				],
				"cwd": "endpoints/umbel",
				"run": "cargo clippy --locked -p umbel-sdk --all-features --all-targets -- -D warnings",
				"origin": {
					"job": "Umbel (fmt, clippy, test)",
					"leg": null,
					"step": "Clippy (SDK all features and hello-mcp)"
				}
			},
			{
				"gate": "host",
				"tools": [
					"cargo"
				],
				"cwd": "endpoints/umbel",
				"run": "cargo clippy --locked -p umbel-plugin-hello --features mounted --all-targets -- -D warnings",
				"origin": {
					"job": "Umbel (fmt, clippy, test)",
					"leg": null,
					"step": "Clippy (SDK all features and hello-mcp)"
				}
			},
			{
				"gate": "host",
				"tools": [
					"cargo"
				],
				"cwd": "endpoints/umbel",
				"run": "cargo clippy --locked --target wasm32-wasip2 -p umbel-plugin-components --features component -- -D warnings"
			},
			{
				"gate": "host",
				"tools": [
					"cargo"
				],
				"cwd": "endpoints/umbel",
				"run": "cargo build --locked --release --target wasm32-wasip2 -p umbel-fixture-behaviors -p umbel-fixture-imports -p umbel-fixture-sockets -p umbel-fixture-future -p umbel-fixture-budget -p umbel-plugin-hello -p umbel-plugin-components --features umbel-plugin-hello/component,umbel-plugin-components/component,umbel-fixture-budget/component",
				"origin": {
					"job": "Umbel (fmt, clippy, test)",
					"leg": null,
					"step": "Build the components"
				}
			},
			{
				"gate": "host",
				"tools": [
					"cargo"
				],
				"cwd": "endpoints/umbel",
				"run": "cargo build --locked -p umbel-plugin-hello --features mounted --bin hello-mcp",
				"origin": {
					"job": "Umbel (fmt, clippy, test)",
					"leg": null,
					"step": "Build hello-mcp"
				}
			},
			{
				"gate": "host",
				"tools": [
					"cargo"
				],
				"cwd": "endpoints/umbel",
				"run": "cargo test --no-fail-fast --locked --workspace --exclude umbel-store-embedded --exclude umbel-testkit-pg --exclude umbel-store-postgres"
			},
			{
				"gate": "host",
				"tools": [
					"cargo"
				],
				"cwd": "endpoints/umbel",
				"run": "cargo test --locked --no-fail-fast -p umbel-sdk --all-features",
				"origin": {
					"job": "Umbel (fmt, clippy, test)",
					"leg": null,
					"step": "Test (umbel-sdk all features)"
				}
			},
			{
				"gate": "host",
				"tools": [
					"cargo"
				],
				"cwd": "endpoints/umbel",
				"run": "cargo package --locked --allow-dirty -p umbel-store --all-features"
			},
			{
				"gate": "host",
				"tools": [
					"cargo"
				],
				"cwd": "endpoints/umbel",
				"run": "cargo package --locked --allow-dirty --config 'patch.crates-io.umbel-store.path=\"store\"' --config 'patch.crates-io.afd.path=\"../../packages/rust\"' -p umbel-sdk --all-features"
			},
			{
				"gate": "host",
				"tools": [
					"cargo"
				],
				"cwd": "endpoints/umbel",
				"run": "cargo clippy --locked -p umbel-store -p umbel-store-embedded --all-targets -- -D warnings"
			},
			{
				"gate": "host",
				"tools": [
					"cargo"
				],
				"cwd": "endpoints/umbel",
				"run": "cargo test --no-fail-fast --locked -p umbel-store -p umbel-store-embedded"
			},
			{
				"gate": "host",
				"platform": [
					"linux",
					"darwin"
				],
				"tools": [
					"cargo"
				],
				"cwd": "endpoints/umbel",
				"run": "cargo clippy --locked -p umbel-testkit-pg -p umbel-store-postgres --all-targets -- -D warnings",
				"origin": {
					"job": "Umbel ${{ matrix.slice == 'release' && 'backends release' || 'backends' }} (${{ matrix.os }}, PostgreSQL ${{ matrix.pg }})",
					"leg": null,
					"step": "Clippy"
				}
			},
			{
				"gate": "host",
				"platform": [
					"linux",
					"darwin"
				],
				"tools": [
					"cargo"
				],
				"cwd": "endpoints/umbel",
				"run": "cargo clippy --locked -p umbel --features store-postgres --all-targets -- -D warnings",
				"origin": {
					"job": "Umbel ${{ matrix.slice == 'release' && 'backends release' || 'backends' }} (${{ matrix.os }}, PostgreSQL ${{ matrix.pg }})",
					"leg": null,
					"step": "Clippy (host with store-postgres)"
				}
			},
			{
				"gate": "host",
				"platform": [
					"linux",
					"darwin"
				],
				"tools": [
					"cargo"
				],
				"cwd": "endpoints/umbel",
				"run": "cargo clippy --locked -p umbel --lib --no-default-features --features store-postgres -- -D warnings",
				"origin": {
					"job": "Umbel ${{ matrix.slice == 'release' && 'backends release' || 'backends' }} (${{ matrix.os }}, PostgreSQL ${{ matrix.pg }})",
					"leg": null,
					"step": "Clippy (library only, store-postgres without store-embedded)"
				}
			},
			{
				"gate": "host",
				"platform": [
					"linux",
					"darwin"
				],
				"tools": [
					"cargo"
				],
				"cwd": "endpoints/umbel",
				"run": "cargo clippy --locked -p umbel-first-party --features store-postgres --all-targets -- -D warnings",
				"origin": {
					"job": "Umbel ${{ matrix.slice == 'release' && 'backends release' || 'backends' }} (${{ matrix.os }}, PostgreSQL ${{ matrix.pg }})",
					"leg": null,
					"step": "Clippy (first-party with store-postgres)"
				}
			},
			{
				"gate": "host",
				"platform": [
					"linux",
					"darwin"
				],
				"tools": [
					"cargo",
					"initdb",
					"postgres",
					"psql",
					"softhsm2-util"
				],
				"cwd": "endpoints/umbel",
				"run": "cargo test --locked --no-fail-fast -p umbel-testkit-pg -p umbel-store-postgres",
				"origin": {
					"job": "Umbel ${{ matrix.slice == 'release' && 'backends release' || 'backends' }} (${{ matrix.os }}, PostgreSQL ${{ matrix.pg }})",
					"leg": null,
					"step": "Test"
				}
			},
			{
				"gate": "host",
				"platform": [
					"linux",
					"darwin"
				],
				"tools": [
					"cargo"
				],
				"cwd": "endpoints/umbel",
				"run": "cargo test --locked --no-fail-fast -p umbel --features store-postgres --lib",
				"origin": {
					"job": "Umbel ${{ matrix.slice == 'release' && 'backends release' || 'backends' }} (${{ matrix.os }}, PostgreSQL ${{ matrix.pg }})",
					"leg": null,
					"step": "Test (host backends, unit)"
				}
			},
			{
				"gate": "host",
				"platform": [
					"linux",
					"darwin"
				],
				"tools": [
					"cargo",
					"initdb",
					"postgres",
					"psql",
					"softhsm2-util"
				],
				"cwd": "endpoints/umbel",
				"run": "cargo test --locked --no-fail-fast -p umbel --features store-postgres --test it -- doctor_backends:: certify:: archive:: backup:: moves:: keyring_ops:: keyring_ops_hardening:: keyring_ops_scheduler:: keyring_ops_root_verify:: deployment::shared_deployment_keeps_task_input_and_advertises_tasks_1_1 deployment::store_move_state_migrates_all_stores_verifies_deletes_local_and_enables_shared",
				"origin": {
					"job": "Umbel ${{ matrix.slice == 'release' && 'backends release' || 'backends' }} (${{ matrix.os }}, PostgreSQL ${{ matrix.pg }})",
					"leg": null,
					"step": "Test (host backends)"
				}
			},
			{
				"gate": "host",
				"platform": [
					"linux",
					"darwin"
				],
				"tools": [
					"cargo",
					"initdb",
					"postgres",
					"psql",
					"pg_dump",
					"softhsm2-util"
				],
				"cwd": "endpoints/umbel",
				"run": "cargo test --locked --release --no-fail-fast -p umbel-first-party --features store-postgres --test it -- exit_backends:: --test-threads=1 --nocapture",
				"origin": {
					"job": "Umbel ${{ matrix.slice == 'release' && 'backends release' || 'backends' }} (${{ matrix.os }}, PostgreSQL ${{ matrix.pg }})",
					"leg": null,
					"step": "Test (phase 6 backends exit, release)"
				}
			},
			{
				"gate": "host",
				"platform": [
					"linux",
					"darwin"
				],
				"tools": [
					"cargo"
				],
				"cwd": "endpoints/umbel",
				"run": "cargo test --locked --release --no-fail-fast -p umbel-first-party --features store-postgres --test it -- exit_hosted::",
				"origin": {
					"job": "Umbel ${{ matrix.slice == 'release' && 'backends release' || 'backends' }} (${{ matrix.os }}, PostgreSQL ${{ matrix.pg }})",
					"leg": null,
					"step": "Test (phase 5 hosted exit unchanged, release)"
				}
			},
			{
				"gate": "embedonnx",
				"tools": [
					"cargo"
				],
				"cwd": "endpoints/umbel",
				"run": "cargo clippy --locked -p umbel-embed --features onnx --all-targets -- -D warnings",
				"origin": {
					"job": "Umbel embed (onnx)",
					"leg": "Umbel embed (onnx)",
					"step": "Clippy (umbel-embed, onnx)"
				}
			},
			{
				"gate": "embedonnx",
				"tools": [
					"cargo"
				],
				"cwd": "endpoints/umbel",
				"run": "cargo clippy --locked -p umbel --lib --no-default-features --features embed-onnx -- -D warnings",
				"origin": {
					"job": "Umbel embed (onnx)",
					"leg": "Umbel embed (onnx)",
					"step": "Clippy (host library, embed-onnx)"
				}
			},
			{
				"gate": "embedonnx",
				"tools": [
					"cargo"
				],
				"cwd": "endpoints/umbel",
				"run": "cargo test --locked --no-fail-fast -p umbel-embed --features onnx",
				"origin": {
					"job": "Umbel embed (onnx)",
					"leg": "Umbel embed (onnx)",
					"step": "Test (umbel-embed, onnx)"
				}
			},
			{
				"gate": "guides",
				"tools": [
					"cargo"
				],
				"cwd": "endpoints/umbel",
				"run": "cargo build --locked -p umbel-hook --bin umbel-hook",
				"origin": {
					"job": "Umbel guides (${{ matrix.os }})",
					"leg": null,
					"step": "Build umbel-hook for guide walk"
				}
			},
			{
				"gate": "guides",
				"tools": [
					"cargo"
				],
				"cwd": "endpoints/umbel",
				"run": "cargo test --locked --no-fail-fast -p umbel --test it -- guide_references::",
				"origin": {
					"job": "Umbel guides (${{ matrix.os }})",
					"leg": null,
					"step": "Test (generated guide references)"
				}
			},
			{
				"gate": "guides",
				"tools": [
					"cargo"
				],
				"cwd": "endpoints/umbel",
				"run": "cargo test --locked --no-fail-fast -p umbel-first-party --test it -- guide_walk::",
				"origin": {
					"job": "Umbel guides (${{ matrix.os }})",
					"leg": null,
					"step": "Test (guide walk)"
				}
			},
			{
				"gate": "loamos",
				"tools": [
					"cargo"
				],
				"cwd": "endpoints/loam-os",
				"run": "cargo fmt --all --check",
				"origin": {
					"job": "Loam OS host (fmt, clippy, test)",
					"leg": "Loam OS host (fmt, clippy, test)",
					"step": "Format"
				}
			},
			{
				"gate": "loamos",
				"tools": [
					"cargo"
				],
				"cwd": "endpoints/loam-os",
				"run": "cargo clippy --locked --all-targets -- -D warnings",
				"origin": {
					"job": "Loam OS host (fmt, clippy, test)",
					"leg": "Loam OS host (fmt, clippy, test)",
					"step": "Clippy"
				}
			},
			{
				"gate": "loamos",
				"tools": [
					"cargo"
				],
				"cwd": "endpoints/loam-os",
				"run": "cargo test --no-fail-fast --locked",
				"origin": {
					"job": "Loam OS host (fmt, clippy, test)",
					"leg": "Loam OS host (fmt, clippy, test)",
					"step": "Test"
				}
			},
			{
				"gate": "conformance",
				"tools": [],
				"run": "pnpm -F \"@lushly-dev/afd-cli...\" build",
				"origin": {
					"job": "Umbel (todo conformance, mounted run, AFD clients)",
					"leg": "Umbel (todo conformance, mounted run, AFD clients)",
					"step": "Build the afd CLI"
				}
			},
			{
				"gate": "conformance",
				"tools": [
					"cargo"
				],
				"run": "pnpm --filter @afd/example-todo test:conformance:umbel",
				"origin": {
					"job": "Umbel (todo conformance, mounted run, AFD clients)",
					"leg": "Umbel (todo conformance, mounted run, AFD clients)",
					"step": "Todo conformance (umbel-todo)"
				}
			},
			{
				"gate": "conformance",
				"tools": [
					"cargo"
				],
				"run": "pnpm --filter @afd/example-todo test:conformance:umbel --mode modern",
				"origin": {
					"job": "Umbel (todo conformance, mounted run, AFD clients)",
					"leg": "Umbel (todo conformance, mounted run, AFD clients)",
					"step": "Todo conformance (umbel-todo, MCP 2026-07-28)"
				}
			},
			{
				"gate": "conformance",
				"tools": [
					"cargo"
				],
				"run": "pnpm --filter @afd/example-todo test:conformance:umbel --suite confirmations --mode modern",
				"origin": {
					"job": "Umbel (todo conformance, mounted run, AFD clients)",
					"leg": "Umbel (todo conformance, mounted run, AFD clients)",
					"step": "Confirmations (umbel-todo, MCP 2026-07-28)"
				}
			},
			{
				"gate": "conformance",
				"tools": [
					"cargo"
				],
				"run": "pnpm --filter @afd/example-todo test:conformance:umbel --suite approvals",
				"origin": {
					"job": "Umbel (todo conformance, mounted run, AFD clients)",
					"leg": "Umbel (todo conformance, mounted run, AFD clients)",
					"step": "Approvals (umbel-todo)"
				}
			},
			{
				"gate": "conformance",
				"tools": [
					"cargo"
				],
				"run": "pnpm --filter @afd/example-todo test:conformance:umbel --suite approvals --mode modern",
				"origin": {
					"job": "Umbel (todo conformance, mounted run, AFD clients)",
					"leg": "Umbel (todo conformance, mounted run, AFD clients)",
					"step": "Approvals (umbel-todo, MCP 2026-07-28)"
				}
			},
			{
				"gate": "conformance",
				"tools": [
					"cargo"
				],
				"run": "pnpm --filter @afd/example-todo test:conformance:umbel --suite tasks --mode modern",
				"origin": {
					"job": "Umbel (todo conformance, mounted run, AFD clients)",
					"leg": "Umbel (todo conformance, mounted run, AFD clients)",
					"step": "Tasks (umbel-todo, MCP 2026-07-28)"
				}
			},
			{
				"gate": "conformance",
				"tools": [
					"cargo"
				],
				"run": "pnpm --filter @afd/example-todo test:conformance:umbel-mounted",
				"origin": {
					"job": "Umbel (todo conformance, mounted run, AFD clients)",
					"leg": "Umbel (todo conformance, mounted run, AFD clients)",
					"step": "Todo conformance (stock umbel, mounted Rust backend)"
				}
			},
			{
				"gate": "conformance",
				"tools": [
					"cargo"
				],
				"run": "pnpm --filter @afd/example-todo test:conformance:umbel-mounted --mode modern",
				"origin": {
					"job": "Umbel (todo conformance, mounted run, AFD clients)",
					"leg": "Umbel (todo conformance, mounted run, AFD clients)",
					"step": "Todo conformance (stock umbel, mounted Rust backend, MCP 2026-07-28)"
				}
			},
			{
				"gate": "conformance",
				"tools": [
					"cargo"
				],
				"run": "pnpm --filter @afd/example-todo test:conformance:umbel-mounted --suite confirmations --mode modern",
				"origin": {
					"job": "Umbel (todo conformance, mounted run, AFD clients)",
					"leg": "Umbel (todo conformance, mounted run, AFD clients)",
					"step": "Confirmations (stock umbel, mounted Rust backend, MCP 2026-07-28)"
				}
			},
			{
				"gate": "conformance",
				"tools": [
					"cargo"
				],
				"run": "pnpm --filter @afd/example-todo test:conformance:umbel-mounted --suite approvals",
				"origin": {
					"job": "Umbel (todo conformance, mounted run, AFD clients)",
					"leg": "Umbel (todo conformance, mounted run, AFD clients)",
					"step": "Approvals (stock umbel, mounted Rust backend)"
				}
			},
			{
				"gate": "conformance",
				"tools": [
					"cargo"
				],
				"run": "pnpm --filter @afd/example-todo test:conformance:umbel-mounted --suite approvals --mode modern",
				"origin": {
					"job": "Umbel (todo conformance, mounted run, AFD clients)",
					"leg": "Umbel (todo conformance, mounted run, AFD clients)",
					"step": "Approvals (stock umbel, mounted Rust backend, MCP 2026-07-28)"
				}
			},
			{
				"gate": "conformance",
				"tools": [
					"cargo"
				],
				"run": "bash endpoints/umbel/tests/scripts/external-clients.sh",
				"origin": {
					"job": "Umbel (todo conformance, mounted run, AFD clients)",
					"leg": "Umbel (todo conformance, mounted run, AFD clients)",
					"step": "AFD clients (afd validate --surface, afd scenario run)"
				}
			}
		]
	},
	{
		"workflow": "cpp.yml",
		"tools": [
			"cmake"
		],
		"remote": "clang-format, the sanitizer and no-exceptions legs, and MSVC on the dev preset; daily: TSan, macOS, MSVC release, clang-cl, Emscripten, packaging, benchmarks and fuzz",
		"steps": [
			{
				"cwd": "packages/cpp",
				"run": "cmake --preset dev"
			},
			{
				"cwd": "packages/cpp",
				"run": "cmake --build --preset dev",
				"origin": {
					"job": "C++ (${{ matrix.name }})",
					"leg": null,
					"step": "Build"
				}
			},
			{
				"cwd": "packages/cpp",
				"run": "ctest --preset dev",
				"origin": {
					"job": "C++ (${{ matrix.name }})",
					"leg": null,
					"step": "Test"
				}
			}
		]
	},
	{
		"workflow": "conformance.yml",
		"tools": [
			"uv",
			"cargo",
			"cmake"
		],
		"remote": "every backend's MCP 2026-07-28 runs (--mode modern), the TypeScript and Python confirmation suites, the Rust backend's fmt and clippy, the C++ backend unit tests, and the C++ backend's MSVC build on Windows",
		"steps": [
			{
				"gate": "todo",
				"tools": [],
				"run": "pnpm build",
				"origin": {
					"job": "Todo conformance (TypeScript + Python)",
					"leg": "Todo conformance (TypeScript + Python)",
					"step": "Build"
				}
			},
			{
				"gate": "todo",
				"tools": [
					"uv"
				],
				"cwd": "packages/examples/todo/backends/python",
				"run": "uv sync --locked",
				"origin": {
					"job": "Todo conformance (TypeScript + Python)",
					"leg": "Todo conformance (TypeScript + Python)",
					"step": "Install Python backend"
				}
			},
			{
				"gate": "todo",
				"tools": [
					"uv"
				],
				"cwd": "packages/examples/todo/backends/python",
				"run": "uv run --locked ruff check src tests",
				"origin": {
					"job": "Todo conformance (TypeScript + Python)",
					"leg": "Todo conformance (TypeScript + Python)",
					"step": "Lint (Python backend)"
				}
			},
			{
				"gate": "todo",
				"tools": [
					"uv"
				],
				"cwd": "packages/examples/todo/backends/python",
				"run": "uv run --locked ruff format --check src tests",
				"origin": {
					"job": "Todo conformance (TypeScript + Python)",
					"leg": "Todo conformance (TypeScript + Python)",
					"step": "Lint (Python backend)"
				}
			},
			{
				"gate": "todo",
				"tools": [
					"uv"
				],
				"cwd": "packages/examples/todo/backends/python",
				"run": "uv run --locked pytest -q",
				"origin": {
					"job": "Todo conformance (TypeScript + Python)",
					"leg": "Todo conformance (TypeScript + Python)",
					"step": "Python backend tests"
				}
			},
			{
				"gate": "rust",
				"tools": [
					"cargo"
				],
				"cwd": "packages/examples/todo/backends/rust",
				"run": "cargo test --no-fail-fast --locked",
				"origin": {
					"job": "Todo conformance (Rust)",
					"leg": "Todo conformance (Rust)",
					"step": "Rust backend tests"
				}
			},
			{
				"gate": "todo",
				"tools": [],
				"run": "pnpm --dir packages/examples/todo test:conformance:ts",
				"origin": {
					"job": "Todo conformance (TypeScript + Python)",
					"leg": "Todo conformance (TypeScript + Python)",
					"step": "Conformance (TypeScript backend)"
				}
			},
			{
				"gate": "todo",
				"tools": [],
				"run": "pnpm --dir packages/examples/todo test:conformance:ts --suite protocol",
				"origin": {
					"job": "Todo conformance (TypeScript + Python)",
					"leg": "Todo conformance (TypeScript + Python)",
					"step": "Protocol conformance (TypeScript backend)"
				}
			},
			{
				"gate": "todo",
				"tools": [],
				"run": "node tests/consumers/afd/verify-artifacts.mjs",
				"origin": {
					"job": "Todo conformance (TypeScript + Python)",
					"leg": "Todo conformance (TypeScript + Python)",
					"step": "Packed artifacts protocol conformance (TypeScript)"
				}
			},
			{
				"gate": "todo",
				"tools": [],
				"run": "pnpm --dir packages/examples/todo test:conformance:ts --suite approvals",
				"origin": {
					"job": "Todo conformance (TypeScript + Python)",
					"leg": "Todo conformance (TypeScript + Python)",
					"step": "Approvals (TypeScript backend)"
				}
			},
			{
				"gate": "todo",
				"tools": [],
				"run": "pnpm --dir packages/examples/todo test:conformance:ts --suite tasks --mode modern",
				"origin": {
					"job": "Todo conformance (TypeScript + Python)",
					"leg": "Todo conformance (TypeScript + Python)",
					"step": "Tasks (TypeScript backend, MCP 2026-07-28)"
				}
			},
			{
				"gate": "todo",
				"tools": [],
				"run": "pnpm --dir packages/examples/todo test:scenarios:ts",
				"origin": {
					"job": "Todo conformance (TypeScript + Python)",
					"leg": "Todo conformance (TypeScript + Python)",
					"step": "Surface and scenarios (TypeScript backend)"
				}
			},
			{
				"gate": "todo",
				"tools": [],
				"run": "pnpm --dir packages/examples/todo test:page",
				"origin": {
					"job": "Todo conformance (TypeScript + Python)",
					"leg": "Todo conformance (TypeScript + Python)",
					"step": "The page (Chromium, TypeScript backend)"
				}
			},
			{
				"gate": "todo",
				"tools": [],
				"run": "pnpm -F @afd/example-todo-directclient-page test:browser",
				"origin": {
					"job": "Todo conformance (TypeScript + Python)",
					"leg": "Todo conformance (TypeScript + Python)",
					"step": "The copilot page (Chromium, todo-directclient)"
				}
			},
			{
				"gate": "todo",
				"tools": [
					"uv"
				],
				"run": "pnpm --dir packages/examples/todo test:conformance:py",
				"origin": {
					"job": "Todo conformance (TypeScript + Python)",
					"leg": "Todo conformance (TypeScript + Python)",
					"step": "Conformance (Python backend)"
				}
			},
			{
				"gate": "todo",
				"tools": [
					"uv"
				],
				"run": "pnpm --dir packages/examples/todo test:conformance:py --suite protocol",
				"origin": {
					"job": "Todo conformance (TypeScript + Python)",
					"leg": "Todo conformance (TypeScript + Python)",
					"step": "Protocol conformance (Python backend)"
				}
			},
			{
				"gate": "todo",
				"tools": [
					"uv"
				],
				"run": "pnpm --dir packages/examples/todo test:conformance:py --suite approvals",
				"origin": {
					"job": "Todo conformance (TypeScript + Python)",
					"leg": "Todo conformance (TypeScript + Python)",
					"step": "Approvals (Python backend)"
				}
			},
			{
				"gate": "todo",
				"tools": [
					"uv"
				],
				"run": "pnpm --dir packages/examples/todo test:conformance:py --suite tasks --mode modern",
				"origin": {
					"job": "Todo conformance (TypeScript + Python)",
					"leg": "Todo conformance (TypeScript + Python)",
					"step": "Tasks (Python backend, MCP 2026-07-28)"
				}
			},
			{
				"gate": "todo",
				"tools": [
					"uv"
				],
				"run": "pnpm --dir packages/examples/todo test:interop",
				"origin": {
					"job": "Todo conformance (TypeScript + Python)",
					"leg": "Todo conformance (TypeScript + Python)",
					"step": "Shared database (TypeScript and Python backends)"
				}
			},
			{
				"gate": "rust",
				"tools": [
					"cargo"
				],
				"run": "pnpm --dir packages/examples/todo test:conformance:rs",
				"origin": {
					"job": "Todo conformance (Rust)",
					"leg": "Todo conformance (Rust)",
					"step": "Conformance (Rust backend)"
				}
			},
			{
				"gate": "rust",
				"tools": [
					"cargo"
				],
				"run": "pnpm --dir packages/examples/todo test:conformance:rs --suite protocol",
				"origin": {
					"job": "Todo conformance (Rust)",
					"leg": "Todo conformance (Rust)",
					"step": "Protocol conformance (Rust backend)"
				}
			},
			{
				"gate": "rust",
				"tools": [
					"cargo"
				],
				"run": "pnpm --dir packages/examples/todo test:conformance:rs --suite confirmations",
				"origin": {
					"job": "Todo conformance (Rust)",
					"leg": "Todo conformance (Rust)",
					"step": "Confirmations (Rust backend)"
				}
			},
			{
				"gate": "rust",
				"tools": [
					"cargo"
				],
				"run": "pnpm --dir packages/examples/todo test:conformance:rs --suite approvals",
				"origin": {
					"job": "Todo conformance (Rust)",
					"leg": "Todo conformance (Rust)",
					"step": "Approvals (Rust backend)"
				}
			},
			{
				"gate": "rust",
				"tools": [
					"cargo"
				],
				"run": "pnpm --dir packages/examples/todo test:conformance:rs --suite tasks --mode modern",
				"origin": {
					"job": "Todo conformance (Rust)",
					"leg": "Todo conformance (Rust)",
					"step": "Tasks (Rust backend, MCP 2026-07-28)"
				}
			},
			{
				"gate": "cpp",
				"tools": [
					"cmake"
				],
				"run": "pnpm --dir packages/examples/todo test:conformance:cpp",
				"origin": {
					"job": "Todo conformance (C++)",
					"leg": "Todo conformance (C++)",
					"step": "Conformance (C++ backend)"
				}
			},
			{
				"gate": "cpp",
				"tools": [
					"cmake"
				],
				"run": "pnpm --dir packages/examples/todo test:conformance:cpp --suite protocol",
				"origin": {
					"job": "Todo conformance (C++)",
					"leg": "Todo conformance (C++)",
					"step": "Protocol conformance (C++ backend)"
				}
			},
			{
				"gate": "cpp",
				"tools": [
					"cmake"
				],
				"run": "pnpm --dir packages/examples/todo test:conformance:cpp --suite confirmations",
				"origin": {
					"job": "Todo conformance (C++)",
					"leg": "Todo conformance (C++)",
					"step": "Confirmations (C++ backend)"
				}
			},
			{
				"gate": "cpp",
				"tools": [
					"cmake"
				],
				"run": "pnpm --dir packages/examples/todo test:conformance:cpp --suite approvals",
				"origin": {
					"job": "Todo conformance (C++)",
					"leg": "Todo conformance (C++)",
					"step": "Approvals (C++ backend)"
				}
			}
		]
	}
];
