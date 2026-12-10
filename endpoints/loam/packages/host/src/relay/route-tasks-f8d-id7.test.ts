/**
 * @fileoverview Regression test for Mail F8d finding ID 7: `decideTaskAccess` shares exposure and
 * scope logic with `decideToolCall` and consistently enforces the archived-project rule for mutations.
 */

import type { InstanceCatalogV1, MembershipV1, ProjectV1 } from '@lushly-dev/loam-kernel/mounted';
import type { ProjectionAppV1 } from '@lushly-dev/loam-manifest';
import { describe, expect, it } from 'vitest';
import { type DecideContext, decideTaskAccess } from './decide.js';
import { isRefusal } from './refusals.js';

const ARCHIVED_PROJECT: ProjectV1 = {
	id: 'prj_arch0000',
	workspace: 'acme',
	slug: 'archive',
	name: 'Archive',
	icon: 'folder',
	status: 'archived',
	access: { mode: 'workspace' },
	memberEpoch: 0,
	createdAt: 0,
	updatedAt: 0,
	createdBy: 'usr_ada',
	updatedBy: 'usr_ada',
};

const MEMBERSHIP: MembershipV1 = {
	mode: 'provider',
	members: new Map([['usr_ada', 'owner']]),
	digest: 'test-digest',
};

const ENTRY = {
	instance: 'work',
	app: 'work',
	package: 'apps/work/',
	order: 1,
	transport: 'http',
	prefix: 'work',
	route: 'mounts/work/mcp',
	tasks: true,
	expose: { palette: true, agent: true },
} as unknown as ProjectionAppV1;

const CATALOG: InstanceCatalogV1 = {
	protocolVersion: '2026-07-28',
	toolStrategy: 'hybrid',
	commands: [
		{
			name: 'work-rebuild',
			tool: 'work-rebuild',
			title: 'Rebuild',
			description: 'Mutating rebuild task',
			mutation: true,
			destructive: false,
			task: 'optional',
			firstClass: true,
			expose: { palette: true, agent: true },
			inputSchema: { type: 'object', properties: {} },
		},
		{
			name: 'work-report',
			tool: 'work-report',
			title: 'Report',
			description: 'Read-only report task',
			mutation: false,
			destructive: false,
			task: 'optional',
			firstClass: true,
			expose: { palette: true, agent: true },
			inputSchema: { type: 'object', properties: {} },
		},
	],
	warnings: [],
};

describe('Mail F8d ID 7: archived-project parity in decideTaskAccess', () => {
	it('refuses a mutating task in an archived project with PROJECT_ARCHIVED while allowing a read-only task', () => {
		const context: DecideContext = {
			workspace: 'acme',
			entry: ENTRY,
			person: 'usr_ada',
			membership: MEMBERSHIP,
			projects: [ARCHIVED_PROJECT],
			catalog: CATALOG,
			calleeScopeLevels: ['workspace', 'project'],
		};

		const mutationDecision = decideTaskAccess(
			{ command: 'work-rebuild', scope: { workspace: 'acme', project: ARCHIVED_PROJECT.id } },
			context
		);
		expect(isRefusal(mutationDecision)).toBe(true);
		if (isRefusal(mutationDecision)) {
			expect(mutationDecision.code).toBe('PROJECT_ARCHIVED');
		}

		const readDecision = decideTaskAccess(
			{ command: 'work-report', scope: { workspace: 'acme', project: ARCHIVED_PROJECT.id } },
			context
		);
		expect(isRefusal(readDecision)).toBe(false);
	});
});
