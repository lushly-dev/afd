/**
 * Phase 7 spike 0a (throwaway): the renderer alone, wired to a worker as the frame wires it, for its size. The kit's
 * elements are measured apart (`p7-kit`), since the shell already ships them and a frame might share their chunk.
 */
import { createRenderer } from '../spike/remote/renderer';

export function mount(worker: Worker, root: Element): void {
	const renderer = createRenderer(root, (message) => worker.postMessage(message));
	worker.onmessage = ({ data }) => {
		if (data && Array.isArray(data.ops)) {
			const refused = renderer.apply(data.ops);
			if (refused.length > 0) worker.postMessage({ refused });
		}
	};
}
