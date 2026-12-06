/**
 * @fileoverview `@lushly-dev/loam-cli/frame-policy`: the copilot frame's header policy (phase 5 specification,
 * 3.2) and the renderer frame's (phase 7 specification, 3.2), which live in `@lushly-dev/loam-deployment/frame-policy` (#1780). This subpath keeps its names.
 */

export {
	COPILOT_FRAME_PATH,
	copilotFramePolicy,
	isCopilotFramePath,
	isRendererFramePath,
	RENDERER_FRAME_PATH,
	rendererFramePolicy,
} from '@lushly-dev/loam-deployment/frame-policy';
