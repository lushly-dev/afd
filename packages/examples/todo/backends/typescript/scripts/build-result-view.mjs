/**
 * @fileoverview Bundles `result-view/main.ts` (FAST-AF, Violet `theme-runtime` and
 * `<violet-tool-result-card>`) into one self-contained inlined HTML document at
 * `dist/result-view.html` for the MCP Apps `ui://todo/result-view` resource.
 *
 * Everything is inlined because MCP Apps' default CSP sets `connect-src 'none'`.
 */

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const entry = resolve(pkgRoot, 'result-view/main.ts');
const outFile = resolve(pkgRoot, 'dist/result-view.html');

if (process.argv.includes('--if-missing') && existsSync(outFile)) {
	process.exit(0);
}

const baseCss = `
:root {
	color-scheme: light dark;
}
*,
*::before,
*::after {
	box-sizing: border-box;
}
html,
body {
	margin: 0;
	padding: 0;
	background: var(--violet-color-surface-page, transparent);
	color: var(--violet-color-text-primary, #1f2421);
	font-family: var(--violet-font-family-body, system-ui, -apple-system, sans-serif);
	font-size: 14px;
	line-height: 1.45;
}
main {
	padding: 8px;
}
.todo-list {
	list-style: none;
	margin: 0;
	padding: 0;
	display: grid;
	gap: 6px;
}
.todo-item {
	display: flex;
	align-items: baseline;
	gap: 8px;
}
.todo-item[data-completed="true"] .todo-title {
	text-decoration: line-through;
	opacity: 0.72;
}
.todo-status {
	font-family: var(--violet-font-family-mono, ui-monospace, SFMono-Regular, monospace);
	font-size: 12px;
	color: var(--violet-color-text-muted, #5c635e);
	flex-shrink: 0;
}
.todo-title {
	flex: 1;
	min-inline-size: 0;
}
.todo-priority {
	font-size: 11px;
	text-transform: uppercase;
	letter-spacing: 0.04em;
	padding: 1px 6px;
	border-radius: 999px;
	background: var(--violet-color-surface-card, rgba(127, 127, 127, 0.14));
	color: var(--violet-color-text-secondary, inherit);
}
.result-suggestion,
.result-empty,
.result-text {
	margin: 0;
}
.result-text {
	font-family: var(--violet-font-family-mono, ui-monospace, SFMono-Regular, monospace);
	white-space: pre-wrap;
	word-break: break-word;
}
`.trim();

/**
 * Escapes HTML script-data hazards (`<!--`, `<script`, `</script`) so inlined JS can never
 * enter the HTML parser's script double-escaped state or close the `<script>` tag early.
 */
function escapeInlineScript(code) {
	return code
		.replace(/<!--/g, '<\\!--')
		.replace(/<script/gi, '<\\script')
		.replace(/<\/script/gi, '<\\/script');
}

const rawResult = await build({
	configFile: false,
	logLevel: 'silent',
	resolve: { conditions: ['browser'] },
	build: {
		write: false,
		target: 'es2022',
		minify: true,
		cssCodeSplit: false,
		rolldownOptions: {
			input: entry,
			output: {
				format: 'es',
				codeSplitting: false,
			},
		},
	},
});

const outputs = Array.isArray(rawResult) ? rawResult : [rawResult];
const items = outputs.flatMap((output) => ('output' in output ? output.output : []));
const chunks = items.filter((item) => item.type === 'chunk');
const assets = items.filter((item) => item.type !== 'chunk');

if (chunks.length !== 1) {
	throw new Error(
		`Expected exactly 1 inlined JS chunk for ui://todo/result-view (connect-src 'none'), got ${chunks.length}`
	);
}
if (assets.length !== 0) {
	throw new Error(
		`Expected 0 external assets for ui://todo/result-view (connect-src 'none'), got ${assets.map((asset) => asset.fileName).join(', ')}`
	);
}

const jsCode = chunks[0].code;
const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Todo Result View</title>
<style>${baseCss}</style>
</head>
<body>
<main>
<violet-tool-result-card id="result-card" state="pending"></violet-tool-result-card>
</main>
<script type="module">${escapeInlineScript(jsCode)}</script>
</body>
</html>
`;

mkdirSync(dirname(outFile), { recursive: true });
writeFileSync(outFile, html, 'utf8');
