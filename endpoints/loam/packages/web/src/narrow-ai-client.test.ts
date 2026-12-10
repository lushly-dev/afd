import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
	narrowAiActivityRecords,
	narrowAiApprovalSchema,
	narrowAiByok,
	narrowAiClient,
	narrowAiInterruptResume,
	narrowAiInterruptSerialization,
	narrowAiSchemaConverter,
	narrowAiSubagentWire,
	narrowClientPersistor,
	narrowConnectionAdapters,
	narrowFastJsonPatch,
	narrowInterruptManager,
} from '../scripts/narrow-ai-client.mjs';

const chromeNodeModules = fileURLToPath(new URL('../../chrome/node_modules', import.meta.url));
const aiClientRoot = realpathSync(join(chromeNodeModules, '@tanstack/ai-client'));
const aiClientDist = join(aiClientRoot, 'dist/esm');
const aiPkgRoot = realpathSync(join(aiClientRoot, '../ai'));
const aiPkgDir = join(aiPkgRoot, 'dist/esm');
const fastJsonPatchDir = dirname(
	createRequire(join(aiPkgRoot, 'package.json')).resolve('fast-json-patch/package.json')
);

describe('narrowing @tanstack/ai-client for Loam web copilot-panel', () => {
	it('replaces InterruptManager with an idle, fail-closed stub', async () => {
		const source = await readFile(join(aiClientDist, 'interrupt-manager.js'), 'utf8');
		const narrowed = narrowInterruptManager(source);
		expect(narrowed).toContain('export class InterruptManager');
		expect(narrowed).toContain('interruptErrors: EMPTY');
		expect(() => narrowInterruptManager('export const x = 1;')).toThrow(
			/interrupt-manager\.js changed/
		);
	});

	it('replaces ChatPersistor with a fail-closed stub', async () => {
		const source = await readFile(join(aiClientDist, 'client-persistor.js'), 'utf8');
		expect(narrowClientPersistor(source)).toContain('ChatPersistor is disabled');
		expect(() => narrowClientPersistor('export {}')).toThrow(/client-persistor\.js changed/);
	});

	it('keeps SubscribeConnectionAdapter in normalizeConnectionAdapter and stubs HTTP adapters', async () => {
		const source = await readFile(join(aiClientDist, 'connection-adapters.js'), 'utf8');
		const narrowed = narrowConnectionAdapters(source);
		expect(narrowed).toContain('export function normalizeConnectionAdapter');
		expect(narrowed).toContain('export function getChunkRunId');
		expect(narrowed).toContain('only SubscribeConnectionAdapter is enabled');
		expect(() => narrowConnectionAdapters('export {}')).toThrow(/connection-adapters\.js changed/);
	});

	it('stubs unused @tanstack/ai interrupt, approval, schema, activity, subagent, byok, and patch modules', async () => {
		const ir = await readFile(join(aiPkgDir, 'interrupt-resume.js'), 'utf8');
		expect(narrowAiInterruptResume(ir)).toContain('INTERRUPT_BINDING_METADATA_KEY');
		expect(() => narrowAiInterruptResume('export {}')).toThrow(/interrupt-resume\.js changed/);

		const is = await readFile(join(aiPkgDir, 'interrupt-serialization.js'), 'utf8');
		expect(narrowAiInterruptSerialization(is)).toContain('canonicalInterruptJson');
		expect(() => narrowAiInterruptSerialization('export {}')).toThrow(
			/interrupt-serialization\.js changed/
		);

		const as = await readFile(join(aiPkgDir, 'activities/chat/tools/approval-schema.js'), 'utf8');
		expect(narrowAiApprovalSchema(as)).toContain('normalizeApprovalSchema');
		expect(() => narrowAiApprovalSchema('export {}')).toThrow(/approval-schema\.js changed/);

		const sc = await readFile(join(aiPkgDir, 'activities/chat/tools/schema-converter.js'), 'utf8');
		expect(narrowAiSchemaConverter(sc)).toContain('StandardSchemaValidationError');
		expect(() => narrowAiSchemaConverter('export {}')).toThrow(/schema-converter\.js changed/);

		const ar = await readFile(join(aiPkgDir, 'activities/chat/activity-records.js'), 'utf8');
		const narrowedAr = narrowAiActivityRecords(ar);
		expect(narrowedAr).toContain('interleaveActivityRecords');
		expect(() => narrowAiActivityRecords('export {}')).toThrow(/activity-records\.js changed/);
		const realAr = (await import(
			pathToFileURL(join(aiPkgDir, 'activities/chat/activity-records.js')).href
		)) as { peelInboundActivities(messages: unknown[]): unknown };
		const stubAr = (await import(
			`data:text/javascript;charset=utf-8,${encodeURIComponent(narrowedAr)}`
		)) as { peelInboundActivities(messages: unknown[]): unknown };
		expect(stubAr.peelInboundActivities([])).toEqual(realAr.peelInboundActivities([]));

		const sw = await readFile(join(aiPkgDir, 'utilities/subagent-wire.js'), 'utf8');
		const narrowedSw = narrowAiSubagentWire(sw);
		expect(narrowedSw).toContain('SUBAGENT_INPUT_KEY');
		expect(() => narrowAiSubagentWire('export {}')).toThrow(/subagent-wire\.js changed/);
		const realSw = (await import(
			pathToFileURL(join(aiPkgDir, 'utilities/subagent-wire.js')).href
		)) as { splitSubagentWire(messages: unknown[]): unknown };
		const stubSw = (await import(
			`data:text/javascript;charset=utf-8,${encodeURIComponent(narrowedSw)}`
		)) as { splitSubagentWire(messages: unknown[]): unknown };
		expect(stubSw.splitSubagentWire([])).toEqual(realSw.splitSubagentWire([]));

		const bc = await readFile(join(aiClientDist, 'byok/client.js'), 'utf8');
		expect(narrowAiByok(bc, 'byok/client.js')).toContain('byokFallbackProviderId');
		const br = await readFile(join(aiClientDist, 'byok/resolve.js'), 'utf8');
		expect(narrowAiByok(br, 'byok/resolve.js')).toContain('prepareResolvedByokHeaders');

		const jp = await readFile(join(fastJsonPatchDir, 'index.mjs'), 'utf8');
		expect(narrowFastJsonPatch(jp)).toContain('ACTIVITY_DELTA JSON Patch is disabled');
		expect(() => narrowFastJsonPatch('export {}')).toThrow(/fast-json-patch index\.mjs changed/);
	});

	it('extracts SUBAGENT_INPUT_KEY verbatim from @tanstack/ai subagent-wire.js', async () => {
		const sw = await readFile(join(aiPkgDir, 'utilities/subagent-wire.js'), 'utf8');
		const narrowedSw = narrowAiSubagentWire(sw);
		const realSw = (await import(
			pathToFileURL(join(aiPkgDir, 'utilities/subagent-wire.js')).href
		)) as { SUBAGENT_INPUT_KEY: string };
		const stubSw = (await import(
			`data:text/javascript;charset=utf-8,${encodeURIComponent(narrowedSw)}`
		)) as { SUBAGENT_INPUT_KEY: string };
		expect(stubSw.SUBAGENT_INPUT_KEY).toBe(realSw.SUBAGENT_INPUT_KEY);
	});

	it('leaves unrelated files untouched', () => {
		const plugin = narrowAiClient() as { transform(code: string, id: string): unknown };
		expect(plugin.transform('export const x = 1;', '/x/panel.ts')).toBeNull();
	});
});
