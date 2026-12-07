/**
 * P7-A5's bundle input (phase 7 specification, 5.3), on the built package (`pnpm -F @lushly-dev/loam-sdk build`
 * first): `@lushly-dev/loam-sdk/remote-bundle` is the remote entry as one classic script, the shell's own copy that
 * `app-check` prepends to a draft's bundles. It imports and exports nothing, holds none of 3.5's names, and run in a
 * worker's scope it defines `loamRemote` with the remote entry's exports, listening for the frame's start.
 */

import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import * as remoteEntry from './remote.js';

const bundle = (await import(new URL('../dist/remote-bundle.js', import.meta.url).href)) as {
	REMOTE_ENTRY_GLOBAL: string;
	REMOTE_ENTRY_VERSION: string;
	REMOTE_ENTRY_SOURCE: string;
	REMOTE_ENTRY_EXPORTS: readonly string[];
};

describe('P7-A5: the remote entry as one classic script (5.3)', () => {
	it('P7-A5: imports and exports nothing and holds no WebRTC name or way to evaluate a string or import', () => {
		const source = bundle.REMOTE_ENTRY_SOURCE;
		expect(source.startsWith(`var ${bundle.REMOTE_ENTRY_GLOBAL}=`)).toBe(true);
		expect(source).not.toMatch(/(^|[;}\s])(import|export)[\s{*]/);
		for (const word of [
			'RTCPeerConnection',
			'RTCDataChannel',
			'RTCRtpScriptTransform',
			'createDataChannel',
			'eval(',
			'new Function',
			'import(',
			'importScripts',
		])
			expect(source.includes(word), word).toBe(false);
	});

	it('P7-A5: its version is the package’s with a digest of the script', () => {
		expect(bundle.REMOTE_ENTRY_VERSION).toMatch(/^\d+\.\d+\.\d+\+[0-9a-f]{16}$/);
	});

	it('P7-A5: run in a worker’s scope, it defines the remote entry’s exports and listens for the start', () => {
		const listeners: string[] = [];
		const scope = {
			addEventListener: (type: string) => listeners.push(type),
			removeEventListener: () => undefined,
			console: {} as Record<string, unknown>,
		};
		const defined = runInNewContext(`${bundle.REMOTE_ENTRY_SOURCE};${bundle.REMOTE_ENTRY_GLOBAL}`, {
			...scope,
			globalThis: scope,
			self: scope,
			setTimeout,
			clearTimeout,
		}) as Record<string, unknown>;
		const names = Object.keys(remoteEntry).sort();
		expect(Object.keys(defined).sort()).toEqual(names);
		expect(bundle.REMOTE_ENTRY_EXPORTS).toEqual(names);
		for (const name of names)
			expect(typeof defined[name], name).toBe(
				typeof (remoteEntry as Record<string, unknown>)[name]
			);
		expect(listeners).toEqual(['message']);
		expect(typeof scope.console.info).toBe('function');
	});
});
