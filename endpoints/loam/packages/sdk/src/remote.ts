/**
 * @fileoverview `@lushly-dev/loam-sdk/remote` (phase 7 specification, 4.7): what a worker app imports, in its view
 * bundle or its handlers bundle. Importing it listens on the worker's own scope for the frame's start (3.3, 3.4) and
 * sends the console to the app port; nothing else runs until the app calls `connectWorkerView` or
 * `serveWorkerHandlers`. The runtime is `remote-runtime.ts`, made over a scope a test can give it.
 */

import { createRemote, type WorkerScopeV1 } from './remote-runtime.js';

export type {
	WorkerAttributeValueV1,
	WorkerCallContextV1,
	WorkerChildV1,
	WorkerContextV1,
	WorkerDocumentsV1,
	WorkerElementV1,
	WorkerEventPayloadV1,
	WorkerEventsV1,
	WorkerHandlersV1,
	WorkerHandlerV1,
	WorkerHostContextV1,
	WorkerStoreV1,
} from './remote-runtime.js';
export { REMOTE_LIMITS } from './remote-runtime.js';

const remote = createRemote(globalThis as unknown as WorkerScopeV1);

/** Calls `onReady` with the view's root once the frame starts the worker (3.3). */
export const connectWorkerView = remote.connectWorkerView;
/** Makes an element of the kit (4.2): `h('violet-button', { variant: 'primary' }, 'Add')`. */
export const h = remote.h;
/** The view's client (3.3): commands of this app and the shell commands a view may call. */
export const client = remote.client;
/** The host context (4.6): the theme and the tokens, and each change. */
export const context = remote.context;
/** Serves the app's handlers, named without its domain (3.4, 4.7, D205). */
export const serveWorkerHandlers = remote.serveWorkerHandlers;
