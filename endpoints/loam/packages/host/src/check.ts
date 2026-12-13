/**
 * @fileoverview What `loam-host check` reports and `createLoamHost` refuses on (phase 6 specification,
 * 3.2 and 3.3), without starting: the server configuration's rules, its secrets and modes, and how it
 * meets the deployment file and the web host's build.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	analyzeDeployment,
	type DeploymentAnalysis,
	isWithin,
	realish,
} from '@lushly-dev/loam-deployment';
import { readServerConfig, type ServerConfigV1 } from '@lushly-dev/loam-manifest/server';
import { copilotEndpointAllowed } from '@lushly-dev/loam-manifest/validate';
import { backupsDirectory, backupsDirectoryFinding } from './backup.js';
import { PUBLIC_DIRECTORY, SKILLS_DIRECTORY } from './data.js';
import type { HostFinding } from './errors.js';
import { metaPolicy } from './headers.js';
import { validateSmtpUrl } from './mail.js';
import { accessFindings, type ResolvedSecrets, resolveSecrets } from './secrets.js';

type Deployment = NonNullable<DeploymentAnalysis['deployment']>;

/** Which host serves a deployment. Versions 1 to 3 have no `[host]` and read as `static` (3.3). */
export type HostKind = 'static' | 'hosted' | 'desktop';

/** The kind a deployment file declares: version 4's `[host] kind`, else `static` (3.3). */
export function hostKindOf(analysis: DeploymentAnalysis): HostKind {
	return analysis.host ?? 'static';
}

/** The identity mode a deployment file declares: version 3's `[identity] mode`, or `local` (phase 3's 2.1). */
export function identityModeOf(analysis: DeploymentAnalysis): 'local' | 'provider' {
	return analysis.identity?.mode ?? 'local';
}

/** The `oidc:<id>` sign-in methods a deployment names (version 3's `[identity] methods`). */
export function oidcMethodsOf(analysis: DeploymentAnalysis): string[] {
	const identity = analysis.identity;
	if (identity?.mode !== 'provider') return [];
	return identity.methods
		.filter((method) => method.startsWith('oidc:'))
		.map((method) => method.slice('oidc:'.length));
}

/**
 * Better Auth 1.7.26's environment variables that would change what Loam trusts (B1 of step 3's review; the
 * coordinator's decision of 2026-11-16): each widens or replaces a rule Loam sets from its own files, so the hosted
 * server does not run while one is set. `BETTER_AUTH_TRUSTED_ORIGINS` is always added to the trusted origins,
 * `BETTER_AUTH_SECRETS` replaces the `[auth]` secret, and `BETTER_AUTH_TELEMETRY` turns telemetry on whatever the
 * options say. The other variables Better Auth reads are pinned by `createLoamAuthOptions` (phase 3's 5.8).
 */
export const BETTER_AUTH_OVERRIDES: readonly string[] = Object.freeze([
	'BETTER_AUTH_TRUSTED_ORIGINS',
	'BETTER_AUTH_SECRETS',
	'BETTER_AUTH_TELEMETRY',
]);

/**
 * Whether Better Auth acts on a variable's value: any non-empty value, but for `BETTER_AUTH_TELEMETRY` only one it
 * reads as on, which is anything but `""`, `"0"` or `"false"` in any case (its `getBooleanEnvVar`; the final check's
 * NIT 1), since `=0` is the usual way to opt out of telemetry.
 */
function overrides(name: string, value: string | undefined): boolean {
	const set = value ?? '';
	if (name === 'BETTER_AUTH_TELEMETRY')
		return set !== '' && set !== '0' && set.toLowerCase() !== 'false';
	return set !== '';
}

/** One `HOST_ENV_OVERRIDE` per override variable set to a value Better Auth acts on. */
export function environmentFindings(environment: NodeJS.ProcessEnv): HostFinding[] {
	return BETTER_AUTH_OVERRIDES.filter((name) => overrides(name, environment[name])).map((name) => ({
		code: 'HOST_ENV_OVERRIDE',
		key: name,
		message: `\`${name}\` is set: Better Auth would take it over what the deployment and server configuration say.`,
		suggestion: `Unset ${name}: Loam takes its origins and secret only from the deployment and server configuration.`,
	}));
}

