/**
 * narrowAiClient: a Vite plugin that keeps unused `@tanstack/ai-client` / `@tanstack/ai` paths out
 * of Loam's `copilot-panel` chunk, mirroring `narrow-zod.mjs` and `narrow-mcp.mjs`:
 *
 * - `CopilotConversation` (`@lushly-dev/loam-chrome`) uses `ChatClient` solely with a custom
 *   `SubscribeConnectionAdapter` (`subscribe` + `send` + `cancelRun`), no `persistence`, no client
 *   tools, and no TanStack interrupts. `panelEvents` (`@lushly-dev/loam-kernel/copilot`) filters the
 *   panel stream to text and tool calls alone: no interrupt, approval state, `CUSTOM` event,
 *   activity delta (`fast-json-patch`), or snapshot ever reaches the panel (phase 5, 3.2).
 * - Every excluded module is replaced with a shape-checked, fail-closed stub so any SDK drift fails
 *   the build and any unexpected call fails at run time.
 */

const INTERRUPT_MANAGER =
	/[\\/]@tanstack[\\/]ai-client[\\/]dist[\\/]esm[\\/]interrupt-manager\.js(\?.*)?$/;
const CLIENT_PERSISTOR =
	/[\\/]@tanstack[\\/]ai-client[\\/]dist[\\/]esm[\\/]client-persistor\.js(\?.*)?$/;
const CONNECTION_ADAPTERS =
	/[\\/]@tanstack[\\/]ai-client[\\/]dist[\\/]esm[\\/]connection-adapters\.js(\?.*)?$/;
const INTERRUPT_RESUME = /[\\/]@tanstack[\\/]ai[\\/]dist[\\/]esm[\\/]interrupt-resume\.js(\?.*)?$/;
const INTERRUPT_SERIALIZATION =
	/[\\/]@tanstack[\\/]ai[\\/]dist[\\/]esm[\\/]interrupt-serialization\.js(\?.*)?$/;
const APPROVAL_SCHEMA =
	/[\\/]@tanstack[\\/]ai[\\/]dist[\\/]esm[\\/]activities[\\/]chat[\\/]tools[\\/]approval-schema\.js(\?.*)?$/;
const SCHEMA_CONVERTER =
	/[\\/]@tanstack[\\/]ai[\\/]dist[\\/]esm[\\/]activities[\\/]chat[\\/]tools[\\/]schema-converter\.js(\?.*)?$/;
const ACTIVITY_RECORDS =
	/[\\/]@tanstack[\\/]ai[\\/]dist[\\/]esm[\\/]activities[\\/]chat[\\/]activity-records\.js(\?.*)?$/;
const SUBAGENT_WIRE =
	/[\\/]@tanstack[\\/]ai[\\/]dist[\\/]esm[\\/]utilities[\\/]subagent-wire\.js(\?.*)?$/;
const BYOK_CLIENT =
	/[\\/]@tanstack[\\/]ai-client[\\/]dist[\\/]esm[\\/]byok[\\/](?:client|resolve)\.js(\?.*)?$/;
const FAST_JSON_PATCH = /[\\/]fast-json-patch[\\/]index\.mjs(\?.*)?$/;

export function narrowInterruptManager(source) {
	if (
		!source.includes('var InterruptManager = class') ||
		!source.includes('interruptErrors: this.rootErrors')
	) {
		throw new Error(
			'narrow-ai-client: @tanstack/ai-client interrupt-manager.js changed shape; review scripts/narrow-ai-client.mjs'
		);
	}
	return [
		'const EMPTY = Object.freeze([]);',
		'const IDLE_STATE = Object.freeze({ interrupts: EMPTY, interruptErrors: EMPTY, resuming: false });',
		'const fail = (op) => { throw new Error(`narrow-ai-client: InterruptManager.${op} is disabled in Loam web`); };',
		'export class InterruptManager {',
		'  constructor(options) {',
		'    if ((options?.interrupts?.length ?? 0) > 0) fail("constructor(interrupts)");',
		'    this.options = options;',
		'  }',
		'  updateTools() {}',
		'  hydrate(hydration, source = "live") {',
		'    if ((hydration?.interrupts?.length ?? 0) > 0) fail("hydrate(interrupts)");',
		'    this.options?.onChange?.(source);',
		'  }',
		'  getInterrupts() { return EMPTY; }',
		'  getState() { return IDLE_STATE; }',
		'  getDescriptors() { return EMPTY; }',
		'  getInterruptErrors() { return EMPTY; }',
		'  getResuming() { return false; }',
		'  hasValidatedFirstPartyGenericBatch() { return false; }',
		'  reset(options) { this.options?.onChange?.(options?.source ?? "live"); }',
		'  resolve() { fail("resolve"); }',
		'  cancel() { fail("cancel"); }',
		'  retry() { fail("retry"); }',
		'  resolveClientToolOutput() { return false; }',
		'  resolveClientToolError() { return false; }',
		'}',
		'',
	].join('\n');
}

