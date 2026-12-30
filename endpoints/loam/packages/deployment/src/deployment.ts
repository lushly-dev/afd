/**
 * @fileoverview `@lushly-dev/loam-deployment`: `writeDeployment` (phase 1 specification, 3.2). Only
 * what makes the file unreadable stops a write; a bad package stays in the projection, so the kernel
 * refuses it at load and the rail shows it (D66). Nothing of a location, a credential or a command
 * line reaches the projection.
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import {
	type DeploymentV1,
	type DeploymentV2,
	type DeploymentV3,
	type DeploymentV4,
	type DeploymentV5,
	type DeploymentWorkspaceV2,
	type HostKindV1,
	type IdentityV1,
	inRail,
	type ProjectionAppV2,
	type ProjectionAppV4,
	type ProjectionBootV2,
	type ProjectionPackV5,
	type ProjectionV5,
	typeHolders,
} from '@lushly-dev/loam-manifest';
import {
	callerIdentityOf,
	DEFAULT_WORKSPACE_V2,
	readProjection,
} from '@lushly-dev/loam-manifest/validate';
import {
	analyzeDeployment,
	appKey,
	type DeploymentAnalysis,
	type DeploymentFinding,
	type DeploymentNotice,
	type InstanceEffect,
	type ModelAccess,
	type MountAccess,
	type StdioMountAccess,
	secretPaths,
} from './deployment-analysis.js';
import type { ResolvedPackEffect } from './pack-check.js';
import {
	buildSkillsIndexJson,
	normalizeSkillRelPath,
	SKILLS_INDEX_FILE,
	type ValidatedSkill,
} from './skills.js';
import { copyListed, isWithin, listCopy, OUTPUT_MARKER, realish, replaceable } from './tree.js';

export {
	type AnalyzeDeploymentOptions,
	analyzeDeployment,
	type DeploymentAnalysis,
	type DeploymentFinding,
	type DeploymentNotice,
	desktopOrigins,
	type ModelAccess,
	type MountAccess,
	type StdioMountAccess,
} from './deployment-analysis.js';
export {
	approvalsDiscoveryFindings,
	type DiscoveredCommand,
	type DiscoverInstanceFailureCode,
	type DiscoverInstanceRequest,
	type DiscoverInstanceResult,
	type DiscoveryPort,
	discoverMountedInstance,
} from './discover-approvals.js';

export interface WriteDeploymentOptions {
	/** `loam.deployment.toml`. */
	config: string;
	/** The web host's `dist`. */
	dist: string;
	out: string;
	/** Where the CLI writes the `mounts` list, mode 0600 and outside everything served. */
	mountsOut?: string;
	/**
	 * Where a desktop deployment's `models.json` goes, beside `mounts.json` and under its rule (phase 5 specification,
	 * 4.2): owner-only, outside everything served. Required when `[copilot]` lists a provider but `test`.
	 */
	modelsOut?: string;
	/** Write the site as if the file's `[sandbox] origin` were this one (`AnalyzeDeploymentOptions`). */
	sandboxOrigin?: string;
	/**
	 * `--host` (phase 6 specification, 3.3): the kind, set when the file names none and refused when it names
	 * another (`DEPLOYMENT_HOST_MISMATCH`). The hosted server writes its site with `hosted`.
	 */
	host?: HostKindV1;
	/** The platform a desktop deployment is written for (its origins, `mounts.json`'s ACL). Default: this one. */
	platform?: NodeJS.Platform;
	/** Optional precomputed analysis from the caller (same config, `host`, and `sandboxOrigin`), to skip re-reading. */
	analysis?: DeploymentAnalysis;
	/**
	 * Private host-only directory for hosted skill files (phase 8 specification, 2.2, T1): mode `0700`,
	 * strictly outside `--out` (`<data>/public/site`) so anonymous HTTP can never read them.
	 */
	skillsOut?: string;
}

export type WriteDeploymentResult =
	| {
			ok: true;
			out: string;
			projection: ProjectionV5;
			/** In memory: what the caller's relay needs. */
			mounts: MountAccess[];
			/** Each instance the kernel will refuse, and the packages' warnings. */
			warnings: DeploymentFinding[];
			notices: DeploymentNotice[];
	  }
	| { ok: false; refusals: DeploymentFinding[]; warnings: DeploymentFinding[] };

const PARTS = ['sidebar', 'inspector', 'panel'] as const;
const DEFAULT_ICON = 'system/folder';
const DEFAULT_ORDER = 100;

