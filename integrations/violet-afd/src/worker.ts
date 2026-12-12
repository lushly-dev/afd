/**
 * Worker-safe Violet core entrypoint.
 *
 * Excludes Node-only storage and system command surfaces so Workers can bundle
 * only the command/runtime pieces they actually use.
 */

// The bound-scope rules and the root scope this entry point offered through the command modules
// before #1781 step 4, kept here so ./worker keeps its contents
export {
	BOUND_NODE_ID_SEPARATOR,
	type ResolvedBoundScope,
	boundNodeIdPrefix,
	boundRootOrInput,
	formatPathForScope,
	isVisibleSource,
	isWebhookInScope,
	redactNodeForScope,
	sanitizeResolutionError,
} from '@lushly-dev/violet-core/analysis';
export { ROOT_SCOPE } from '@lushly-dev/violet-core/keys';
export type { Database } from '@lushly-dev/violet-core/worker';
export * from '@lushly-dev/violet-core/worker';
export {
	type KeyListPage,
	type KeyListQuery,
	type KeyStore,
	type StoredApiKey,
	createMemoryKeyStore,
	generateKeyToken,
	hashKeyToken,
	isApiKeyExpired,
	parseExplicitUtcTimestamp,
} from './commands/apikeys/store.js';
export * from './commands/call-scope.js';
export {
	LEGACY_COMMAND_NAMES,
	LEGACY_NAMES_REMOVAL,
	canonicalCommandName,
	commandRestPath,
	legacyCommandName,
} from './commands/legacy-names.js';
export * from './commands/node-scope.js';
export type { CommandContext } from './commands/registry.js';
export { VIOLET_EXPOSE, VIOLET_HOST_EXPOSE, registry } from './commands/registry.js';

import { initializeExport } from '@lushly-dev/violet-core/engine';
import { registerAnalyzeCommands } from './commands/analyze/index.js';
import { registerKeyCommands } from './commands/apikeys/register-store.js';
import { registerAuditCommands } from './commands/audit/index.js';
import { registerChangesCommands } from './commands/changes/index.js';
import { registerConstraintCommands } from './commands/constraints/index.js';
import { registerExportCommands } from './commands/export/index.js';
import { registerImportCommands } from './commands/import/index.js';
import { registerNodeCommands } from './commands/node/index.js';
import { registerProposalCommands } from './commands/proposals/index.js';
import { registerSpecimenCommands } from './commands/specimen/index.js';
import { registerTokenCommands } from './commands/token/index.js';

export function initializeWorkerCore(): void {
	registerNodeCommands();
	registerTokenCommands();
	registerExportCommands();
	registerImportCommands();
	registerConstraintCommands();
	registerAnalyzeCommands();
	registerChangesCommands();
	registerProposalCommands();
	registerAuditCommands();
	registerSpecimenCommands();
	registerKeyCommands();
	initializeExport();
}