export function narrowClientPersistor(source) {
	if (!source.includes('ChatPersistor')) {
		throw new Error(
			'narrow-ai-client: @tanstack/ai-client client-persistor.js changed shape; review scripts/narrow-ai-client.mjs'
		);
	}
	return 'export class ChatPersistor { constructor() { throw new Error("narrow-ai-client: ChatPersistor is disabled in Loam web"); } }\n';
}

export function narrowConnectionAdapters(source) {
	if (
		!source.includes('function normalizeConnectionAdapter') ||
		!source.includes('fetcherToConnectionAdapter')
	) {
		throw new Error(
			'narrow-ai-client: @tanstack/ai-client connection-adapters.js changed shape; review scripts/narrow-ai-client.mjs'
		);
	}
	const exportMatch = source.match(/\nexport \{([^}]+)\};/);
	if (!exportMatch) {
		throw new Error(
			'narrow-ai-client: @tanstack/ai-client connection-adapters.js export statement changed; review scripts/narrow-ai-client.mjs'
		);
	}
	const names = exportMatch[1]
		.split(',')
		.map((item) =>
			item
				.trim()
				.split(/\s+as\s+/)
				.at(-1)
		)
		.filter(Boolean);
	const kept = new Set([
		'normalizeConnectionAdapter',
		'getChunkRunId',
		'fetcherToConnectionAdapter',
	]);
	const lines = [
		'export function getChunkRunId(chunk) {',
		'  if (chunk && typeof chunk === "object" && typeof chunk.runId === "string" && chunk.runId.length > 0) return chunk.runId;',
		'  return undefined;',
		'}',
		'export function normalizeConnectionAdapter(connection) {',
		'  if (!connection) throw new Error("Connection adapter is required");',
		'  const hasConnect = "connect" in connection;',
		'  const hasSubscribe = "subscribe" in connection;',
		'  const hasSend = "send" in connection;',
		'  if (hasConnect && (hasSubscribe || hasSend)) throw new Error("Connection adapter must provide either connect or both subscribe and send, not both modes");',
		'  if (hasSubscribe && hasSend) {',
		'    const joinRun = connection.joinRun?.bind(connection);',
		'    const hydrate = connection.hydrate?.bind(connection);',
		'    const cancelRun = connection.cancelRun?.bind(connection);',
		'    return {',
		'      subscribe: connection.subscribe.bind(connection),',
		'      send: connection.send.bind(connection),',
		'      ...(joinRun ? { joinRun } : {}),',
		'      ...(hydrate ? { hydrate } : {}),',
		'      ...(cancelRun ? { cancelRun } : {}),',
		'    };',
		'  }',
		'  throw new Error("narrow-ai-client: only SubscribeConnectionAdapter is enabled in Loam web");',
		'}',
		'export function fetcherToConnectionAdapter() { throw new Error("narrow-ai-client: fetcherToConnectionAdapter is disabled in Loam web"); }',
	];
	for (const name of new Set(names)) {
		if (kept.has(name)) continue;
		if (name.endsWith('Error')) {
			lines.push(
				`export class ${name} extends Error { constructor(m) { super(m ?? "narrow-ai-client: disabled"); this.name = ${JSON.stringify(name)}; } }`
			);
		} else {
			lines.push(
				`export function ${name}() { throw new Error("narrow-ai-client: ${name} is disabled in Loam web"); }`
			);
		}
	}
	return `${lines.join('\n')}\n`;
}

