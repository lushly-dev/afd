import { describe, expect, it } from 'vitest';
import { createMemoryDatabase } from '../db/memory.js';
import { ResolutionCache, withResolutionCache } from './resolution-cache.js';

describe('withResolutionCache', () => {
	it('keeps a store a host defines as a getter (#4459)', () => {
		const db = createMemoryDatabase();
		// A spread copies neither a class getter nor anything behind its private fields
		class HostContext {
			readonly #db = db;
			get db() {
				return this.#db;
			}
		}
		const scoped = withResolutionCache(new HostContext());
		expect(scoped.db).toBe(db);
		expect(scoped.resolutionCache).toBeInstanceOf(ResolutionCache);
		expect(scoped.resolutionCache.db).toBe(db);
	});
});
