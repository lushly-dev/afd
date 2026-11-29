/**
 * Generic Adapter
 *
 * Fallback adapter for apps that don't have a specific adapter.
 * Provides basic functionality using convention over configuration.
 */

import type {
	AdapterContext,
	AppAdapter,
	ApplyFixtureResult,
	FixtureValidationResult,
} from './types.js';

// ============================================================================
// Generic Adapter
// ============================================================================

/**
 * Create a generic adapter for an app.
 * Uses conventions to provide basic functionality.
 */
export function createGenericAdapter(
	name: string,
	options: GenericAdapterOptions = {}
): AppAdapter {
	const {
		version = '1.0.0',
		cliCommand = name,
		defaultArgs = [],
		inputFormat = 'json-arg',
		outputFormat = 'json',
		commands = [],
		errors = [],
		jobs = [],
	} = options;

	return {
		name,
		version,

		cli: {
			command: cliCommand,
			defaultArgs,
			inputFormat,
			outputFormat,
		},

		fixture: {
			async apply(fixture: unknown, context: AdapterContext): Promise<ApplyFixtureResult> {
				return genericFixtureApplicator(fixture, context);
			},

			async reset(_context: AdapterContext): Promise<void> {
				// Generic reset - no-op by default
				// Apps should override this if they need cleanup
			},

			async validate(fixture: unknown): Promise<FixtureValidationResult> {
				return genericFixtureValidator(fixture);
			},
		},

		commands: {
			list: () => commands,
			getDescription: (cmd: string) => `Execute ${cmd} command`,
		},

		errors: {
			list: () => errors,
			getDescription: (code: string) => `Error: ${code}`,
			isRetryable: (code: string) => ['TIMEOUT', 'NETWORK_ERROR', 'RATE_LIMITED'].includes(code),
		},

		jobs: {
			list: () => jobs,
			getDescription: (job: string) => `Job: ${job}`,
		},
	};
}

/**
 * Options for creating a generic adapter.
 */
export interface GenericAdapterOptions {
	/** App version */
	version?: string;

	/** CLI command to run */
	cliCommand?: string;

	/** Default CLI arguments */
	defaultArgs?: string[];

	/** How to pass JSON input */
	inputFormat?: 'json-arg' | 'json-stdin' | 'flags';

	/** Expected output format */
	outputFormat?: 'json' | 'text';

	/** List of known commands */
	commands?: string[];

	/** List of known error codes */
	errors?: string[];

	/** List of known jobs */
	jobs?: string[];
}

// ============================================================================
// Generic Fixture Handling
// ============================================================================

/**
 * Generic fixture applicator that handles common patterns.
 */