/** A deployment's `[[copilot.providers]]` (versions 4 and 5), each as the file declares it: none before version 4. */
export function copilotProvidersOf(
	analysis: DeploymentAnalysis
): ReadonlyArray<{ readonly id: string; readonly kind: string }> {
	const deployment = analysis.deployment as {
		copilot?: { providers?: { id: string; kind: string }[] };
	};
	return deployment?.copilot?.providers ?? [];
}

/** Whether a deployment has `[copilot]`, whose frame is served on the sandbox's origin (phase 5 specification, 10.2.2). */
export function hasCopilot(analysis: DeploymentAnalysis): boolean {
	return (analysis.deployment as { copilot?: unknown } | undefined)?.copilot !== undefined;
}

/**
 * `[copilot]` in the deployment file against `[copilot.<id>]` in the server's (phase 5 specification, 10.2.2), each a
 * `HOST_COPILOT_INVALID`: a real provider needs its table, `anthropic` and `openai` a key and no endpoint,
 * `openai-compatible` an allowed endpoint and an optional key, `test` no table, and no table may name no provider.
 */
function copilotFindings(server: ServerConfigV1, analysis: DeploymentAnalysis): HostFinding[] {
	const refusals: HostFinding[] = [];
	const tables = server.copilot ?? {};
	const refuse = (id: string, message: string, suggestion: string) =>
		refusals.push({ code: 'HOST_COPILOT_INVALID', key: `copilot.${id}`, message, suggestion });
	const named = new Set<string>();
	for (const { id, kind } of copilotProvidersOf(analysis)) {
		named.add(id);
		const table = Object.hasOwn(tables, id) ? tables[id] : undefined;
		if (kind === 'test') {
			if (table)
				refuse(
					id,
					`The deployment's \`${id}\` is the test provider, which takes no \`[copilot.${id}]\`.`,
					`Remove \`[copilot.${id}]\`.`
				);
			continue;
		}
		if (!table) {
			refuse(
				id,
				`The deployment's provider \`${id}\` has no \`[copilot.${id}]\`.`,
				kind === 'openai-compatible'
					? `Add \`[copilot.${id}]\` with its \`endpoint\`, and \`key_file\` (mode 0600) or \`key_env\` if the server takes a key.`
					: `Add \`[copilot.${id}]\` with \`key_file\` (mode 0600) or \`key_env\`.`
			);
			continue;
		}
		const keyed = table.key_file !== undefined || table.key_env !== undefined;
		if (kind === 'openai-compatible') {
			if (table.endpoint === undefined || !copilotEndpointAllowed(table.endpoint))
				refuse(
					id,
					table.endpoint === undefined
						? `\`[copilot.${id}]\` names no \`endpoint\` for its \`openai-compatible\` server.`
						: `\`[copilot.${id}]\`'s \`endpoint\` is not \`https\`, or \`http\` to 127.0.0.1 or ::1, with no user, query or fragment.`,
					"Set `endpoint` to the server's base URL, such as `https://models.example.com/v1`."
				);
			continue;
		}
		if (!keyed)
			refuse(
				id,
				`\`[copilot.${id}]\` names no key for its \`${kind}\` provider.`,
				'Add `key_file` (mode 0600) or `key_env`.'
			);
		if (table.endpoint !== undefined)
			refuse(
				id,
				`A \`${kind}\` provider has its kind's fixed endpoint, so \`[copilot.${id}]\` takes none.`,
				'Remove `endpoint`, or use `kind = "openai-compatible"` in the deployment file.'
			);
	}
	for (const id of Object.keys(tables)) {
		if (!named.has(id))
			refuse(
				id,
				`No provider of the deployment's \`[copilot]\` names \`[copilot.${id}]\`.`,
				`Remove \`[copilot.${id}]\`, or add a \`[[copilot.providers]]\` with \`id = "${id}"\` to the deployment file.`
			);
	}
	return refusals;
}

/**
 * A key shape matching `models.rs`'s `key_shaped` (8 to 4,096 printable ASCII chars without spaces, quotes or
 * backslashes). `checkHost` refuses any other (`HOST_COPILOT_INVALID`).
 */
export function keyShaped(value: string): boolean {
	if (value.length < 8 || value.length > 4096) return false;
	for (let at = 0; at < value.length; at += 1) {
		const code = value.charCodeAt(at);
		if (code < 0x21 || code > 0x7e || code === 0x22 || code === 0x5c) return false;
	}
	return true;
}

