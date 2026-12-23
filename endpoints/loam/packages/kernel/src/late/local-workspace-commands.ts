import type { ZodCommandDefinition } from '@lushly-dev/afd-server/define';
import { EMPTY_INPUT_JSON, emptyInput } from '../boot-commands.js';
import { isHumanGesture } from '../settings/setting-rules.js';
import type { LocalWorkspaceBackup } from '../types.js';
import { DOCUMENT_KIT as kit } from './command-kit.js';

/**
 * Every record but the private account IDs engines are given (`ENGINE_ACCOUNT_TABLE` in `apps/engine-account.ts`,
 * by name so an export loads no app code): they stay on this computer, and another makes its own (#5639).
 */
const exported = (record: unknown) => (record as { table?: unknown }).table !== 'engine-account';

export function createLocalWorkspaceCommands(
	backup: LocalWorkspaceBackup,
	beforeExport?: () => Promise<void>
): ZodCommandDefinition[] {
	const describe = {
		input: emptyInput,
		jsonSchema: EMPTY_INPUT_JSON,
		expose: { agent: false },
		mutation: false,
		category: 'workspace',
	};
	return [
		kit.define<typeof emptyInput, { status: Awaited<LocalWorkspaceBackup['persistence']> }>({
			...describe,
			name: 'storage-persistence-get',
			description: 'Report whether the local host granted persistent storage',
			async handler(_input, context) {
				if (!isHumanGesture(context))
					return kit.kernelFailure(
						'HUMAN_REQUIRED',
						'Only a person can read local storage status',
						'Read it in Loam Settings'
					);
				return kit.success({ status: await backup.persistence });
			},
		}),
		kit.define<typeof emptyInput, { filename: string; records: number }>({
			...describe,
			name: 'workspace-export',
			title: 'Export local workspace',
			description: 'Download all documents, settings and app records in one workspace backup',
			async handler(_input, context) {
				if (!isHumanGesture(context))
					return kit.kernelFailure(
						'HUMAN_REQUIRED',
						'Only a person can export a local backup',
						'Run it in the Loam shell'
					);
				try {
					await beforeExport?.();
					const filename = 'loam-workspace.json';
					const records = (await backup.snapshot()).filter(exported);
					await backup.save(
						filename,
						JSON.stringify({ format: 'loam-workspace', version: 1, records })
					);
					return kit.success({ filename, records: records.length });
				} catch {
					return kit.kernelFailure(
						'WORKSPACE_EXPORT_FAILED',
						'The local workspace backup could not be written',
						'Check that this host can download files, then try the export again',
						{ retryable: true }
					);
				}
			},
		}),
	] as unknown as ZodCommandDefinition[];
}