export function narrowAiInterruptResume(source) {
	const keyMatch = source.match(/INTERRUPT_BINDING_METADATA_KEY\s*=\s*("[^"]+")/);
	if (!keyMatch || !source.includes('withInterruptBinding')) {
		throw new Error(
			'narrow-ai-client: @tanstack/ai interrupt-resume.js changed shape; review scripts/narrow-ai-client.mjs'
		);
	}
	return [
		`export const INTERRUPT_BINDING_METADATA_KEY = ${keyMatch[1]};`,
		'export class InterruptResumeValidationError extends Error { constructor(errors) { super("narrow-ai-client: interrupts are disabled in Loam web"); this.name = "InterruptResumeValidationError"; this.errors = errors; } }',
		'export function readInterruptBinding() { return undefined; }',
		'export function readUnopenedInterruptBinding() { return undefined; }',
		'export function interruptItemError() { throw new Error("narrow-ai-client: interrupts are disabled in Loam web"); }',
		'export function validateInterruptResumeBatch() { throw new Error("narrow-ai-client: interrupts are disabled in Loam web"); }',
		'export function withInterruptBinding() { throw new Error("narrow-ai-client: interrupts are disabled in Loam web"); }',
		'export function withoutInterruptBinding() { throw new Error("narrow-ai-client: interrupts are disabled in Loam web"); }',
		'',
	].join('\n');
}

export function narrowAiInterruptSerialization(source) {
	if (!source.includes('canonicalInterruptJson') || !source.includes('cloneAndDeepFreezeJson')) {
		throw new Error(
			'narrow-ai-client: @tanstack/ai interrupt-serialization.js changed shape; review scripts/narrow-ai-client.mjs'
		);
	}
	return [
		'export function canonicalInterruptJson() { throw new Error("narrow-ai-client: interrupts are disabled in Loam web"); }',
		'export function digestInterruptJson() { throw new Error("narrow-ai-client: interrupts are disabled in Loam web"); }',
		'export function cloneAndDeepFreezeJson() { throw new Error("narrow-ai-client: interrupts are disabled in Loam web"); }',
		'',
	].join('\n');
}

export function narrowAiApprovalSchema(source) {
	if (!source.includes('normalizeApprovalSchema') || !source.includes('hashSchemaInput')) {
		throw new Error(
			'narrow-ai-client: @tanstack/ai approval-schema.js changed shape; review scripts/narrow-ai-client.mjs'
		);
	}
	return [
		'export function normalizeApprovalSchema() { throw new Error("narrow-ai-client: tool approvals are disabled in Loam web"); }',
		'export function hashSchemaInput() { throw new Error("narrow-ai-client: tool approvals are disabled in Loam web"); }',
		'',
	].join('\n');
}

export function narrowAiSchemaConverter(source) {
	if (
		!source.includes('convertSchemaToJsonSchema') ||
		!source.includes('validateWithStandardSchema')
	) {
		throw new Error(
			'narrow-ai-client: @tanstack/ai schema-converter.js changed shape; review scripts/narrow-ai-client.mjs'
		);
	}
	return [
		'export class StandardSchemaValidationError extends Error { constructor(issues) { super("narrow-ai-client: client tool schema validation is disabled in Loam web"); this.name = "StandardSchemaValidationError"; this.issues = issues; } }',
		'export function isStandardSchema() { return false; }',
		'export function isStandardJSONSchema() { return false; }',
		'export function convertSchemaToJsonSchema() { throw new Error("narrow-ai-client: client tool schemas are disabled in Loam web"); }',
		'export function convertSchemaForStructuredOutput() { throw new Error("narrow-ai-client: client tool schemas are disabled in Loam web"); }',
		'export function parseWithStandardSchema() { throw new Error("narrow-ai-client: client tool schemas are disabled in Loam web"); }',
		'export function validateWithStandardSchema() { throw new Error("narrow-ai-client: client tool schemas are disabled in Loam web"); }',
		'',
	].join('\n');
}

export function narrowAiActivityRecords(source) {
	if (
		!source.includes('applyActivityDeltaToUIMessages') ||
		!source.includes('applyActivitySnapshotToUIMessages')
	) {
		throw new Error(
			'narrow-ai-client: @tanstack/ai activity-records.js changed shape; review scripts/narrow-ai-client.mjs'
		);
	}
	return [
		'const fail = (op) => { throw new Error(`narrow-ai-client: activity-records.${op} is disabled in Loam web copilot panel`); };',
		'export function activityRecordToUIMessage() { fail("activityRecordToUIMessage"); }',
		'export function applyActivityDeltaToRecords() { fail("applyActivityDeltaToRecords"); }',
		'export function applyActivityDeltaToUIMessages() { fail("applyActivityDeltaToUIMessages"); }',
		'export function applyActivitySnapshotToRecords() { fail("applyActivitySnapshotToRecords"); }',
		'export function applyActivitySnapshotToUIMessages() { fail("applyActivitySnapshotToUIMessages"); }',
		'export function interleaveActivityRecords(messages) { return messages; }',
		'export function peelInboundActivities() { return []; }',
		'',
	].join('\n');
}

export function narrowAiSubagentWire(source) {
	const keyMatch = source.match(/SUBAGENT_INPUT_KEY\s*=\s*("[^"]+")/);
	if (!keyMatch || !source.includes('subagentInputOf')) {
		throw new Error(
			'narrow-ai-client: @tanstack/ai subagent-wire.js changed shape; review scripts/narrow-ai-client.mjs'
		);
	}
	return [
		`export const SUBAGENT_INPUT_KEY = ${keyMatch[1]};`,
		'export function splitSubagentWire(messages = []) { return { top: [...messages], groups: [] }; }',
		'export function subagentHostMessageId() { return undefined; }',
		'export function subagentInputOf() { return undefined; }',
		'export function subagentWireText() { return ""; }',
		'export function wireSubagentInfo() { return undefined; }',
		'export function wireSubagentRunId() { return undefined; }',
		'',
	].join('\n');
}

export function narrowAiByok(source, id) {
	if (id.endsWith('client.js')) {
		if (!source.includes('byokFallbackProviderId')) {
			throw new Error(
				'narrow-ai-client: @tanstack/ai-client byok/client.js changed shape; review scripts/narrow-ai-client.mjs'
			);
		}
		return 'export function byokFallbackProviderId() { throw new Error("narrow-ai-client: BYOK is disabled in Loam web"); }\n';
	}
	if (!source.includes('prepareResolvedByokHeaders') || !source.includes('resolveByokProviderId')) {
		throw new Error(
			'narrow-ai-client: @tanstack/ai-client byok/resolve.js changed shape; review scripts/narrow-ai-client.mjs'
		);
	}
	return [
		'export function prepareResolvedByokHeaders() { throw new Error("narrow-ai-client: BYOK is disabled in Loam web"); }',
		'export function resolveByokProviderId() { throw new Error("narrow-ai-client: BYOK is disabled in Loam web"); }',
		'',
	].join('\n');
}

export function narrowFastJsonPatch(source) {
	if (!source.includes('./module/core.mjs')) {
		throw new Error(
			'narrow-ai-client: fast-json-patch index.mjs changed shape; review scripts/narrow-ai-client.mjs'
		);
	}
	return [
		'export function applyPatch() { throw new Error("narrow-ai-client: ACTIVITY_DELTA JSON Patch is disabled in Loam web copilot panel"); }',
		'export default { applyPatch };',
		'',
	].join('\n');
}

export function narrowAiClient() {
	return {
		name: 'loam-narrow-ai-client',
		enforce: 'pre',
		transform(code, id) {
			const cleanId = id.replace(/\?.*$/, '');
			if (INTERRUPT_MANAGER.test(cleanId)) {
				return { code: narrowInterruptManager(code), map: null, moduleSideEffects: false };
			}
			if (CLIENT_PERSISTOR.test(cleanId)) {
				return { code: narrowClientPersistor(code), map: null, moduleSideEffects: false };
			}
			if (CONNECTION_ADAPTERS.test(cleanId)) {
				return { code: narrowConnectionAdapters(code), map: null, moduleSideEffects: false };
			}
			if (INTERRUPT_RESUME.test(cleanId)) {
				return { code: narrowAiInterruptResume(code), map: null, moduleSideEffects: false };
			}
			if (INTERRUPT_SERIALIZATION.test(cleanId)) {
				return { code: narrowAiInterruptSerialization(code), map: null, moduleSideEffects: false };
			}
			if (APPROVAL_SCHEMA.test(cleanId)) {
				return { code: narrowAiApprovalSchema(code), map: null, moduleSideEffects: false };
			}
			if (SCHEMA_CONVERTER.test(cleanId)) {
				return { code: narrowAiSchemaConverter(code), map: null, moduleSideEffects: false };
			}
			if (ACTIVITY_RECORDS.test(cleanId)) {
				return { code: narrowAiActivityRecords(code), map: null, moduleSideEffects: false };
			}
			if (SUBAGENT_WIRE.test(cleanId)) {
				return { code: narrowAiSubagentWire(code), map: null, moduleSideEffects: false };
			}
			if (BYOK_CLIENT.test(cleanId)) {
				return { code: narrowAiByok(code, cleanId), map: null, moduleSideEffects: false };
			}
			if (FAST_JSON_PATCH.test(cleanId)) {
				return { code: narrowFastJsonPatch(code), map: null, moduleSideEffects: false };
			}
			return null;
		},
	};
}
