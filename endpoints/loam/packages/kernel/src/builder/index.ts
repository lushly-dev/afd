/**
 * @fileoverview Builder artifacts barrel: types, constants, kit allow-list, redaction, taint
 * helpers and step 4's command factory.
 */

export {
	type ArtifactCommandDeps,
	type ArtifactKit,
	type BuilderParts,
	createArtifactParts,
} from './artifacts.js';
export {
	ARTIFACT_IMPORT_TABLE,
	type ArtifactImportV1,
	exportPackage,
	IMPORT_ID_PATTERN,
	IMPORT_TTL_MS,
	isImportedPath,
	MAX_OPEN_IMPORTS,
	renameAffordance,
	renameManifest,
	renameManifestText,
} from './export.js';
export {
	cloneKitElements,
	DEFAULT_KIT_ELEMENTS,
	type KitAllowListSource,
	type KitElementV1,
} from './kit-list.js';
export {
	type AppArtifactMetadataV1,
	type AppArtifactSummaryV1,
	type AppArtifactV1,
	type AppCheckFindingV1,
	type AppCheckPortFindingV1,
	type AppCheckPortSource,
	type AppCheckPortV1,
	type AppCheckReportV1,
	type AppCheckSurfaceCommandV1,
	type AppCheckSurfaceFindingV1,
	type AppCheckTrustV1,
	type AppDraftStateV1,
	type AppPublicationStateV1,
	type AppVersionV1,
	ARTIFACT_ID_PATTERN,
	ARTIFACT_INSTANCE_PATTERN,
	ARTIFACT_LIMITS,
	ARTIFACT_STORE_TABLE,
	ARTIFACT_TABLE,
	ARTIFACT_VERSION_TABLE,
	type ArtifactStoreRecordV1,
	artifactStoreRecordId,
	artifactVersionRecordId,
	BUILDER_BOUND_COMMANDS,
	BUILDER_UNBOUND_COMMANDS,
	deriveInstanceId,
	generateArtifactId,
	isReservedArtifactInstance,
	isWorkerAppManifest,
	type StoredAppArtifactV1,
	type StoredAppVersionV1,
	starterFiles,
	starterManifest,
	validateDraftPath,
	validateMetadataText,
} from './records.js';
export {
	artifactTaintSources,
	redactBuilderRecord,
	redactBuilderResultData,
	redactDraftReadData,
	sha256TextDigest,
} from './redact.js';
