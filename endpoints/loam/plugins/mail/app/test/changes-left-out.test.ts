/**
 * What was left out is said, even when nothing chosen can be sent (the F7c reviews' N6).
 */

import { describe, expect, it } from 'vitest';
import { Changes } from '../src/changes.js';
import { scripted } from './scripted.js';

describe('left out', () => {
	it('says what was left out when nothing chosen can be sent', async () => {
		const { client, calls } = scripted({});
		const changes = new Changes(client);
		await changes.perform({ kind: 'archive' }, [{ account: null, message: 9 }]);
		expect(calls).toEqual([]);
		expect(changes.outcomes.map((each) => each.text)).toEqual([
			'1 message no mailbox shows now was left out',
		]);
	});
});
