import { cpSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import {
	minifyCssTemplates,
	minifyHtmlTemplates,
	shortenPrivateCssProps,
} from '../renderer/scripts/minify-css-templates.mjs';
import { recordModules } from '../renderer/scripts/module-record.mjs';
import { narrowAiClient } from './scripts/narrow-ai-client.mjs';
import { narrowBetterFetch } from './scripts/narrow-auth.mjs';
import { narrowFastHydration } from './scripts/narrow-fast-hydration.mjs';
import { narrowFastMessages } from './scripts/narrow-fast-messages.mjs';
import { narrowInbound } from './scripts/narrow-inbound.mjs';
import { narrowMcpClient } from './scripts/narrow-mcp.mjs';
import { narrowPreload } from './scripts/narrow-preload.mjs';
import { narrowZodFromJsonSchema, zodJitlessByDefault } from './scripts/narrow-zod.mjs';
import { splitZodCore } from './scripts/split-zod-core.mjs';

/**
 * The copilot's runtime frame (phase 5 specification, 3.2): `@lushly-dev/loam-copilot`'s `dist/frame/`, copied to
 * `sandbox/copilot/`, which every host serves on its sandbox origin with the frame's own policy. Not part of the
 * shell's graph: nothing in first paint imports it.
 */
function copilotFrame(): Plugin {
	const from = fileURLToPath(new URL('../copilot/dist/frame/', import.meta.url));
	return {
		name: 'loam-copilot-frame',
		apply: 'build',
		closeBundle() {
			if (!existsSync(from))
				throw new Error(`Build @lushly-dev/loam-copilot first: ${from} is missing`);
			const to = fileURLToPath(new URL('./dist/sandbox/copilot/', import.meta.url));
			rmSync(to, { recursive: true, force: true });
			cpSync(from, to, {
				recursive: true,
				filter: (path) => !path.endsWith('sizes.json') && !path.endsWith('modules.json'),
			});
		},
	};
}

/**
 * The renderer frame for worker views (phase 7 specification, 3.2 and 3.6): `@lushly-dev/loam-renderer`'s
 * `dist/sandbox/renderer/`, copied to `sandbox/renderer/`, which every host serves on its sandbox origin under
 * `rendererFramePolicy`. Not part of the shell's graph: it loads only when a worker app opens (14.1).
 */
function rendererFrame(): Plugin {
	const from = fileURLToPath(new URL('../renderer/dist/sandbox/renderer/', import.meta.url));
	return {
		name: 'loam-renderer-frame',
		apply: 'build',
		closeBundle() {
			if (!existsSync(from))
				throw new Error(`Build @lushly-dev/loam-renderer first: ${from} is missing`);
			const to = fileURLToPath(new URL('./dist/sandbox/renderer/', import.meta.url));
			rmSync(to, { recursive: true, force: true });
			cpSync(from, to, {
				recursive: true,
				filter: (path) => !path.endsWith('sizes.json') && !path.endsWith('modules.json'),
			});
		},
	};
}

/**
 * Declarative load-staging chunk names by domain entry suffix (#1778). The kernel organizes its
 * modules by domain; staging decisions stay here in the bundler configuration so `budget` counts
 * each lazy domain chunk once, in its own row.
 */
const STAGED_DOMAIN_CHUNKS: ReadonlyArray<readonly [suffix: string, chunkName: string]> = [
	['kernel/dist/documents/documents.js', 'assets/late-documents-[hash].js'],
	['kernel/dist/documents/editor-commands.js', 'assets/late-editor-[hash].js'],
	['kernel/dist/late/menu-commands.js', 'assets/late-menus-[hash].js'],
	['kernel/dist/identity/session-settle.js', 'assets/late-identity-[hash].js'],
	['kernel/dist/identity/hosted.js', 'assets/late-hosted-[hash].js'],
	['kernel/dist/settings/settings.js', 'assets/late-settings-[hash].js'],
	['kernel/dist/copilot/commands.js', 'assets/late-copilot-[hash].js'],
	// Phase 7's `builder` profile and its preamble, loaded by a copilot session, named apart from the chrome's `builder`.
	['kernel/dist/copilot/builder.js', 'assets/copilot-builder-[hash].js'],
	['kernel/dist/copilot/builder-preamble.js', 'assets/copilot-builder-preamble-[hash].js'],
	['kernel/dist/inbound/skills.js', 'assets/inbound-skills-[hash].js'],
	['kernel/dist/activity/feed.js', 'assets/activity-[hash].js'],
	['chrome/dist/copilot/index.js', 'assets/copilot-panel-[hash].js'],
	['chrome/dist/agent-log/log.js', 'assets/agent-log-[hash].js'],
	['chrome/dist/agent-log/index.js', 'assets/agent-log-tabs-[hash].js'],
];

/** Use the title bar's mark in tabs, with its own contrasting canvas outside the shell theme. */
function loamFavicon(): Plugin {
	const mark = new URL(
		'../../../../foundations/fast-af/packages/violet-elements/icons/sources/brand/icons/loam/outline-24.svg',
		import.meta.url
	);
	return {
		name: 'loam-favicon',
		transformIndexHtml() {
			const svg = readFileSync(mark, 'utf8')
				.replace('fill="none"', 'fill="Canvas"')
				.replace('stroke="currentColor"', 'stroke="CanvasText"');
			return [
				{
					tag: 'link',
					attrs: {
						rel: 'icon',
						type: 'image/svg+xml',
						href: `data:image/svg+xml,${encodeURIComponent(svg)}`,
					},
				},
			];
		},
	};
}

export default defineConfig({
	base: './',
	plugins: [
		loamFavicon(),
		zodJitlessByDefault(),
		narrowZodFromJsonSchema(),
		splitZodCore(),
		narrowMcpClient(),
		narrowInbound(),
		narrowAiClient(),
		narrowBetterFetch(),
		narrowFastHydration(),
		narrowFastMessages(),
		narrowPreload(),
		minifyCssTemplates(),
		minifyHtmlTemplates(),
		shortenPrivateCssProps({
			// Chrome sets these by name through CSSOM, including from the lazy editor chunk.
			exclude: JSON.parse(readFileSync(new URL('../chrome/package.json', import.meta.url), 'utf8'))
				.loamLintTokens.stateProperties,
		}),
		copilotFrame(),
		rendererFrame(),
		// What the shell ships, for the desktop's third-party notices (#2808); beside `dist/`, not in it.
		recordModules(
			fileURLToPath(new URL('./build-record/modules.json', import.meta.url)),
			fileURLToPath(new URL('.', import.meta.url))
		),
	],
	build: {
		target: 'es2022',
		outDir: 'dist',
		emptyOutDir: true,
		modulePreload: false,
		reportCompressedSize: false,
		rolldownOptions: {
			output: {
				chunkFileNames: (chunk) => {
					const facade = (chunk.facadeModuleId ?? '').replaceAll('\\', '/');
					for (const [suffix, name] of STAGED_DOMAIN_CHUNKS) {
						if (facade.endsWith(suffix)) return name;
					}
					// The manifest's settings checks, which `late-settings` and `apps` share, named apart from the chrome's
					// `settings` chunk, the settings section (phase 4 specification, 3.5), so `budget` reads each by name.
					if (
						!chunk.facadeModuleId &&
						chunk.moduleIds.some((id) =>
							id.replaceAll('\\', '/').endsWith('manifest/dist/settings.js')
						)
					)
						return 'assets/setting-checks-[hash].js';
					return 'assets/[name]-[hash].js';
				},
				codeSplitting: {
					groups: [
						{
							// One `$initial` group for every module first paint loads or shares with a lazy chunk (#862):
							// `includeDependenciesRecursively: false` keeps only modules Rolldown tagged `$initial`
							// (the entry's static dependency graph), so first paint is one `index-` chunk holding the
							// entry, Vite's preload helper and every shared first-paint module, instead of 14 chunks
							// split by which lazy chunk shares them.
							name: 'index',
							tags: ['$initial'],
							includeDependenciesRecursively: false,
						},
						{
							// Whose focus is, as a menu closes, in the chunk the surfaces load before the editor and the documents
							// section: a chunk of its own would cost each of them its import.
							name: 'support-floor',
							test: /chrome[\\/]dist[\\/](apps[\\/]support-floor|elements[\\/]whose-focus)\.js$/,
						},
					],
				},
			},
		},
	},
});
