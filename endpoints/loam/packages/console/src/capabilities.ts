/**
 * @fileoverview Pure parsers for `app-get` capabilities/specialists, mounted `ui://` views, and
 * pending confirmations cue in `loam-console` (phase 5 specification, 9.7). Zero kernel dependency.
 */

export interface FailureReading {
	readonly code: string;
	readonly message: string;
	readonly suggestion?: string;
}

export interface GrantReading {
	readonly name: string;
	readonly required: boolean;
	readonly served: boolean;
	readonly reason: string;
}

export interface SpecialistReading {
	readonly id: string;
	readonly qualifiedId: string;
	readonly title: string;
	readonly description: string;
	readonly tools: readonly string[];
	readonly budgetSummary: string;
}

export interface MountedViewReading {
	readonly uri: string;
	readonly mimeType?: string;
}

export interface AppDetailReading {
	readonly title: string;
	readonly kind: string;
	readonly version: string;
	readonly trust: string;
	readonly trustLine: string;
	readonly state: string;
	readonly grants: readonly GrantReading[];
	readonly contexts: readonly string[];
	readonly skills: readonly string[];
	readonly specialists: readonly SpecialistReading[];
	readonly notices: readonly { code: string; message: string }[];
	readonly error?: FailureReading;
}

export interface ScopeReading {
	readonly workspace: string;
	readonly project?: string;
}

export interface PendingConfirmationReading {
	readonly id: string;
	readonly title: string;
	readonly command: string;
	readonly scope: ScopeReading;
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

const asText = (value: unknown): string => (typeof value === 'string' ? value : '');

const asStrings = (value: unknown): string[] =>
	Array.isArray(value)
		? value.filter((item): item is string => typeof item === 'string' && item !== '')
		: [];

export function asFailure(raw: unknown): FailureReading | null {
	if (!isRecord(raw) || typeof raw.code !== 'string' || typeof raw.message !== 'string')
		return null;
	return {
		code: raw.code,
		message: raw.message,
		...(typeof raw.suggestion === 'string' ? { suggestion: raw.suggestion } : {}),
	};
}

function formatBudget(raw: unknown): string {
	if (!isRecord(raw)) return '';
	const parts: string[] = [];
	if (typeof raw.calls === 'number') parts.push(`${raw.calls} calls`);
	if (typeof raw.rounds === 'number') parts.push(`${raw.rounds} rounds`);
	if (typeof raw.seconds === 'number') parts.push(`${raw.seconds}s`);
	return parts.join(', ');
}

export function readAppDetail(raw: unknown): AppDetailReading | null {
	if (!isRecord(raw)) return null;
	const grants: GrantReading[] = Array.isArray(raw.grants)
		? raw.grants.flatMap((item): GrantReading[] =>
				isRecord(item) && typeof item.name === 'string' && item.name !== ''
					? [
							{
								name: item.name,
								required: item.required === true,
								served: item.served === true,
								reason: asText(item.reason),
							},
						]
					: []
			)
		: [];
	const specialists: SpecialistReading[] = Array.isArray(raw.specialists)
		? raw.specialists.flatMap((item): SpecialistReading[] =>
				isRecord(item) && typeof item.id === 'string' && item.id !== ''
					? [
							{
								id: item.id,
								qualifiedId: asText(item.qualifiedId) || item.id,
								title: asText(item.title) || item.id,
								description: asText(item.description),
								tools: asStrings(item.tools),
								budgetSummary: formatBudget(item.budget),
							},
						]
					: []
			)
		: [];
	const notices = Array.isArray(raw.notices)
		? raw.notices.flatMap((item) =>
				isRecord(item) && typeof item.message === 'string'
					? [{ code: asText(item.code), message: item.message }]
					: []
			)
		: [];
	const error = asFailure(raw.error);
	return {
		title: asText(raw.title),
		kind: asText(raw.kind),
		version: asText(raw.version),
		trust: asText(raw.trust),
		trustLine: asText(raw.trustLine),
		state: asText(raw.state),
		grants,
		contexts: asStrings(raw.contexts),
		skills: asStrings(raw.skills),
		specialists,
		notices,
		...(error ? { error } : {}),
	};
}

export function readMountedViews(raw: unknown): MountedViewReading[] {
	if (!Array.isArray(raw)) return [];
	return raw.flatMap((item): MountedViewReading[] =>
		isRecord(item) && typeof item.uri === 'string' && item.uri.startsWith('ui://')
			? [
					{
						uri: item.uri,
						...(typeof item.mimeType === 'string' && item.mimeType !== ''
							? { mimeType: item.mimeType }
							: {}),
					},
				]
			: []
	);
}

/**
 * Filter `notification-list { kind: 'confirmation' }` rows to pending confirmations belonging to
 * `instance` (matched by `source`, `confirmation.caller`, or a command registered to this instance).
 */
export function readPendingConfirmations(
	rows: unknown,
	instance: string,
	commandNames: ReadonlySet<string>
): PendingConfirmationReading[] {
	if (!Array.isArray(rows)) return [];
	return rows.flatMap((row): PendingConfirmationReading[] => {
		if (!isRecord(row) || row.kind !== 'confirmation' || typeof row.id !== 'string') return [];
		const confirmation = isRecord(row.confirmation) ? row.confirmation : null;
		if (!confirmation || confirmation.state !== 'pending') return [];
		const command = asText(confirmation.command);
		const caller = asText(confirmation.caller);
		const source = asText(row.source);
		const belongs =
			source === instance || caller === instance || (command !== '' && commandNames.has(command));
		if (!belongs) return [];
		const rawScope = isRecord(row.scope) ? row.scope : null;
		const workspace = rawScope ? asText(rawScope.workspace) : '';
		if (workspace === '') return [];
		const project = rawScope ? asText(rawScope.project) : '';
		return [
			{
				id: row.id,
				title: asText(confirmation.title) || asText(row.title) || command || row.id,
				command,
				scope: project ? { workspace, project } : { workspace },
			},
		];
	});
}
