/**
 * @fileoverview Entry point for the todo example's `ui://todo/result-view` MCP Apps view.
 *
 * Bundles FAST-AF, the Violet runtime theme and `<violet-tool-result-card>` into one inlined HTML
 * document and speaks the MCP Apps `postMessage` JSON-RPC bridge (`ui/initialize`,
 * `ui/notifications/initialized`, `ui/notifications/host-context-changed`,
 * `ui/notifications/tool-input` and `ui/notifications/tool-result`).
 */

import '@lushly-dev/violet-elements/tool-result-card/define';
import {
	applyVioletThemePreset,
	installVioletTheme,
	isVioletThemePreset,
	loadVioletBuiltInTheme,
} from '@lushly-dev/violet-elements/theme-runtime';
import type { VioletToolResultCard } from '@lushly-dev/violet-elements/tool-result-card';
import {
	extractCommandResult,
	formatToolInputSummary,
	MCP_APPS_PROTOCOL_VERSION,
	mapCommandResultToCardModel,
	type ResultCardModel,
} from './bridge.ts';

interface JsonRpcMessage {
	jsonrpc?: unknown;
	id?: string | number | null;
	method?: unknown;
	params?: unknown;
	result?: unknown;
	error?: unknown;
}

const INIT_REQUEST_ID = 1;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function postToHost(message: Record<string, unknown>): void {
	if (window.parent && window.parent !== window) {
		window.parent.postMessage(message, '*');
	}
}

function applyHostTheme(theme: unknown): void {
	if (typeof theme === 'string' && isVioletThemePreset(theme)) {
		applyVioletThemePreset(document, theme);
	}
}

function renderCardPending(card: VioletToolResultCard, summaryText: string): void {
	card.state = 'pending';
	card.expanded = false;
	const summary = document.createElement('span');
	summary.slot = 'summary';
	summary.textContent = summaryText;
	card.replaceChildren(summary);
}

function renderCardExecuting(card: VioletToolResultCard, summaryText: string): void {
	card.state = 'executing';
	card.expanded = false;
	const summary = document.createElement('span');
	summary.slot = 'summary';
	summary.textContent = summaryText;
	card.replaceChildren(summary);
}

function renderCardModel(card: VioletToolResultCard, model: ResultCardModel): void {
	card.state = model.state;
	card.expanded = true;

	const nodes: Node[] = [];

	const summary = document.createElement('span');
	summary.slot = 'summary';
	summary.textContent = model.summary;
	nodes.push(summary);

	if (model.todos) {
		const list = document.createElement('ul');
		list.className = 'todo-list';
		for (const todo of model.todos) {
			const item = document.createElement('li');
			item.className = 'todo-item';
			if (todo.completed === true) {
				item.dataset.completed = 'true';
			}

			const status = document.createElement('span');
			status.className = 'todo-status';
			status.textContent = todo.completed === true ? '[x]' : '[ ]';

			const title = document.createElement('span');
			title.className = 'todo-title';
			title.textContent = typeof todo.title === 'string' ? todo.title : '(untitled)';

			item.append(status, title);

			if (typeof todo.priority === 'string' && todo.priority.length > 0) {
				const priority = document.createElement('span');
				priority.className = 'todo-priority';
				priority.dataset.priority = todo.priority;
				priority.textContent = todo.priority;
				item.append(priority);
			}
			list.append(item);
		}
		nodes.push(list);
	} else if (model.suggestion) {
		const suggestion = document.createElement('p');
		suggestion.className = 'result-suggestion';
		suggestion.textContent = `Suggestion: ${model.suggestion}`;
		nodes.push(suggestion);
	} else if (model.emptyMessage) {
		const empty = document.createElement('p');
		empty.className = 'result-empty';
		empty.textContent = model.emptyMessage;
		nodes.push(empty);
	} else if (model.bodyText) {
		const pre = document.createElement('pre');
		pre.className = 'result-text';
		pre.textContent = model.bodyText;
		nodes.push(pre);
	}

	if (model.footer) {
		const footer = document.createElement('span');
		footer.slot = 'footer';
		footer.textContent = model.footer;
		nodes.push(footer);
	}

	card.replaceChildren(...nodes);
}