async function genericFixtureApplicator(
	fixture: unknown,
	context: AdapterContext
): Promise<ApplyFixtureResult> {
	const appliedCommands: ApplyFixtureResult['appliedCommands'] = [];
	const warnings: string[] = [];

	if (!isGenericFixture(fixture)) {
		warnings.push('Fixture does not match expected generic format');
		return { appliedCommands, warnings };
	}

	const { handler, onCollections, onPluginRecords } = context;
	const hasCollections = isPlainRecord(fixture.collections);
	const hasPluginRecords = isPlainRecord(fixture.pluginRecords);
	const hasCommandItems = Array.isArray(fixture.data) || Array.isArray(fixture.setup);

	if (!handler && !onCollections && !onPluginRecords) {
		warnings.push('No command handler provided, fixture not applied');
		return { appliedCommands, warnings };
	}

	let stopped = false;

	// 1. Seed workspace collections first (plugin records may reference collection documents).
	if (hasCollections) {
		const collectionsCommand = context.collectionsCommand ?? 'fixture-seed-collection';
		for (const [name, rawCollection] of Object.entries(
			fixture.collections as Record<string, unknown>
		)) {
			const normalized = normalizeCollectionFixture(rawCollection);
			if (!normalized) {
				warnings.push(`Skipped invalid collection fixture '${name}'`);
				continue;
			}
			if (onCollections) {
				const hookResult = await onCollections(name, normalized);
				if (Array.isArray(hookResult)) {
					appliedCommands.push(...hookResult);
					if (hookResult.some((cmd) => cmd.result && !cmd.result.success)) {
						stopped = true;
						break;
					}
				} else if (isCommandResultObject(hookResult)) {
					appliedCommands.push({
						command: collectionsCommand,
						input: { ...normalized, collection: name },
						result: hookResult,
					});
					if (!hookResult.success) {
						stopped = true;
						break;
					}
				}
			} else if (handler) {
				const input = { ...normalized, collection: name };
				const result = await handler(collectionsCommand, input);
				appliedCommands.push({ command: collectionsCommand, input, result });
				if (!result.success) {
					stopped = true;
					break;
				}
			}
		}
	}

	// 2. Seed plugin records keyed by plugin or plugin -> kind.
	if (!stopped && hasPluginRecords) {
		const pluginRecordsCommand = context.pluginRecordsCommand ?? 'fixture-seed-records';
		const recordBatches = extractPluginRecordBatches(
			fixture.pluginRecords as Record<string, unknown>,
			warnings
		);
		for (const batch of recordBatches) {
			if (onPluginRecords) {
				const hookResult = await onPluginRecords(batch.pluginKey, batch.records, batch.kind);
				if (Array.isArray(hookResult)) {
					appliedCommands.push(...hookResult);
					if (hookResult.some((cmd) => cmd.result && !cmd.result.success)) {
						stopped = true;
						break;
					}
				} else if (isCommandResultObject(hookResult)) {
					appliedCommands.push({
						command: pluginRecordsCommand,
						input: {
							plugin: batch.pluginKey,
							...(batch.kind !== undefined ? { kind: batch.kind } : {}),
							records: batch.records,
						},
						result: hookResult,
					});
					if (!hookResult.success) {
						stopped = true;
						break;
					}
				}
			} else if (handler) {
				const input: Record<string, unknown> = {
					plugin: batch.pluginKey,
					...(batch.kind !== undefined ? { kind: batch.kind } : {}),
					records: batch.records,
				};
				const result = await handler(pluginRecordsCommand, input);
				appliedCommands.push({ command: pluginRecordsCommand, input, result });
				if (!result.success) {
					stopped = true;
					break;
				}
			}
		}
	}

	// 3. 'data' (generic data seeding) runs next, then 'setup' (explicit setup
	// steps). The first failed command stops the fixture: later commands would
	// run against incomplete state.
	if (!stopped && hasCommandItems) {
		if (!handler) {
			warnings.push('No command handler provided for data/setup items');
			return { appliedCommands, warnings };
		}
		const items = [
			...(Array.isArray(fixture.data) ? fixture.data : []),
			...(Array.isArray(fixture.setup) ? fixture.setup : []),
		];
		for (const item of items) {
			if (!isDataItem(item)) {
				warnings.push("Skipped a fixture entry without a string 'command'");
				continue;
			}
			const result = await handler(item.command, item.input ?? {});
			appliedCommands.push({ command: item.command, input: item.input, result });
			if (!result.success) {
				break;
			}
		}
	}

	return { appliedCommands, warnings };
}

/**
 * Generic fixture validator.
 */
async function genericFixtureValidator(fixture: unknown): Promise<FixtureValidationResult> {
	const errors: string[] = [];

	if (typeof fixture !== 'object' || fixture === null) {
		errors.push('Fixture must be an object');
		return { valid: false, errors };
	}

	const obj = fixture as Record<string, unknown>;

	// Check for app identifier
	if (!obj.app || typeof obj.app !== 'string') {
		errors.push("Fixture should have an 'app' field identifying the target app");
	}

	// Validate data array if present
	if (obj.data !== undefined) {
		if (!Array.isArray(obj.data)) {
			errors.push("Fixture 'data' must be an array");
		} else {
			for (let i = 0; i < obj.data.length; i++) {
				const item = obj.data[i];
				if (!isDataItem(item)) {
					errors.push(`data[${i}] must have a 'command' field`);
				}
			}
		}
	}

	// Validate setup array if present
	if (obj.setup !== undefined) {
		if (!Array.isArray(obj.setup)) {
			errors.push("Fixture 'setup' must be an array");
		} else {
			for (let i = 0; i < obj.setup.length; i++) {
				const step = obj.setup[i];
				if (!isDataItem(step)) {
					errors.push(`setup[${i}] must have a 'command' field`);
				}
			}
		}
	}

	// Validate pluginRecords if present
	if (obj.pluginRecords !== undefined) {
		if (!isPlainRecord(obj.pluginRecords)) {
			errors.push("Fixture 'pluginRecords' must be an object keyed by plugin");
		} else {
			for (const [pluginKey, value] of Object.entries(obj.pluginRecords)) {
				if (Array.isArray(value)) {
					if (!value.every(isPlainRecord)) {
						errors.push(`pluginRecords['${pluginKey}'] entries must be objects`);
					}
				} else if (isPlainRecord(value)) {
					for (const [kind, records] of Object.entries(value)) {
						if (!Array.isArray(records) || !records.every(isPlainRecord)) {
							errors.push(`pluginRecords['${pluginKey}']['${kind}'] must be an array of objects`);
						}
					}
				} else {
					errors.push(
						`pluginRecords['${pluginKey}'] must be an array of records or a map of record kinds to arrays`
					);
				}
			}
		}
	}

	// Validate collections if present
	if (obj.collections !== undefined) {
		if (!isPlainRecord(obj.collections)) {
			errors.push("Fixture 'collections' must be an object keyed by collection name");
		} else {
			for (const [name, value] of Object.entries(obj.collections)) {
				if (Array.isArray(value)) {
					if (!value.every(isPlainRecord)) {
						errors.push(`collections['${name}'] entries must be objects`);
					}
				} else if (isPlainRecord(value)) {
					if (
						value.entries !== undefined &&
						(!Array.isArray(value.entries) || !value.entries.every(isPlainRecord))
					) {
						errors.push(`collections['${name}'].entries must be an array of objects`);
					}
				} else {
					errors.push(
						`collections['${name}'] must be an array of entries or a collection descriptor object`
					);
				}
			}
		}
	}

	return {
		valid: errors.length === 0,
		errors: errors.length > 0 ? errors : undefined,
	};
}

