/**
 * P7-A3's bundle half (phase 7 specification, 3.5, T3), on the built frame (`pnpm -F @lushly-dev/loam-renderer build`
 * first): the bootstrap and the kit hold no WebRTC name and nothing that evaluates a string or imports at run time,
 * as P5-A2 asserts of the copilot's bootstrap; and the frame's page loads the two classic scripts in 3.2's order.
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const FRAME = new URL('../dist/sandbox/renderer/', import.meta.url);
const read = (name: string) => readFileSync(new URL(name, FRAME), 'utf8');

describe('P7-A3: the frame’s scripts hold no way out (3.5)', () => {
	it('P7-A3: bootstrap.js and kit.js hold none of RTCPeerConnection, RTCDataChannel, RTCRtpScriptTransform, createDataChannel, eval(, new Function or import(', () => {
		for (const name of ['bootstrap.js', 'kit.js']) {
			const code = read(name);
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
				expect(code.includes(word), `${name} holds ${word}`).toBe(false);
		}
	});

	it('P7-A3: index.html loads bootstrap.js then kit.js, as classic scripts, and nothing else', () => {
		const page = read('index.html');
		expect([...page.matchAll(/<script\b[^>]*>/gi)].map(([tag]) => tag)).toEqual([
			'<script src="bootstrap.js">',
			'<script src="kit.js">',
		]);
		expect(page).not.toMatch(/type="module"|<link|<style|<img|<iframe/i);
	});
});
