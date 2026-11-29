import { describe, expect, it } from 'vitest';
import { readAppDetail, readMountedViews, readPendingConfirmations } from './capabilities.js';

describe('console capabilities, mounted views, and pending confirmations (P5-B8)', () => {
	it('reads app-get metadata including grants, contexts, skills, and specialists', () => {
		const detail = readAppDetail({
			title: 'Violet',
			kind: 'mounted',
			version: '0.3.0',
			trust: 'external',
			trustLine: 'External: its results are labeled untrusted',
			state: 'ready',
			grants: [
				{ name: 'store', required: true, served: true, reason: 'Persist local state' },
				{ name: 'events', required: false, served: false, reason: 'Read activity' },
			],
			contexts: ['design-tokens'],
			skills: ['token-audit'],
			specialists: [
				{
					id: 'triage',
					qualifiedId: 'health/triage',
					title: 'Health Triage',
					description: 'Inspect reports',
					tools: ['health-report-list', 'health-verdict-get'],
					budget: { calls: 8, rounds: 4, seconds: 30 },
				},
			],
			notices: [{ code: 'D55', message: 'Shared credentials' }],
		});
		expect(detail).not.toBeNull();
		expect(detail?.grants).toHaveLength(2);
		expect(detail?.contexts).toEqual(['design-tokens']);
		expect(detail?.skills).toEqual(['token-audit']);
		expect(detail?.specialists).toEqual([
			{
				id: 'triage',
				qualifiedId: 'health/triage',
				title: 'Health Triage',
				description: 'Inspect reports',
				tools: ['health-report-list', 'health-verdict-get'],
				budgetSummary: '8 calls, 4 rounds, 30s',
			},
		]);
	});

	it('reads only valid ui:// mounted views', () => {
		expect(
			readMountedViews([
				{ uri: 'ui://probe/thread', mimeType: 'text/html;profile=mcp-app' },
				{ uri: 'https://evil.example/x', mimeType: 'text/html' },
				{ uri: 'ui://probe/other' },
			])
		).toEqual([
			{ uri: 'ui://probe/thread', mimeType: 'text/html;profile=mcp-app' },
			{ uri: 'ui://probe/other' },
		]);
	});

	it('filters pending confirmations to the active instance', () => {
		const rows = [
			{
				id: 'ntf_aaaaaaaaaaaaaaaa',
				kind: 'confirmation',
				source: 'agent:copilot',
				title: 'Create node',
				scope: { workspace: 'personal', project: 'prj_1' },
				confirmation: {
					state: 'pending',
					command: 'violet-node-create',
					caller: 'agent:copilot',
					title: 'Create node',
				},
			},
			{
				id: 'ntf_bbbbbbbbbbbbbbbb',
				kind: 'confirmation',
				source: 'violet',
				title: 'Already confirmed',
				scope: { workspace: 'personal' },
				confirmation: {
					state: 'confirmed',
					command: 'violet-node-create',
					caller: 'violet',
					title: 'Create node',
				},
			},
			{
				id: 'ntf_cccccccccccccccc',
				kind: 'confirmation',
				source: 'other',
				title: 'Other app',
				scope: { workspace: 'personal' },
				confirmation: {
					state: 'pending',
					command: 'other-delete',
					caller: 'other',
					title: 'Delete',
				},
			},
		];
		const matched = readPendingConfirmations(rows, 'violet', new Set(['violet-node-create']));
		expect(matched).toEqual([
			{
				id: 'ntf_aaaaaaaaaaaaaaaa',
				title: 'Create node',
				command: 'violet-node-create',
				scope: { workspace: 'personal', project: 'prj_1' },
			},
		]);
	});
});