// ============================================================================
// Type Guards & Helpers
// ============================================================================

interface GenericFixture {
	app?: string;
	data?: unknown[];
	setup?: unknown[];
	pluginRecords?: Record<string, unknown>;
	collections?: Record<string, unknown>;
	[key: string]: unknown;
}

interface DataItem {
	command: string;
	input?: Record<string, unknown>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCommandResultObject(value: unknown): value is { success: boolean } {
	return isPlainRecord(value) && typeof value.success === 'boolean';
}

function normalizeCollectionFixture(value: unknown): Record<string, unknown> | undefined {
	if (Array.isArray(value)) {
		if (!value.every(isPlainRecord)) return undefined;
		return { entries: value };
	}
	if (isPlainRecord(value)) {
		if (
			value.entries !== undefined &&
			(!Array.isArray(value.entries) || !value.entries.every(isPlainRecord))
		) {
			return undefined;
		}
		return { ...value };
	}
	return undefined;
}

function extractPluginRecordBatches(
	pluginRecords: Record<string, unknown>,
	warnings: string[]
): Array<{ pluginKey: string; kind?: string; records: Record<string, unknown>[] }> {
	const batches: Array<{ pluginKey: string; kind?: string; records: Record<string, unknown>[] }> =
		[];
	for (const [pluginKey, value] of Object.entries(pluginRecords)) {
		if (Array.isArray(value)) {
			const valid = value.filter(isPlainRecord);
			if (valid.length !== value.length) {
				warnings.push(`Skipped non-object record(s) in pluginRecords['${pluginKey}']`);
			}
			if (value.length === 0 || valid.length > 0) {
				batches.push({ pluginKey, records: valid });
			}
		} else if (isPlainRecord(value)) {
			for (const [kind, records] of Object.entries(value)) {
				if (!Array.isArray(records)) {
					warnings.push(`Skipped non-array entry pluginRecords['${pluginKey}']['${kind}']`);
					continue;
				}
				const valid = records.filter(isPlainRecord);
				if (valid.length !== records.length) {
					warnings.push(`Skipped non-object record(s) in pluginRecords['${pluginKey}']['${kind}']`);
				}
				if (records.length === 0 || valid.length > 0) {
					batches.push({ pluginKey, kind, records: valid });
				}
			}
		} else {
			warnings.push(`Skipped invalid pluginRecords entry '${pluginKey}'`);
		}
	}
	return batches;
}

function isGenericFixture(value: unknown): value is GenericFixture {
	return typeof value === 'object' && value !== null;
}

function isDataItem(value: unknown): value is DataItem {
	return (
		typeof value === 'object' &&
		value !== null &&
		'command' in value &&
		typeof (value as Record<string, unknown>).command === 'string'
	);
}

// ============================================================================
// Default Generic Adapter
// ============================================================================

/**
 * Default generic adapter instance.
 * Used as fallback when no specific adapter is found.
 */
export const genericAdapter = createGenericAdapter('generic', {
	version: '1.0.0',
	cliCommand: 'app',
});
