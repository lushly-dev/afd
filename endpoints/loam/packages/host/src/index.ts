/**
 * @fileoverview `@lushly-dev/loam-host`: Loam's hosted server (phase 6 specification, section 3). Server
 * only: nothing in `web`, `chrome` or `kernel` imports it.
 */

export { BACKUP_FILES } from './backup.js';
export {
	BETTER_AUTH_OVERRIDES,
	type CheckHostOptions,
	checkHost,
	environmentFindings,
	type HostCheck,
	type HostKind,
	hostKindOf,
} from './check.js';
export { type HostCliIO, runHostCli } from './cli.js';
export { hostCheckCommand, hostDoctorCommand, hostHealthCommand } from './commands.js';
export { type LoadedServerConfig, loadServerConfig, withAbsolutePaths } from './config.js';
export { PUBLIC_DIRECTORY, SITE_DIRECTORY, SKILLS_DIRECTORY } from './data.js';
export {
	AGENT_GUIDE_MEDIA_TYPE,
	AI_CATALOG_MEDIA_TYPE,
	type AiCatalogDocument,
	type AiCatalogEntry,
	aiCatalogIdentifier,
	buildAgentGuide,
	buildAiCatalog,
	buildServerCard,
	buildServerJson,
	computeEtag,
	createDiscoveryRoutes,
	DISCOVERY_CACHE_CONTROL,
	type DiscoveryCommandSummary,
	type DiscoveryRoutes,
	etagMatches,
	SERVER_CARD_MEDIA_TYPE,
	SERVER_CARD_SCHEMA_URL,
	SERVER_JSON_SCHEMA_URL,
	type ServerCardDocument,
	type ServerJsonDocument,
	SUPPORTED_MCP_PROTOCOL_VERSIONS,
	serverCardName,
} from './discovery.js';
export {
	type DataFile,
	type DoctorBackups,
	type DoctorBinding,
	type DoctorMount,
	type DoctorReport,
	type DoctorStore,
	doctorReport,
} from './doctor.js';
export { HostError, type HostErrorCode, type HostFinding } from './errors.js';
export {
	COPILOT_FRAME_PATH,
	commonHeaders,
	copilotFramePolicy,
	FORM_ACTION_SELF,
	FRAME_ANCESTORS_NONE,
	INERT_POLICY,
	isCopilotFramePath,
	isFormPage,
	isRendererFramePath,
	isScriptOrStyle,
	type MetaPolicy,
	metaPolicy,
	SHELL_PERMISSIONS_POLICY,
	sandboxPolicy,
	shellPagePolicy,
	siteCacheControl,
} from './headers.js';
export { checkHealth, type HealthCheckOptions, type HealthReport } from './health.js';
export {
	createLoamHost,
	type LoamHost,
	type LoamHostConfig,
	type TlsReloadResult,
} from './host.js';
export {
	type DataLock,
	LOCK_FILE,
	LOCK_INFO_FILE,
	LOCK_STATEMENTS,
	type LockInfo,
	readLockInfo,
} from './lock.js';
export {
	classifyRoute,
	type HostLogWriter,
	type LoggedActorKind,
	logHostEvent,
	logRequest,
	type RequestLogEntry,
	type RouteClassifierOptions,
} from './log.js';
export {
	createSmtpMailer,
	type Mailer,
	type SmtpConfig,
	type SmtpMailerOptions,
	validateSmtpUrl,
} from './mail.js';
export {
	type HostModule,
	type HostServices,
	MODULE_NAME,
	type ModulePrincipal,
	type ModuleRouteHandler,
	RESERVED_MODULE_NAMES,
	SESSION_REFUSALS,
	type SessionPrincipalResult,
	type SessionRefusalReason,
} from './module.js';
export {
	acceptsHtml,
	type ServeSiteOptions,
	type SiteAnswer,
	type SiteRequest,
	serveSite,
	sitePath,
} from './site.js';