export interface CheckHostOptions {
	server: ServerConfigV1;
	/** The path of `loam.deployment.toml`. */
	deployment: string;
	/** The web host's `vite build` output; absent for `doctor`, which takes no `--dist`. */
	dist?: string;
	/**
	 * What will run: `start` refuses a `local` deployment (3.3, `HOST_IDENTITY_LOCAL`), and `serve`, what
	 * `createLoamHost` itself does for `start` and `dev`, does not.
	 */
	purpose: 'start' | 'serve';
	/** The development profile's: the deployment is read as if its `[sandbox] origin` were this one (5.1). */
	sandboxOrigin?: string;
	/** Optional precomputed analysis matching `deployment` and `sandboxOrigin`. */
	analysis?: DeploymentAnalysis;
	environment?: NodeJS.ProcessEnv;
}

export interface HostCheck {
	refusals: HostFinding[];
	warnings: HostFinding[];
	analysis?: DeploymentAnalysis;
	secrets?: ResolvedSecrets;
}

function deploymentFindings(
	server: ServerConfigV1,
	analysis: DeploymentAnalysis,
	options: CheckHostOptions
): { refusals: HostFinding[]; warnings: HostFinding[] } {
	const refusals: HostFinding[] = [];
	const warnings: HostFinding[] = [];
	const deployment = analysis.deployment as Deployment;
	const kind = hostKindOf(analysis);
	const mode = identityModeOf(analysis);
	// Only a version 4 file with `[host] kind = "hosted"`: a static deployment is never served by accident (3.3).
	if (kind !== 'hosted') {
		refusals.push({
			code: 'HOST_DEPLOYMENT_KIND',
			key: options.deployment,
			message: `This deployment is for a \`${kind}\` host, not the hosted server.`,
			suggestion:
				'Use a version 4 deployment file with `[host] kind = "hosted"`; a static deployment is served by any static host.',
		});
	}
	if (options.purpose === 'start' && mode === 'local') {
		refusals.push({
			code: 'HOST_IDENTITY_LOCAL',
			key: options.deployment,
			message:
				'A `local` deployment makes every actor an owner, so the hosted server does not start one.',
			suggestion:
				'Use `[identity] mode = "provider"`, or serve a personal shell from a static host or the desktop.',
		});
	}
	// A workspace id the hosted server answers at the top level (`api`, `mcp`, `mounts`, `.well-known`, the identity
	// path's first segment) is version 4's reader's `DEPLOYMENT_WORKSPACE_INVALID` or `DEPLOYMENT_IDENTITY_INVALID`
	// since step 3, so the analysis has refused it before here (step 1's obligation; its deviation 2).
	if (kind === 'hosted' && mode === 'provider') {
		// The provider's secret and its mail (step 1's deviation 5: both are optional for a `local` deployment).
		if (server.auth === undefined) {
			refusals.push({
				code: 'HOST_SECRET_UNAVAILABLE',
				key: 'auth',
				message:
					"A `provider` deployment needs the provider's secret, and the configuration has no `[auth]`.",
				suggestion:
					'Add `[auth]` with `secret_file` (mode 0600) or `secret_env`, at least 32 bytes.',
			});
		}
		if (server.mail === undefined) {
			refusals.push({
				code: 'HOST_CONFIG_INVALID',
				key: 'mail',
				message:
					'A `provider` deployment sends invitations and recovery links, and the configuration has no `[mail]`.',
				suggestion:
					'Add `[mail]` with `transport = "smtp"` (or `transport = "sink"` on `localhost`).',
			});
		}
	}
	const declared = deployment.sandbox?.origin;
	const configured = server.sandbox?.origin;
	if (configured !== undefined && declared !== configured) {
		refusals.push({
			code: 'HOST_SANDBOX_INVALID',
			key: 'sandbox.origin',
			message:
				declared === undefined
					? 'The deployment file names no `[sandbox] origin`, and the server configuration does.'
					: "`sandbox.origin` is not the deployment file's `[sandbox] origin`.",
			suggestion: 'Name the same origin in both files.',
		});
	} else if (configured === undefined && declared !== undefined) {
		refusals.push({
			code: 'HOST_SANDBOX_INVALID',
			key: 'sandbox',
			message: 'The deployment file names a `[sandbox] origin`, and the server serves none.',
			suggestion:
				"Add `[sandbox] origin` to the server configuration, the same origin as the deployment file's.",
		});
	} else if (
		configured === undefined &&
		(analysis.instances.some(({ rawKind }) => rawKind === 'view') || hasCopilot(analysis))
	) {
		refusals.push({
			code: 'HOST_SANDBOX_INVALID',
			key: 'sandbox',
			message: hasCopilot(analysis)
				? "The deployment has `[copilot]`, whose frame is served on the sandbox's origin, and the server serves no sandbox (D62)."
				: 'The deployment has a view app, and the server serves no sandbox (D62).',
			suggestion:
				'Add `[sandbox] origin` to both files: another site, such as `https://loam-sandbox.example.net`.',
		});
	}
	refusals.push(...copilotFindings(server, analysis));
	const methods = new Set(oidcMethodsOf(analysis));
	const tables = new Set(Object.keys(server.oidc ?? {}));
	for (const id of methods) {
		if (!tables.has(id)) {
			refusals.push({
				code: 'HOST_OIDC_INVALID',
				key: `oidc.${id}`,
				message: `The deployment's method \`oidc:${id}\` has no \`[oidc.${id}]\`.`,
				suggestion: `Add \`[oidc.${id}]\` with its issuer, client id and secret.`,
			});
		}
	}
	for (const id of tables) {
		if (!methods.has(id)) {
			refusals.push({
				code: 'HOST_OIDC_INVALID',
				key: `oidc.${id}`,
				message: `No sign-in method of the deployment names \`[oidc.${id}]\`.`,
				suggestion: `Remove \`[oidc.${id}]\`, or add \`oidc:${id}\` to the deployment's \`[identity] methods\`.`,
			});
		}
	}
	if ((analysis.basePath ?? '/') !== '/') {
		warnings.push({
			code: 'HOST_ORIGIN_SHARED',
			key: 'site.base_path',
			message:
				'One deployment per origin: the session cookie and the root `/.well-known/oauth-*` paths belong to the origin, so `base_path` serves a proxy that maps a path, never an origin shared with another application.',
			suggestion: 'Serve the deployment on an origin of its own, or keep the path a mapping only.',
		});
	}
	return { refusals, warnings };
}

