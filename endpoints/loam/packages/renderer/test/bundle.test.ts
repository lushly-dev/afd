/**
 * P7-A3's bundle half (phase 7 specification, 3.5, T3), on the built frame (`pnpm -F @lushly-dev/loam-renderer build`
 * first): the bootstrap, the kit and the handler frame's script hold no WebRTC name and nothing that evaluates a string
 * or imports at run time, as P5-A2 asserts of the copilot's bootstrap; the frame's page loads the two classic scripts
 * in 3.2's order; and the handler frame's page (3.4) loads its one script and neither the renderer nor the kit.
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const FRAME = new URL('../dist/sandbox/renderer/', import.meta.url);
const read = (name: string) => readFileSync(new URL(name, FRAME), 'utf8');

describe('P7-A3: the frame’s scripts hold no way out (3.5)', () => {
	it('P7-A3: bootstrap.js, kit.js and handlers.js hold none of RTCPeerConnection, RTCDataChannel, RTCRtpScriptTransform, createDataChannel, eval(, new Function or import(', () => {
		for (const name of ['bootstrap.js', 'kit.js', 'handlers.js']) {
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

	it('P7-A3: handlers.html, the handler worker’s frame (3.4), loads handlers.js alone, as a classic script', () => {
		const page = read('handlers.html');
		expect([...page.matchAll(/<script\b[^>]*>/gi)].map(([tag]) => tag)).toEqual([
			'<script src="handlers.js">',
		]);
		expect(page).not.toMatch(/type="module"|<link|<style|<img|<iframe|bootstrap|kit\.js/i);
		// It starts a worker from the bundle and passes the app port alone: no tree port, no renderer.
		const code = read('handlers.js');
		expect(code).toContain('loam.worker-handlers');
		expect(code).not.toContain('MessageChannel');
	});
});
