export interface Package {
	kind: 'crate' | 'npm' | 'workspace';
	name: string;
	version: string;
	license: string | null;
	authors: string[];
	url: string | null;
	files: NoticeFile[];
}

export interface NoticeFile {
	label: string;
	file: string;
}

export interface Supplement {
	label: string;
	file: string;
	ownLicense?: boolean;
}

export interface ResolvedPackage extends Package {
	standard: boolean;
	notices: { label: string; text: string }[];
}

/**
 * A build's module record as `readModuleRecord` returns it (#2808, #3064). Every path here is absolute, with forward
 * slashes; a virtual module (`\0...`) stays as it is. On disk the same paths are relative to the record's own
 * folder (`copilot/scripts/module-record.mjs` writes them so, naming no machine's paths), so never pass
 * `JSON.parse` of the file to `npmPackages` or `moduleRecordMismatches`: its paths would resolve against the
 * working directory.
 */
export interface ModuleRecord {
	/** The package that ran the build, where its bare imports resolve from. */
	resolveFrom: string;
	/** Every source file the build put into its output. */
	modules: string[];
	/** Each built file the record describes, to its SHA-256 in hex; `moduleRecordMismatches` checks them. */
	outputs: Record<string, string>;
}

export const LICENSE_TEXTS: string;
export const SUPPLEMENTS: Record<string, Supplement[]>;
export const DESKTOP_TARGETS: string[];
export function normalizeText(text: string): string;
export function noticeFilesIn(
	dir: string,
	options?: { base?: string; recursive?: boolean }
): NoticeFile[];
export function licenseIds(expression: string): string[];
export function resolveNotices(
	packages: Package[],
	options?: { licenseTexts?: string; supplements?: Record<string, Supplement[]> }
): ResolvedPackage[];
export function rustCrates(metadata: unknown): Package[];
export function findPackage(name: string, from: string): string;
export function packageRootOf(path: string): string | null;
export function isFirstPartyLicense(text: string): boolean;
export function readModuleRecord(file: string): ModuleRecord;
export function moduleRecordMismatches(record: ModuleRecord): string[];
export function npmPackages(
	records: Pick<ModuleRecord, 'resolveFrom' | 'modules'>[],
	options: { repoRoot: string; extra?: string[] }
): Package[];
export function dedupePackages(packages: Package[]): Package[];
export function renderNotices(options: {
	product: string;
	version: string;
	preamble?: string[];
	sections: { title: string; packages: ResolvedPackage[] }[];
}): string;