/** Every secret file the server configuration names, by its key: never in anything the site is written from. */
function serverSecretFiles(server: ServerConfigV1): Array<{ key: string; path: string }> {
	const files: Array<{ key: string; path: string }> = [];
	if (server.auth?.secret_file) files.push({ key: 'auth', path: server.auth.secret_file });
	if (server.mail?.transport === 'smtp' && server.mail.smtp_url_file)
		files.push({ key: 'mail', path: server.mail.smtp_url_file });
	for (const [id, table] of Object.entries(server.oidc ?? {}))
		if (table.client_secret_file) files.push({ key: `oidc.${id}`, path: table.client_secret_file });
	for (const [id, table] of Object.entries(server.copilot ?? {}))
		if (table.key_file) files.push({ key: `copilot.${id}`, path: table.key_file });
	if (server.tls) files.push({ key: 'tls.key_file', path: server.tls.key_file });
	return files;
}

/**
 * A secret file inside `--dist` or an app's package would be copied into the public site, whatever its mode: refused as
 * `deployment write` refuses the deployment's own credentials there (`DEPLOYMENT_PATH_INVALID`).
 */
async function servedSecretFindings(
	server: ServerConfigV1,
	analysis: DeploymentAnalysis | undefined,
	dist: string | undefined
): Promise<HostFinding[]> {
	const roots = await Promise.all(
		[
			...(dist !== undefined ? [{ what: '`--dist`', path: dist }] : []),
			...(analysis?.instances ?? []).map(({ id, directory }) => ({
				what: `the package of \`${id}\``,
				path: directory,
			})),
		].map(async (root) => ({ ...root, path: await realish(root.path) }))
	);
	const findings: HostFinding[] = [];
	for (const { key, path } of serverSecretFiles(server)) {
		const real = await realish(path);
		const inside = roots.find((root) => isWithin(real, root.path));
		if (inside)
			findings.push({
				code: 'DEPLOYMENT_PATH_INVALID',
				key,
				message: `\`${key}\`'s file is inside ${inside.what}, which is served whole.`,
				suggestion: 'Keep every secret file outside `--dist` and every app package.',
			});
	}
	return findings;
}

/**
 * Where backups go (4.1), the default included: a directory itself, private like the data directory, and outside
 * everything that is served or rewritten.
 */