/** The finding that refuses `id`, the first of those `deployment check` reports for it. */
function refusalFor(
	id: string,
	findings: readonly DeploymentFinding[]
): ProjectionBootV2['refusal'] {
	const key = appKey(id);
	const found = findings.find(
		(finding) =>
			finding.key === key ||
			(/^[.:[]/.test(finding.key.slice(key.length)) && finding.key.startsWith(key))
	);
	return found ? { code: found.code, message: found.message, suggestion: found.suggestion } : null;
}

/** Where an app goes among the others, before a person's own order. */
const orderOf = ({ entry, manifest }: InstanceEffect): number =>
	entry.order ?? manifest?.ui?.surfaces?.rail?.order ?? DEFAULT_ORDER;

/** Which instance has each document type, of those the kernel will not refuse: the first in the rail's order, as there. */
const holdersOf = (
	instances: readonly InstanceEffect[],
	findings: readonly DeploymentFinding[]
): Map<string, string> =>
	typeHolders(
		instances
			.filter(({ id }) => refusalFor(id, findings) === null)
			.sort((a, b) => orderOf(a) - orderOf(b) || (a.id < b.id ? -1 : 1))
			.map(({ id, manifest }) => ({ instance: id, manifest }))
	);

/**
 * An entry's boot record (phase 2 specification, 2.2): what `app-list` will say of it, for the rail
 * and a layout's first shape before stage B reads its manifest. Display only. `holders` says which instance has each
 * document type ({@link holdersOf}).
 */
export function bootRecordOf(
	effect: InstanceEffect,
	findings: readonly DeploymentFinding[],
	holders: ReadonlyMap<string, string>
): ProjectionBootV2 {
	const { id, entry, manifest } = effect;
	const surfaces = manifest?.ui?.surfaces ?? {};
	const rail = surfaces.rail;
	const refusal = refusalFor(id, findings);
	const levels: ProjectionBootV2['scope_levels'] =
		effect.mounted && entry.projects !== undefined
			? ['project']
			: (manifest?.app?.scope_levels ?? ['workspace']);
	const appGate = (manifest?.app as { requires_experiment?: unknown } | undefined)
		?.requires_experiment;
	const gated =
		typeof appGate === 'string' &&
		!(manifest?.ui?.experiments as Array<{ id: string; stage: string }> | undefined)?.some(
			(exp) => `${manifest?.plugin.id}.${exp.id}` === appGate && exp.stage === 'graduated'
		);
	return {
		title: entry.title ?? rail?.label ?? manifest?.plugin.title ?? id,
		kind: manifest?.plugin.kind ?? unreadKind(effect),
		icon: rail?.icon ?? DEFAULT_ICON,
		order: orderOf(effect),
		scope_levels: levels,
		// Every command that a manifest names is taken to run, until the app has connected.
		rail: inRail(manifest, refusal === null && ((type) => holders.get(type.id) === id)),
		...(gated ? { gated: true } : {}),
		parts: PARTS.filter((part) => surfaces[part] !== undefined),
		layout: (manifest?.ui?.layout ?? {}) as ProjectionBootV2['layout'],
		refusal,
	};
}

/** An instance's kind with no manifest, as the kernel's own record has it: a refused one's word, then the entry's keys. */
function unreadKind({ rawKind, mounted }: InstanceEffect): ProjectionBootV2['kind'] {
	if (rawKind === 'native' || rawKind === 'view' || rawKind === 'mounted') return rawKind;
	return mounted ? 'mounted' : 'native';
}

/** JSON with every object's keys sorted, so equal values give equal text. */
export function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
	if (typeof value === 'object' && value !== null) {
		const entries = Object.entries(value)
			.filter(([, item]) => item !== undefined)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
		return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
	}
	return JSON.stringify(value);
}

/**
 * `sha256-` and the digest of `{ workspace, apps }` with each `boot` left out (2.2): it changes when a
 * deployer's entry changes, not when a package's display does. A version 4 projection's `host` joins it, so a
 * change of kind is applied, and journaled, as a change of entries is (phase 6 specification, 3.3 and A5), and so is
 * its `copilot`, so a swap of providers is too (phase 5 specification, 4.1); an earlier projection's generation is
 * unchanged.
 */
export function generationOf(
	workspace: DeploymentWorkspaceV2,
	apps: readonly ProjectionAppV2[],
	host?: NonNullable<ProjectionV5['host']>,
	copilot?: NonNullable<ProjectionV5['copilot']>,
	packs?: readonly ProjectionPackV5[]
): string {
	const entries = apps.map(({ boot: _boot, ...entry }) => entry);
	const digest = createHash('sha256').update(
		canonicalJson({
			workspace,
			apps: entries,
			...(host ? { host } : {}),
			...(copilot ? { copilot } : {}),
			...(packs && packs.length > 0 ? { packs } : {}),
		})
	);
	return `sha256-${digest.digest('hex')}`;
}

/**
 * The whitelist of what reaches a browser. A key not named here cannot arrive there. A version 3 file
 * writes a version 3 projection, with its identity's mode, slug, path and methods and nothing else of
 * it (phase 3 specification, 2.2); an earlier file, version 2, so phase 2's projections are unchanged. A
 * version 4 file writes a version 4 projection, which adds the host's kind, and for the hosted server the
 * same-origin path of its trust-record transport under `base_path`, and nothing else of it (phase 6
 * specification, 3.3). A version 5 file writes a version 5 projection with lightweight pack index rows
 * (phase 5 specification, 9.6).
 */
