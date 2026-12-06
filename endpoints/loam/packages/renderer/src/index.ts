/**
 * @fileoverview `@lushly-dev/loam-renderer`: the renderer protocol's types and limits, and the allow-list a worker view
 * is held to (phase 7 specification, section 4). No DOM: the kernel's `app-kit-list` and the SDK's author side import
 * this entry. The frame itself (`bootstrap.js`, `kit.js` and `index.html`) is built into `dist/sandbox/renderer/`,
 * which a host serves on its sandbox origin under `rendererFramePolicy` (3.2, 3.6).
 */

export {
	type AllowedTag,
	type AllowedValueType,
	RENDERER_ALLOW_LIST,
	type RendererAllowList,
} from './allow.js';
export {
	type EventPayload,
	HOST_CONTEXT_MESSAGE,
	type HostContextUpdate,
	type NodeId,
	RENDERER_LIMITS,
	type RefusalReason,
	type RefusedBatch,
	type RendererHostContext,
	type RendererMessage,
	type TreeBatch,
	type TreeOperation,
	WORKER_HANDLERS_MESSAGE,
	WORKER_VIEW_MESSAGE,
	type WorkerHandlersHandoff,
	type WorkerHandlersStart,
	type WorkerViewHandoff,
	type WorkerViewStart,
} from './protocol.js';
