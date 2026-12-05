/**
 * Phase 7 spike 0a (throwaway): the worker-side remote-DOM API as one script, `remote.js` on the outside-view path,
 * which the frame's `blob:` worker loads by `importScripts` before the author's code. It sets `self.loamRemote`.
 */
import { h, RemoteElement, RemoteText, refused, root } from '../spike/remote/worker-api';

(self as unknown as { loamRemote: unknown }).loamRemote = {
	h,
	root,
	refused,
	RemoteElement,
	RemoteText,
};
