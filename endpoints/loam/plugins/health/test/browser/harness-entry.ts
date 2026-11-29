/// <reference types="vite/client" />
/**
 * @fileoverview Browser test harness that mounts `health-dashboard-main` inside a real
 * Loam theme (`light`, `dark`, `high-contrast`), registers kit elements as Loam's `kit.define`
 * does, and routes every UI command call through the app's real AFD handlers.
 */
import '@lushly-dev/loam-theme/loam-theme.css';
import { FASTElementDefinition } from '@lushly-dev/fast-element';
import type {
	AppCallContextV1,
	AppContextV1,
	AppStoreV1,
	CommandResult,
	KitElementNameV1,
	LoamClientV1,
	LoamSurfaceElementV1,
} from '@lushly-dev/loam-sdk';
import { failure } from '@lushly-dev/loam-sdk';
import healthApp from '../../src/native.js';

const LOADERS: Partial<Record<KitElementNameV1, () => Promise<unknown>>> = {
	'violet-badge': () => import('@lushly-dev/violet-elements/badge/define'),
	'violet-button': () => import('@lushly-dev/violet-elements/button/define'),
	'violet-checkbox': () => import('@lushly-dev/violet-elements/checkbox/define'),
	'violet-divider': () => import('@lushly-dev/violet-elements/divider/define'),
	'violet-empty-state': () => import('@lushly-dev/violet-elements/empty-state/define'),
	'violet-option': () => import('@lushly-dev/violet-elements/option/define'),
	'violet-select': () => import('@lushly-dev/violet-elements/select/define'),
	'violet-switch': () => import('@lushly-dev/violet-elements/switch/define'),
	'violet-text-area': () => import('@lushly-dev/violet-elements/text-area/define'),
	'violet-text-field': () => import('@lushly-dev/violet-elements/text-field/define'),
};

declare global {
	interface Window {
		__healthCalls: Array<{ name: string; input: unknown }>;
		__healthElement: HTMLElement | null;
	}
}

const params = new URLSearchParams(window.location.search);
const theme = params.get('theme') ?? 'light';
document.documentElement.setAttribute('data-loam-theme', theme);

const memoryStore = new Map<string, unknown>();
const store: AppStoreV1 = {
	async get<T>(key: string) {
		return memoryStore.get(key) as T | undefined;
	},
	async put(key: string, value: unknown) {
		memoryStore.set(key, structuredClone(value));
	},
	async delete(key: string) {
		memoryStore.delete(key);
	},
	async list(prefix = '') {
		const entries: Array<{ key: string; value: unknown }> = [];
		for (const [key, value] of memoryStore.entries()) {
			if (key.startsWith(prefix)) entries.push({ key, value: structuredClone(value) });
		}
		return entries;
	},
};

let tick = 1_700_000_000_000;
let seed = 42;
const nextRandom = () => {
	seed = (seed * 1664525 + 1013904223) >>> 0;
	return seed / 0x100000000;
};

window.__healthCalls = [];

const client: LoamClientV1 = {
	async call<T>(name: string, input?: unknown): Promise<CommandResult<T>> {
		window.__healthCalls.push({ name, input });
		const handler = healthApp.handlers[name];
		if (!handler) {
			return failure({
				code: 'COMMAND_NOT_FOUND',
				message: `Unknown command '${name}'.`,
				suggestion: 'Use one of the Health app commands.',
			}) as CommandResult<T>;
		}
		const callContext: AppCallContextV1 = {
			traceId: `trc_${window.__healthCalls.length}`,
			now: () => {
				tick += 1000;
				return tick;
			},
			random: nextRandom,
			store,
			config: {},
			client,
			scope: { workspace: 'personal' },
		};
		return (await handler(input as never, callContext)) as CommandResult<T>;
	},
};

const registry =
	typeof CustomElementRegistry === 'function' ? new CustomElementRegistry() : customElements;

const context: AppContextV1 = {
	instance: 'health',
	app: 'health',
	version: '0.1.0',
	config: {},
	client,
	registry,
	kit: {
		async define(names) {
			for (const name of names) {
				const loader = LOADERS[name];
				if (!loader) throw new Error(`Missing test kit loader for ${name}`);
				await loader();
				const ctor = customElements.get(name);
				const def = ctor && FASTElementDefinition.getByType(ctor);
				if (def && !registry.get(name)) def.define(registry);
			}
		},
	},
	overlays: {
		async toast() {
			return failure({
				code: 'NOT_IMPLEMENTED',
				message: 'Toast overlay is not wired in harness.',
				suggestion: 'Use inline status banners.',
			});
		},
		async modal() {
			return { overlayId: 'none', result: 'cancel', reason: 'user' };
		},
	},
};

async function mount(): Promise<void> {
	await healthApp.activate?.(context);
	const element = document.createElement('health-dashboard-main', {
		customElementRegistry: registry,
	} as ElementCreationOptions) as LoamSurfaceElementV1;
	element.context = context;
	element.scope = { workspace: 'personal' };
	const host = document.getElementById('host');
	host?.append(element);
	window.__healthElement = element;
	document.documentElement.setAttribute('data-ready', 'true');
}

void mount();