export function projectionOf(
	deployment: DeploymentV1 | DeploymentV2 | DeploymentV3 | DeploymentV4 | DeploymentV5,
	instances: readonly InstanceEffect[],
	workspace: DeploymentWorkspaceV2 = DEFAULT_WORKSPACE_V2,
	findings: readonly DeploymentFinding[] = [],
	identity: IdentityV1 = { mode: 'local' },
	kind: HostKindV1 = 'static',
	packs: readonly ResolvedPackEffect[] = []
): ProjectionV5 {
	const holders = holdersOf(instances, findings);
	const apps: Array<
		ProjectionAppV2 &
			Pick<ProjectionAppV4, 'labels' | 'approvals' | 'views' | 'tasks' | 'caller_identity'> &
			Pick<ProjectionV5['apps'][number], 'trusted'>
	> = instances.map((effect) => {
		const { id, entry, mounted, prefix, transport } = effect;
		return {
			instance: id,
			app: entry.app,
			package: `apps/${id}/`,
			...(entry.order !== undefined ? { order: entry.order } : {}),
			...(entry.title !== undefined ? { title: entry.title } : {}),
			...(entry.config !== undefined ? { config: entry.config } : {}),
			...(mounted && prefix !== undefined ? { prefix } : {}),
			...(entry.audience !== undefined ? { audience: entry.audience } : {}),
			...(mounted && transport !== undefined ? { transport } : {}),
			// On the desktop a `stdio` instance has a route too: it only names the instance, which the Rust host
			// reaches by name, so the kernel discovers it as it does any other (10.4).
			...(mounted && (transport === 'http' || (kind === 'desktop' && transport === 'stdio'))
				? { route: `mounts/${id}/mcp` }
				: {}),
			...(entry.projects !== undefined ? { projects: entry.projects } : {}),
			...(entry.space !== undefined ? { space: entry.space } : {}),
			// Whose word decides a result's labels (phase 5 specification, 5.1): the deployer's, per instance.
			...(mounted && 'labels' in entry && (entry.labels === 'whole' || entry.labels === 'per-part')
				? { labels: entry.labels }
				: {}),
			// Which of its commands the shell may release for a person (phase 5 specification, 7.2): the deployer's, per instance.
			...(mounted &&
			'approvals' in entry &&
			(entry.approvals === 'none' || entry.approvals === 'shell')
				? { approvals: entry.approvals }
				: {}),
			...(mounted && 'workspace_folder' in entry && typeof entry.workspace_folder === 'string'
				? { workspace_folder: entry.workspace_folder }
				: {}),
			// Whether `shell-open` may render its `ui://` views (phase 5 specification, 9.3; D169): the deployer's opt-in.
			...(mounted && 'views' in entry && entry.views === true ? { views: true } : {}),
			// Whether Loam may start and read MCP Tasks on this instance (Mail step F8, 7.4): the deployer's opt-in.
			...(mounted && 'tasks' in entry && entry.tasks === true ? { tasks: true } : {}),
			// Whether agents may use it as an app the person approved (#5633): the deployer's word, which an owner may change.
			...(mounted && 'trusted' in entry && entry.trusted === true ? { trusted: true } : {}),
			// Which facts about each call the engine is told (#5639), in one order, so a reordered list changes nothing.
			...(mounted && 'caller_identity' in entry && callerIdentityOf(entry.caller_identity)
				? { caller_identity: callerIdentityOf(entry.caller_identity) }
				: {}),
			...(entry.expose !== undefined ? { expose: entry.expose } : {}),
			...(entry.commands !== undefined ? { commands: entry.commands } : {}),
			boot: bootRecordOf(effect, findings, holders),
		};
	});
	const version =
		deployment.deployment_version === 5
			? 5
			: deployment.deployment_version === 4
				? 4
				: deployment.deployment_version === 3
					? 3
					: 2;
	const isHostVersion = version === 4 || version === 5;
	const skillsDisabled =
		isHostVersion && (deployment as DeploymentV4 | DeploymentV5).host?.skills === false;
	const host: ProjectionV5['host'] = isHostVersion
		? kind === 'hosted'
			? { kind, kernel: 'api/kernel', ...(skillsDisabled ? { skills: false } : {}) }
			: {
					kind,
					...(skillsDisabled ? { skills: false } : {}),
					// This host keeps people's own model keys and lends their use to apps (#6509).
					...(deployment.deployment_version === 5 && deployment.host?.keys ? { keys: true } : {}),
				}
		: undefined;
	// The copilot's providers: each one's id, kind and model, never its key or endpoint (phase 5 specification, 4.1).
	const providers =
		deployment.deployment_version === 4 || deployment.deployment_version === 5
			? deployment.copilot?.providers
			: undefined;
	const first = providers?.[0];
	const copilot: ProjectionV5['copilot'] =
		(deployment.deployment_version === 4 || deployment.deployment_version === 5) &&
		providers &&
		first
			? {
					default: deployment.copilot?.default ?? first.id,
					providers: providers.map(({ id, kind: providerKind, model }) => ({
						id,
						kind: providerKind,
						model,
					})),
				}
			: undefined;
	const packRows: ProjectionPackV5[] | undefined =
		version === 5 && packs.length > 0 ? packs.map((pack) => pack.projection) : undefined;
	return {
		deployment_version: version,
		generation: generationOf(workspace, apps, host, copilot, packRows),
		workspace: { id: workspace.id, name: workspace.name },
		sandbox_origin: deployment.sandbox?.origin ?? null,
		...((deployment.deployment_version === 3 ||
			deployment.deployment_version === 4 ||
			deployment.deployment_version === 5) &&
		deployment.identity !== undefined
			? {
					identity:
						identity.mode === 'provider'
							? {
									mode: 'provider',
									organization: identity.organization,
									path: identity.path,
									// `readDeployment` refused an empty list.
									methods: identity.methods as [string, ...string[]],
								}
							: { mode: 'local' },
				}
			: {}),
		...(host ? { host } : {}),
		...(copilot ? { copilot } : {}),
		...(packRows ? { packs: packRows } : {}),
		apps,
	};
}

