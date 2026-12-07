/**
 * A worker view's broker (phase 7 specification, 3.3, 3.6): the one the frame was configured with, from the surface
 * that opened the view, so a read-only embed's or a person's binding holds for a worker view too. P7-A4, step 6's review.
 */

import type { WorkerViewBroker } from '@lushly-dev/loam-kernel';
import { describe, expect, it, vi } from 'vitest';
import type { LoamViewFrame, ViewFrameOptions } from './view-frame.js';
import { startWorkerView } from './worker-view.js';

describe("a worker view's broker (3.3, 3.6)", () => {
	it("P7-A4: reads through the configured surface's worker broker, never a new surface of the port", async () => {
		const frame = {
			ownerDocument: { styleSheets: [], defaultView: undefined },
			isConnected: true,
			state: 'loading',
			failure: undefined,
		} as unknown as LoamViewFrame;
		const given: WorkerViewBroker = {
			sandboxOrigin: 'https://sandbox.test',
			code: vi.fn(async () => {
				throw { code: 'VIEW_RESOURCE_UNAVAILABLE', message: 'No', suggestion: 'Again' };
			}),
			call: vi.fn(),
			log: vi.fn(),
		};
		const unbound: WorkerViewBroker = { ...given, code: vi.fn(async () => '') };
		const surface = vi.fn(() => ({ view: undefined, worker: unbound }));
		const settled = vi.fn();
		const stop = startWorkerView(frame, {
			port: { surface },
			scope: { workspace: 'personal' },
			worker: given,
			resource: 'ui://probe/view',
			heading: 'Probe',
			theme: () => 'dark',
			onSettled: settled,
		} as unknown as ViewFrameOptions);
		await vi.waitFor(() => expect(settled).toHaveBeenCalledWith(true));
		expect(given.code).toHaveBeenCalledWith('ui://probe/view');
		expect(surface).not.toHaveBeenCalled();
		expect(unbound.code).not.toHaveBeenCalled();
		expect(frame.state).toBe('failed');
		stop();
	});
});
