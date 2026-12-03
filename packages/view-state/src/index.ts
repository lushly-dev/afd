/**
 * @lushly-dev/afd-view-state — UI view state management via AFD commands.
 *
 * @example
 * ```ts
 * import { ViewStateRegistry } from '@lushly-dev/afd-view-state';
 * import { createViewStateCommands } from '@lushly-dev/afd-view-state/commands';
 *
 * const registry = new ViewStateRegistry();
 * registry.register('panel', { get: () => ({ open: true }), set: (s) => {} });
 *
 * const commands = createViewStateCommands(registry, { expose: { mcp: true } });
 * ```
 *
 * @module @lushly-dev/afd-view-state
 */

// Registry and element binder
export { type BindViewStateOptions, bindViewState } from './bind.js';
export type { BindableElement, BindableEvent } from './element-binding.js';
export { ViewStateRegistry } from './registry.js';
// Types
export type {
	PersistedViewState,
	ViewStateEntry,
	ViewStateFlushResult,
	ViewStateHandler,
	ViewStateRegistryOptions,
} from './types.js';