/** A projection the schema refuses stops the write: nothing with an unknown key is ever served. */
export function checkedProjection(
	candidate: unknown
): { ok: true; projection: ProjectionV5 } | { ok: false; refusals: DeploymentFinding[] } {
	const read = readProjection(candidate);
	return read.ok
		? { ok: true, projection: read.projection }
		: {
				ok: false,
				refusals: read.refusals.map((refusal) => ({ ...refusal, code: 'DEPLOYMENT_INVALID' })),
			};
}

/**
 * `index.html`'s `src` and `href` from `./assets/` to `<base_path>assets/` (phase 2 specification, 4.2 and
 * 6.2), so a deep link such as `/acme/p/atlas/hello` loads the same files: `<base>` cannot do it under
 * `base-uri 'none'`. `basePath` has passed the deployment's pattern, both slashes and no dot segment.
 */
export function withBasePath(html: string, basePath: string): string {
	return html.replace(
		/(\s(?:src|href)=["'])\.\/assets\//g,
		(_all, lead: string) => `${lead}${basePath}assets/`
	);
}

/** Tauri's IPC: the `ipc:` scheme on macOS and Linux, `http://ipc.localhost` on Windows (S92). */
export const DESKTOP_IPC_SOURCES = 'ipc: http://ipc.localhost';

/**
 * The desktop's `connect-src` (phase 6 specification, 10.2): `'self'` plus the IPC sources Tauri's own example
 * uses, and nothing else. `undefined` when the page has no policy, or a `connect-src` other than exactly
 * `'self'`, the phase 0 policy's.
 */
export function withDesktopConnectSrc(html: string): string | undefined {
	const meta = /<meta\b(?=[^>]*http-equiv=["']Content-Security-Policy["'])[^>]*>/i.exec(html);
	const content = meta && /\bcontent="([^"]*)"/.exec(meta[0]);
	if (!meta || !content) return undefined;
	const policy = content[1] as string;
	const directive = /(^|;\s*)connect-src\s+'self'\s*(?=;|$)/;
	if (!directive.test(policy)) return undefined;
	const next = policy.replace(
		directive,
		(_all, lead: string) => `${lead}connect-src 'self' ${DESKTOP_IPC_SOURCES}`
	);
	const tag = meta[0].replace(content[0], () => `content="${next}"`);
	return `${html.slice(0, meta.index)}${tag}${html.slice(meta.index + meta[0].length)}`;
}

const run = promisify(execFile);

/**
 * `mounts.json` on Windows, where mode 0600 means nothing: inheritance removed and one entry, full control for
 * this user, the only ACL the desktop's host accepts (10.3).
 */
async function restrictToOwner(path: string): Promise<void> {
	// System32's tools by path: another `whoami` on `PATH` (Git's) takes other arguments.
	const root = process.env.SystemRoot ?? process.env.windir;
	if (!root)
		throw new Error('No SystemRoot: the Windows tools that restrict mounts.json cannot be found');
	const system = join(root, 'System32');
	const { stdout } = await run(join(system, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], {
		windowsHide: true,
	});
	const sid = /"(S-1-[0-9-]+)"\s*$/.exec(stdout.trim())?.[1];
	if (!sid) throw new Error('whoami named no security identifier for this user');
	const icacls = join(system, 'icacls.exe');
	// Reset explicit ACEs first (for example `BUILTIN\Administrators:(F)` expanded from
	// `CREATOR OWNER` under elevated Administrator tokens), then strip inherited ACEs so
	// only `*<sid>:F` remains.
	await run(icacls, [path, '/reset'], {
		windowsHide: true,
	});
	await run(icacls, [path, '/inheritance:r', '/grant:r', `*${sid}:F`], {
		windowsHide: true,
	});
	// Under an elevated Administrator token (such as GitHub Actions `windows-latest`), newly
	// created files default to `BUILTIN\Administrators` as owner rather than the user's SID;
	// explicitly set the file owner so the Rust host's strict `EqualSid(owner, TokenUser)` holds.
	await run(icacls, [path, '/setowner', `*${sid}`], {
		windowsHide: true,
	});
}

/**
 * A desktop file only its owner can read (phase 6 specification, 10.3; phase 5 specification, 4.2): mode 0600, and on
 * Windows created empty and restricted before anything is written into it. Removed first, since a mode applies only
 * when a file is created.
 */
async function writeOwnerOnly(
	path: string,
	text: string,
	platform: NodeJS.Platform | undefined
): Promise<void> {
	await mkdir(dirname(resolve(path)), { recursive: true });
	await rm(path, { force: true });
	if ((platform ?? process.platform) === 'win32') {
		await writeFile(path, '', { mode: 0o600, flag: 'wx' });
		await restrictToOwner(path);
		await writeFile(path, text, { flag: 'r+' });
	} else await writeFile(path, text, { mode: 0o600, flag: 'wx' });
}

/** `frame-src` becomes the sandbox origin or `'none'`, and nothing else in the CSP changes. */
export function withFrameSrc(html: string, frameSrc: string): string | undefined {
	const meta = /<meta\b(?=[^>]*http-equiv=["']Content-Security-Policy["'])[^>]*>/i.exec(html);
	const content = meta && /\bcontent="([^"]*)"/.exec(meta[0]);
	if (!meta || !content) return undefined;
	const policy = content[1] as string;
	const directive = `frame-src ${frameSrc}`;
	const next = /(^|;\s*)frame-src\b[^;]*/.test(policy)
		? policy.replace(/(^|;\s*)frame-src\b[^;]*/, (_all, lead: string) => `${lead}${directive}`)
		: /;\s*object-src\b/.test(policy)
			? policy.replace(/;\s*object-src\b/, (found) => `; ${directive}${found}`)
			: `${policy}; ${directive}`;
	const tag = meta[0].replace(content[0], () => `content="${next}"`);
	return `${html.slice(0, meta.index)}${tag}${html.slice(meta.index + meta[0].length)}`;
}

/**
 * A different `workspace.id` from the one `--out` last held (4.2): a browser's records are under the
 * old one. A warning, since the deployer may mean it.
 */
async function workspaceChange(out: string, id: string): Promise<DeploymentFinding | undefined> {
	let previous: unknown;
	try {
		previous = JSON.parse(await readFile(join(out, 'deployment.json'), 'utf8'));
	} catch {
		return undefined;
	}
	const before = (previous as { workspace?: { id?: unknown } } | null)?.workspace?.id;
	if (typeof before !== 'string' || before === id) return undefined;
	return {
		code: 'DEPLOYMENT_WORKSPACE_CHANGED',
		key: 'workspace.id',
		message: `The workspace was \`${before}\` and is now \`${id}\`: what a browser holds under \`${before}\` is stranded there.`,
		suggestion: `Keep \`workspace.id = "${before}"\` unless you mean to start a new workspace.`,
	};
}

function pathRefusal(key: string, message: string, suggestion: string): DeploymentFinding {
	return { code: 'DEPLOYMENT_PATH_INVALID', key, message, suggestion };
}

/** Refuses paths that would destroy or serve what they must not, before anything is touched. */
async function pathRefusals(
	options: WriteDeploymentOptions,
	dist: string,
	out: string,
	deployment: DeploymentV1 | DeploymentV2 | DeploymentV3 | DeploymentV4 | DeploymentV5,
	instances: readonly InstanceEffect[],
	packs: readonly ResolvedPackEffect[]
): Promise<DeploymentFinding[]> {
	const found: DeploymentFinding[] = [];
	if (!existsSync(join(dist, 'index.html'))) {
		found.push(
			pathRefusal('--dist', '`--dist` holds no `index.html`.', "Run the web host's `vite build`.")
		);
	}
	const secrets = await secretPaths(options.config, deployment);
	const appDirs = await Promise.all(instances.map(({ directory }) => realish(directory)));
	const packDirs = await Promise.all(packs.map(({ directory }) => realish(directory)));
	const packages = [...appDirs, ...packDirs];
	if (secrets.some((secret) => isWithin(secret, dist))) {
		found.push(
			pathRefusal(
				'--dist',
				'`--dist` holds the deployment file or a credential, and it is served whole.',
				'Keep them outside it.'
			)
		);
	}
	for (const [index, instance] of instances.entries()) {
		const appDir = appDirs[index] as string;
		if (secrets.some((secret) => isWithin(secret, appDir))) {
			found.push(
				pathRefusal(
					appKey(instance.id, '/package'),
					'This package holds the deployment file or a credential, and it is served whole.',
					'Keep them outside every package; `loam app pack` writes a package of its own.'
				)
			);
		}
	}
	for (const [index, pack] of packs.entries()) {
		const packDir = packDirs[index] as string;
		if (secrets.some((secret) => isWithin(secret, packDir))) {
			found.push(
				pathRefusal(
					`packs.${pack.id}.path`,
					'This agent pack directory holds the deployment file or a credential.',
					'Keep deployment files and credentials outside every pack directory.'
				)
			);
		}
	}
	// Prevent raw pack source files (`.mcp.json`, scripts, etc.) from being published via `--dist` or an app package (T42).
	for (const [index, pack] of packs.entries()) {
		const packDir = packDirs[index] as string;
		if (isWithin(packDir, dist) || isWithin(dist, packDir)) {
			found.push(
				pathRefusal(
					`packs.${pack.id}.path`,
					`Agent pack \`${pack.id}\` overlaps \`--dist\`, which is copied whole and would publish raw pack files or \`.mcp.json\`.`,
					'Keep agent pack source directories outside `--dist`.'
				)
			);
		}
		if (appDirs.some((appDir) => isWithin(packDir, appDir) || isWithin(appDir, packDir))) {
			found.push(
				pathRefusal(
					`packs.${pack.id}.path`,
					`Agent pack \`${pack.id}\` overlaps a packaged app directory, which is copied whole and would publish raw pack files or \`.mcp.json\`.`,
					'Keep agent pack source directories outside every app package directory.'
				)
			);
		}
	}
	if (
		[...secrets, dist, ...packages].some((path) => isWithin(path, out)) ||
		[dist, ...packages].some((path) => isWithin(out, path))
	) {
		found.push(
			pathRefusal(
				'--out',
				'`--out` overlaps `--dist`, the deployment file, a credential or a package.',
				'Write to a directory of its own.'
			)
		);
	}
	if (!(await replaceable(out))) {
		found.push(
			pathRefusal(
				'--out',
				'`--out` holds files `loam deployment write` did not write.',
				'Choose an empty directory; an earlier deployment there is replaced.'
			)
		);
	}
	if (options.mountsOut) {
		// A link there is replaced at its own path, so both where it points and where it is must be safe.
		const direct = resolve(options.mountsOut);
		const places = [await realish(direct), join(await realish(dirname(direct)), basename(direct))];
		const served = [out, dist, ...packages];
		if (
			places.some(
				(place) => secrets.includes(place) || served.some((directory) => isWithin(place, directory))
			)
		) {
			found.push(
				pathRefusal(
					'--mounts-out',
					'`--mounts-out` is inside what is served, or would replace the deployment file or a credential.',
					'Write it outside `--out`, `--dist` and every package: it holds credentials.'
				)
			);
		}
	}
	if (options.modelsOut) {
		const direct = resolve(options.modelsOut);
		const places = [await realish(direct), join(await realish(dirname(direct)), basename(direct))];
		const served = [out, dist, ...packages];
		const mounts = options.mountsOut
			? [resolve(options.mountsOut), await realish(resolve(options.mountsOut))]
			: [];
		if (
			places.some(
				(place) =>
					secrets.includes(place) ||
					mounts.some((mount) => samePath(mount, place, options.platform)) ||
					served.some((directory) => isWithin(place, directory))
			)
		) {
			found.push(
				pathRefusal(
					'--models-out',
					'`--models-out` is inside what is served, or would replace `--mounts-out`, the deployment file or a credential.',
					'Write it beside `mounts.json`, outside `--out`, `--dist` and every package.'
				)
			);
		}
	}
	if (options.skillsOut) {
		const skillsOut = await realish(options.skillsOut);
		const served = [out, dist, ...packages];
		if (
			secrets.some((secret) => isWithin(secret, skillsOut) || isWithin(skillsOut, secret)) ||
			served.some((directory) => isWithin(skillsOut, directory) || isWithin(directory, skillsOut))
		) {
			found.push(
				pathRefusal(
					'--skills-out',
					'`--skills-out` overlaps `--out`, `--dist`, a package, or a credential.',
					'Write private skill files to a dedicated directory outside `--out`.'
				)
			);
		}
		if (!(await replaceable(skillsOut))) {
			found.push(
				pathRefusal(
					'--skills-out',
					'`--skills-out` holds files `loam deployment write` did not write.',
					'Choose an empty directory; an earlier skill store there is replaced.'
				)
			);
		}
	}
	return found;
}

/** Two paths naming one file: on Windows and macOS, whose volumes ignore case by default, compared without it. */
function samePath(a: string, b: string, platform: NodeJS.Platform | undefined): boolean {
	const folds =
		(platform ?? process.platform) === 'win32' || (platform ?? process.platform) === 'darwin';
	return folds ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** What will be copied, listed first, so a problem found here costs nothing. A link leaving is skipped. */
async function planCopy(
	from: string,
	key: string,
	exclude?: ReadonlySet<string>
): Promise<{ copies: Array<{ source: string; path: string }>; skipped: DeploymentFinding[] }> {
	const root = await realish(from);
	const skipped: DeploymentFinding[] = [];
	const copies = await listCopy(root, {
		root,
		...(exclude && exclude.size > 0 ? { exclude } : {}),
		onEscape() {
			skipped.push({
				code: 'APP_PACKAGE_LINK_SKIPPED',
				key,
				message: 'A symbolic link here leaves it, leads to nothing or loops, and was not copied.',
				suggestion: 'Remove the link; `loam app pack` refuses one.',
			});
		},
	});
	return { copies, skipped };
}

/** Writes pre-validated skill bytes under `root/<skill.path>/<file>`, creating dirs at `dirMode` and files at `fileMode`. */
async function writeValidatedSkills(
	root: string,
	skills: readonly ValidatedSkill[],
	dirMode?: number,
	fileMode?: number
): Promise<void> {
	for (const skill of skills) {
		for (const file of skill.files) {
			const target = join(root, ...skill.path.split('/'), ...file.path.split('/'));
			await mkdir(dirname(target), {
				recursive: true,
				...(dirMode !== undefined ? { mode: dirMode } : {}),
			});
			await writeFile(target, file.bytes, fileMode !== undefined ? { mode: fileMode } : undefined);
		}
	}
}

export async function writeDeployment(
	options: WriteDeploymentOptions
): Promise<WriteDeploymentResult> {
	const analysis =
		options.analysis ??
		(await analyzeDeployment(options.config, {
			...(options.sandboxOrigin === undefined ? {} : { sandboxOrigin: options.sandboxOrigin }),
			...(options.host === undefined ? {} : { host: options.host }),
			desktop: options.platform === undefined ? {} : { platform: options.platform },
		}));
	const warnings = [...analysis.instanceRefusals, ...analysis.warnings];
	const stop = (refusals: DeploymentFinding[]): WriteDeploymentResult => ({
		ok: false,
		refusals,
		warnings,
	});
	if (analysis.refusals.length > 0 || !analysis.deployment) return stop(analysis.refusals);
	const desktop = analysis.host === 'desktop';
	const dist = await realish(options.dist);
	const out = await realish(options.out);
	const paths = await pathRefusals(
		options,
		dist,
		out,
		analysis.deployment,
		analysis.instances,
		analysis.packs
	);
	if (paths.length > 0) return stop(paths);
	const checked = checkedProjection(
		projectionOf(
			analysis.deployment,
			analysis.instances,
			analysis.workspace,
			analysis.instanceRefusals,
			analysis.identity,
			analysis.host,
			analysis.packs
		)
	);
	if (!checked.ok) return stop(checked.refusals);
	const { projection } = checked;
	const changed = await workspaceChange(out, projection.workspace.id);
	if (changed) warnings.push(changed);
	// A model provider needs the Rust host's `models.json`, which only the desktop's host reads (4.2).
	if (analysis.models.length > 0 && !options.modelsOut) {
		return stop([
			pathRefusal(
				'--models-out',
				'A desktop copilot with a provider but `test` needs `--models-out`: the Rust host reads its providers there.',
				'Add `--models-out <app data>/models.json`, beside `--mounts-out`.'
			),
		]);
	}
	if (options.modelsOut && !desktop) {
		return stop([
			pathRefusal(
				'--models-out',
				'Only the desktop has a host that reads `models.json`.',
				'Drop `--models-out`, or write the deployment with `--host desktop`.'
			),
		]);
	}
	const hosted = analysis.host === 'hosted';
	const refusedIds = new Set(
		projection.apps.filter((app) => app.boot?.refusal != null).map((app) => app.instance)
	);
	const hasHostedSkills = analysis.instances.some(
		(effect) =>
			effect.packaged && !refusedIds.has(effect.id) && effect.skills && effect.skills.length > 0
	);
	if (hosted && hasHostedSkills && !options.skillsOut) {
		return stop([
			pathRefusal(
				'--skills-out',
				'A hosted deployment with app skills needs `--skills-out`: skill files must be written outside `--out` so they are never served anonymously.',
				'Add `--skills-out <dir>` pointing to a private directory outside `--out`.'
			),
		]);
	}
	if (options.skillsOut && !hosted) {
		return stop([
			pathRefusal(
				'--skills-out',
				'Only a hosted deployment writes private skill files to `--skills-out`.',
				'Drop `--skills-out`, or write the deployment with `--host hosted`.'
			),
		]);
	}
	// The sandbox origin frames a view, a mounted instance's `ui://` view (phase 5 specification, 9.3; D169), the
	// copilot's runtime (3.2) and the renderer frame of a worker app (phase 7 specification, 3.2). The builder opens a
	// draft as a worker app in any shell, whatever the deployment lists, so `frame-src` names the sandbox origin
	// whenever the deployment sets one (phase 7, step 6). Without one it is `'none'`, and worker apps are unavailable.
	const frameSrc = projection.sandbox_origin ?? "'none'";
	const source = await readFile(join(dist, 'index.html'), 'utf8');
	const connected = desktop ? withDesktopConnectSrc(source) : source;
	if (connected === undefined) {
		return stop([
			pathRefusal(
				'--dist',
				"`--dist`'s `index.html` has no `connect-src 'self'` for the desktop's IPC sources.",
				"Run the web host's `vite build`."
			),
		]);
	}
	const framed = withFrameSrc(connected, frameSrc);
	if (framed === undefined) {
		return stop([
			pathRefusal(
				'--dist',
				"`--dist`'s `index.html` has no Content-Security-Policy to set `frame-src` in.",
				"Run the web host's `vite build`."
			),
		]);
	}

	const page = withBasePath(framed, analysis.basePath ?? '/');

	const host = await planCopy(dist, '--dist');
	const packages = await Promise.all(
		analysis.instances
			.filter(
				(effect) =>
					effect.packaged &&
					!(
						hosted &&
						refusedIds.has(effect.id) &&
						(effect.rawHasSkills || (effect.manifest?.skills?.length ?? 0) > 0)
					)
			)
			.map(async (effect) => {
				// Always exclude package-supplied `skills-index.json` and declared `[[skills]]` directories
				// (including raw paths from refused manifests) from generic `listCopy`: validated skill bytes
				// are written separately (never to `public/site` on `--host hosted`, and with a host-generated
				// `skills-index.json` on `--host desktop`).
				const excluded = new Set<string>([SKILLS_INDEX_FILE]);
				for (const rawPath of effect.rawSkillPaths ?? []) excluded.add(rawPath);
				for (const declared of effect.manifest?.skills ?? []) {
					const normalized = normalizeSkillRelPath(declared.path);
					if (normalized) excluded.add(normalized);
				}
				return {
					id: effect.id,
					effect,
					...(await planCopy(effect.directory, appKey(effect.id, '/package'), excluded)),
				};
			})
	);
	warnings.push(...host.skipped, ...packages.flatMap(({ skipped }) => skipped));

	await rm(out, { recursive: true, force: true });
	await mkdir(out, { recursive: true });
	await copyListed(host.copies, out);
	for (const { id, effect, copies } of packages) {
		const appOut = join(out, 'apps', id);
		await copyListed(copies, appOut);
		// For non-hosted deployments, write pre-validated skill bytes (no symlinks, strict UTF-8)
		// and host-generate `skills-index.json` on desktop (phase 8 specification, 2.2).
		if (!hosted && !refusedIds.has(id) && effect.skills && effect.skills.length > 0) {
			await writeValidatedSkills(appOut, effect.skills);
			if (desktop) {
				await writeFile(join(appOut, SKILLS_INDEX_FILE), buildSkillsIndexJson(effect.skills));
			}
		}
	}
	if (options.skillsOut) {
		const skillsOut = await realish(options.skillsOut);
		await rm(skillsOut, { recursive: true, force: true });
		const withSkills = packages.filter(
			({ id, effect }) => !refusedIds.has(id) && effect.skills && effect.skills.length > 0
		);
		if (withSkills.length > 0) {
			await mkdir(skillsOut, { recursive: true, mode: 0o700 });
			for (const { id, effect } of withSkills) {
				const instanceSkillsDir = join(skillsOut, id);
				await mkdir(instanceSkillsDir, { recursive: true, mode: 0o700 });
				await writeValidatedSkills(
					instanceSkillsDir,
					effect.skills as readonly ValidatedSkill[],
					0o700,
					0o600
				);
			}
			await writeFile(join(skillsOut, OUTPUT_MARKER), 'Written by loam deployment write.\n', {
				mode: 0o600,
			});
		}
	}
	// Stage-B sanitized pack manifests (phase 5 specification, 9.6): ONLY the sanitized `pack-manifest.json`
	// is written under `packs/<id>/` — NEVER raw pack files, `.mcp.json`, scripts, or `suggestedToml`.
	for (const pack of analysis.packs) {
		const packOut = join(out, 'packs', pack.id);
		await mkdir(packOut, { recursive: true });
		await writeFile(join(packOut, 'pack-manifest.json'), pack.manifestText);
	}
	await writeFile(join(out, 'deployment.json'), `${JSON.stringify(projection, null, '\t')}\n`);
	await writeFile(join(out, 'index.html'), page);
	// For a static host that answers a missing path with `404.html` and nothing else (6.2).
	await writeFile(join(out, '404.html'), page);
	await writeFile(join(out, OUTPUT_MARKER), 'Written by loam deployment write.\n');
	if (options.mountsOut) {
		await mkdir(dirname(resolve(options.mountsOut)), { recursive: true });
		// Removed first, since a mode applies only when a file is created.
		await rm(options.mountsOut, { force: true });
		// A desktop deployment adds its `stdio` entries (10.4); every other kind has none.
		const mounts: Array<MountAccess | StdioMountAccess> = [
			...analysis.mounts,
			...analysis.stdioMounts,
		];
		// And the desktop's inbound switch (10.8, D137): on unless `[host] inbound = false`, read by the Rust host alone.
		const inbound =
			analysis.deployment?.deployment_version === 4 || analysis.deployment?.deployment_version === 5
				? analysis.deployment.host?.inbound !== false
				: true;
		const text = `${JSON.stringify(desktop ? { mounts, inbound } : { mounts }, null, '\t')}\n`;
		if (desktop) await writeOwnerOnly(options.mountsOut, text, options.platform);
		else await writeFile(options.mountsOut, text, { mode: 0o600, flag: 'wx' });
	}
	if (options.modelsOut) {
		// Each provider's kind, model, endpoint and key reference, never a key (4.2).
		const models: ModelAccess[] = analysis.models;
		await writeOwnerOnly(
			options.modelsOut,
			`${JSON.stringify({ providers: models }, null, '\t')}\n`,
			options.platform
		);
	}
	return {
		ok: true,
		out,
		projection,
		mounts: analysis.mounts,
		warnings,
		notices: analysis.notices,
	};
}
