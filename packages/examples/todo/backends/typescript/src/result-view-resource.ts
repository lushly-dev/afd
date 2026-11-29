/**
 * @fileoverview Serves the todo example's MCP Apps `ui://todo/result-view` resource.
 *
 * The HTML document is built into `dist/result-view.html` by `scripts/build-result-view.mjs`
 * with FAST-AF, the Violet runtime theme and `<violet-tool-result-card>` inlined so it renders
 * under MCP Apps' default CSP (`connect-src 'none'`).
 */

import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { MCP_APP_MIME_TYPE, type ResourceEntry } from '@lushly-dev/afd-server';
import { TODO_RESULT_VIEW_URI } from './result-view-uri.js';

export { TODO_RESULT_VIEW_URI };

const RESULT_VIEW_HTML_PATH = fileURLToPath(new URL('../dist/result-view.html', import.meta.url));

/** Reads the built single-file MCP Apps HTML document from `dist/result-view.html`. */
export function loadTodoResultViewHtml(): string {
	if (!existsSync(RESULT_VIEW_HTML_PATH)) {
		throw new Error(
			`Missing built MCP Apps result view at ${RESULT_VIEW_HTML_PATH}. Run "pnpm --filter @afd/example-todo-ts build" first.`
		);
	}
	return readFileSync(RESULT_VIEW_HTML_PATH, 'utf8');
}

/** Static `ResourceEntry` for `createMcpServer`'s / `createMcpHandler`'s `resources` option. */
export function createTodoResultViewResource(): ResourceEntry {
	return {
		uri: TODO_RESULT_VIEW_URI,
		name: 'todo-result-view',
		title: 'Todo list result view',
		description:
			'Inlined MCP Apps view rendering todo-list CommandResults with Violet tool-result-card.',
		mimeType: MCP_APP_MIME_TYPE,
		content: loadTodoResultViewHtml(),
	};
}
