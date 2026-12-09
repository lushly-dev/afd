/**
 * @lushly-dev/loam-copilot: the copilot's runtime (phase 5 specification, sections 2 to 5). The runtime adapter
 * interface and its TanStack AI implementation, the ports' runtime halves, the context builder, the test provider
 * and an in-process launcher for tests. It never imports the kernel. The runtime frame's assets (`bootstrap.js`, the
 * runtime chunks and `index.html`) are built into `dist/frame/`, which a host serves on its sandbox origin's
 * `copilot/` path.
 */

export { anthropicAdapter } from './adapter-anthropic.js';
export { openaiAdapter } from './adapter-openai.js';
export {
	COMPOSER_LIMITS,
	composeOf,
	composeUnit,
	UNIT_COMPOSE_KEY,
	type UnitComposeV1,
} from './compose.js';
export {
	buildSystemPrompt,
	contentBlock,
	DELEGATION_INPUT_MAX_BYTES,
	delegationContentBlock,
	messagesFor,
	PACK_SKILL_BODY_MAX_BYTES,
	PACK_SKILL_CATALOG_MAX_BYTES,
	PACK_SKILL_CATALOG_MAX_ENTRIES,
	packSkillBlock,
	packSkillCatalogBlock,
	SPECIALIST_PROMPT,
	SYSTEM_PROMPT,
	serverClaimBlock,
	sessionNonce,
	specialistMessagesFor,
	specialistSystemPrompt,
	toolResultText,
	UNIT_PROMPT,
	workspaceGuidanceBlock,
} from './context.js';
export { createInProcessLauncher, type InProcessLauncher } from './in-process.js';
export { AgentPort, ModelPort } from './ports.js';
export { serveRuntime } from './serve.js';
export {
	buildSpecialistNameMap,
	buildSpecialistSubagents,
	type PlainSubagentLimitsV1,
	runSpecialistStream,
	SPECIALISTS_MAX,
	specialistToolName,
} from './subagents.js';
export {
	type AdapterFactory,
	createTanStackRuntime,
	PICK_LIMITS,
	RUNTIME_LIMITS,
} from './tanstack.js';
export {
	AFFORDANCE_MARK,
	createTestProvider,
	type ModelScriptV1,
	NO_SCRIPT,
	type ScriptRoundV1,
	type TestProviderOptionsV1,
	type TestProviderV1,
} from './test-provider.js';
export type * from './types.js';