function reportSize(): void {
	const rect = document.documentElement.getBoundingClientRect();
	const height = Math.ceil(Math.max(document.body.scrollHeight, rect.height));
	const width = Math.ceil(rect.width);
	postToHost({
		jsonrpc: '2.0',
		method: 'ui/notifications/size-changed',
		params: { width, height },
	});
}

function boot(): void {
	installVioletTheme(document);
	const prefersDark =
		typeof window.matchMedia === 'function' &&
		window.matchMedia('(prefers-color-scheme: dark)').matches;
	applyVioletThemePreset(document, prefersDark ? 'dark' : 'light');
	void loadVioletBuiltInTheme().catch(() => {
		// Logged by violet-elements' theme runtime; components retain literal fallbacks.
	});

	const card = document.getElementById('result-card') as VioletToolResultCard | null;
	if (!card) return;

	renderCardPending(card, 'Waiting for todo-list result…');

	let initializedSent = false;

	const reportSizeWhenReady = (): void => {
		if (initializedSent) {
			reportSize();
		}
	};

	window.addEventListener('message', (event: MessageEvent) => {
		if (window.parent && window.parent !== window && event.source !== window.parent) {
			return;
		}
		const message = event.data as JsonRpcMessage | null;
		if (!isRecord(message) || message.jsonrpc !== '2.0') {
			return;
		}

		// Response to guest's `ui/initialize` request.
		if (message.id === INIT_REQUEST_ID && 'result' in message) {
			const initResult = isRecord(message.result) ? message.result : {};
			const hostContext = isRecord(initResult.hostContext) ? initResult.hostContext : {};
			applyHostTheme(hostContext.theme);
			if (!initializedSent) {
				initializedSent = true;
				postToHost({
					jsonrpc: '2.0',
					method: 'ui/notifications/initialized',
					params: {},
				});
			}
			reportSizeWhenReady();
			return;
		}

		const method = typeof message.method === 'string' ? message.method : '';
		if (!method) return;

		if (method === 'ui/notifications/host-context-changed') {
			const params = isRecord(message.params) ? message.params : {};
			applyHostTheme(params.theme);
			return;
		}

		if (method === 'ui/notifications/tool-input') {
			const params = isRecord(message.params) ? message.params : {};
			renderCardExecuting(card, formatToolInputSummary(params.arguments));
			reportSizeWhenReady();
			return;
		}

		if (method === 'ui/notifications/tool-result') {
			const commandResult = extractCommandResult(message.params);
			renderCardModel(card, mapCommandResultToCardModel(commandResult));
			reportSizeWhenReady();
			return;
		}

		if (method === 'ui/notifications/tool-cancelled') {
			const params = isRecord(message.params) ? message.params : {};
			const reason =
				typeof params.reason === 'string' && params.reason.trim().length > 0
					? params.reason.trim()
					: 'The tool call was cancelled.';
			renderCardModel(card, {
				state: 'output-error',
				summary: 'Cancelled',
				bodyText: reason,
			});
			reportSizeWhenReady();
			return;
		}

		if ((method === 'ping' || method === 'ui/resource-teardown') && message.id !== undefined) {
			postToHost({
				jsonrpc: '2.0',
				id: message.id,
				result: {},
			});
		}
	});

	if (typeof ResizeObserver === 'function') {
		const observer = new ResizeObserver(() => reportSizeWhenReady());
		observer.observe(document.body);
	}

	postToHost({
		jsonrpc: '2.0',
		id: INIT_REQUEST_ID,
		method: 'ui/initialize',
		params: {
			appInfo: { name: 'afd-todo-result-view', version: '1.0.0' },
			appCapabilities: {},
			protocolVersion: MCP_APPS_PROTOCOL_VERSION,
		},
	});
}

boot();