async function backupsFindings(
	server: ServerConfigV1,
	analysis: DeploymentAnalysis | undefined,
	dist: string | undefined
): Promise<HostFinding[]> {
	const directory = backupsDirectory(server);
	let access = await backupsDirectoryFinding(directory);
	if (!access && process.platform === 'win32' && existsSync(directory))
		[access] = accessFindings([{ path: directory, key: 'backups.directory', kind: 'directory' }]);
	const real = await realish(directory);
	const served = await Promise.all(
		[
			join(server.data, PUBLIC_DIRECTORY),
			join(server.data, SKILLS_DIRECTORY),
			...(dist !== undefined ? [dist] : []),
			...(analysis?.instances ?? []).map((instance) => instance.directory),
		].map(realish)
	);
	return [
		...(access ? [access] : []),
		...(served.some((root) => isWithin(real, root))
			? [
					{
						code: 'DEPLOYMENT_PATH_INVALID',
						key: 'backups.directory',
						message:
							'`backups.directory` is inside the written site, `--dist` or an app package, which are served.',
						suggestion:
							'Use a directory of its own, such as one on another volume, or remove the key to use `backups/` in the data directory.',
					},
				]
			: []),
	];
}

function distFindings(dist: string): HostFinding[] {
	const index = join(dist, 'index.html');
	if (!existsSync(index)) {
		return [
			{
				code: 'DEPLOYMENT_PATH_INVALID',
				key: '--dist',
				message: '`--dist` holds no `index.html`.',
				suggestion: "Run the web host's `vite build`.",
			},
		];
	}
	const policy = metaPolicy(readFileSync(index, 'utf8'));
	return policy.ok
		? []
		: [
				{
					code: 'DEPLOYMENT_PATH_INVALID',
					key: '--dist',
					message: `\`--dist\`'s \`index.html\` cannot carry its policy as a header: ${policy.reason}.`,
					suggestion: "Run the web host's `vite build`; its page holds phase 0's one policy.",
				},
			];
}

/** Every refusal and warning of 3.2 and 3.3 that step 1 builds, without starting or writing. */
export async function checkHost(options: CheckHostOptions): Promise<HostCheck> {
	const read = readServerConfig(options.server);
	if (!read.ok) return { refusals: read.refusals, warnings: read.warnings };
	const { server } = read;
	// Before anything else: an environment that would override the provider's trust (B1).
	const refusals: HostFinding[] = [...environmentFindings(options.environment ?? process.env)];
	const warnings: HostFinding[] = [...read.warnings];
	const resolved = resolveSecrets(server, options.environment);
	refusals.push(...resolved.refusals);
	// A model key the stream's redactor could miss is refused, never its value named (phase 5's 10.2.3 step 6).
	for (const [id, key] of Object.entries(resolved.secrets?.copilot ?? {}))
		if (!keyShaped(key))
			refusals.push({
				code: 'HOST_COPILOT_INVALID',
				key: `copilot.${id}`,
				message: `\`[copilot.${id}]\`'s key is not 8 to 4,096 printable ASCII characters without \`"\` or \`\\\`.`,
				suggestion:
					"Copy the key again from the provider's console, with no spaces or line breaks.",
			});
	if (server.mail?.transport === 'smtp' && resolved.secrets?.smtpUrl !== undefined) {
		const smtpChecked = validateSmtpUrl(resolved.secrets.smtpUrl);
		if (!smtpChecked.ok) refusals.push(smtpChecked.finding);
	}
	const analysis =
		options.analysis ??
		(await analyzeDeployment(
			options.deployment,
			options.sandboxOrigin === undefined ? {} : { sandboxOrigin: options.sandboxOrigin }
		));
	if (analysis.refusals.length > 0 || !analysis.deployment) {
		refusals.push(...analysis.refusals);
	} else {
		const found = deploymentFindings(server, analysis, options);
		refusals.push(...found.refusals);
		warnings.push(...found.warnings);
		// What the kernel will refuse at load; a write carries these, as `deployment write` does.
		warnings.push(...analysis.instanceRefusals, ...analysis.warnings);
	}
	if (options.dist !== undefined) refusals.push(...distFindings(options.dist));
	refusals.push(...(await servedSecretFindings(server, analysis, options.dist)));
	if (read.backups.enabled)
		refusals.push(...(await backupsFindings(server, analysis, options.dist)));
	return {
		refusals,
		warnings,
		analysis,
		...(resolved.secrets ? { secrets: resolved.secrets } : {}),
	};
}
