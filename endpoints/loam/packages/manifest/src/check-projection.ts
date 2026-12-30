/**
 * @fileoverview The browser projection's check, versions 2 to 5 (phase 3 specification, 2.2; phase 6
 * specification, 3.3). The web host runs it on
 * `deployment.json` in stage B (phase 2 specification, 2.2); its schema has no key for a location, a
 * credential or a command line. What the schema refuses comes back unmapped, so the page loads the
 * refusal mapping (`refusals.ts`) only when a projection is refused (#3143); `readProjection` maps it at once.
 */

import { optionalRefusals } from './approvals-rules.js';
import { callerIdentityOf, isWorkspaceFolder } from './naming.js';
import { keyOf } from './pointers.js';
import { PACK_ID_PATTERN, PACK_SEMVER_PATTERN } from './read-pack.js';
import type { DeploymentRefusal, ProjectionRead, ProjectionV5 } from './types.js';
import { validateProjection } from './validate.generated.js';
import type { ValidatorError } from './validator-errors.js';

/** A projection the schema refused, before `projectionRefused` (`refusals.ts`) maps it to refusals. */
export interface ProjectionSchemaErrors {
	ok: false;
	schemaErrors: ValidatorError[];
}

/** The bound organization's slug, as the deployment file has it (2.2). */
const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** `path` relative to `site.base_path`: no leading `/`, no `.` or `..` segment (2.2). */
const AUTH_PATH = /^(?!(.*\/)?\.\.?(\/|$))[A-Za-z0-9._~-]+(\/[A-Za-z0-9._~-]+)*$/;
const METHOD = /^(passkey|password|oidc:[a-z0-9][a-z0-9-]{0,31})$/;

/**
 * Whether a version 3 projection's `identity` is one `projection.v3.json` admits (2.2): none, exactly
 * `{ mode: 'local' }`, or `provider` with its slug, path and methods and no other key. Stage B's alone:
 * stage A boots anything but an exact `local` as `provider` (`readBoot`).
 */
function admitted(value: unknown): boolean {
	if (value === undefined) return true;
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
	const { mode, organization, path, methods, ...rest } = value as Record<string, unknown>;
	if (Object.keys(rest).length > 0) return false;
	if (mode === 'local') return organization === path && path === methods && methods === undefined;
	return (
		mode === 'provider' &&
		typeof organization === 'string' &&
		SLUG.test(organization) &&
		typeof path === 'string' &&
		AUTH_PATH.test(path) &&
		Array.isArray(methods) &&
		methods.length > 0 &&
		new Set(methods).size === methods.length &&
		methods.every((method) => typeof method === 'string' && METHOD.test(method))
	);
}

/**
 * Whether a version 4 projection's `host` is one `projection.v4.json` admits (phase 6 specification, 3.3):
 * none, or a kind, with `kernel: 'api/kernel'` exactly when the kind is `hosted`, and no other key but `skills`; in the
 * desktop's version 4 alone, `unreadable_plugins` (#5670): the plugins it left out, at least one and none twice; and in
 * version 5 of a static host alone, `keys: true` (#6509).
 */
function hostAdmitted(value: unknown, version: unknown): boolean {
	if (value === undefined) return true;
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
	const {
		kind,
		kernel,
		skills,
		keys,
		unreadable_plugins: unreadable,
		...rest
	} = value as Record<string, unknown>;
	if (Object.keys(rest).length > 0) return false;
	if (skills !== undefined && typeof skills !== 'boolean') return false;
	if (keys !== undefined && (keys !== true || version !== 5 || kind !== 'static')) return false;
	if (unreadable !== undefined) {
		if (version !== 4 || kind !== 'desktop' || !Array.isArray(unreadable)) return false;
		if (unreadable.length === 0 || new Set(unreadable).size !== unreadable.length) return false;
		if (!unreadable.every((id) => typeof id === 'string' && PLUGIN_ID.test(id))) return false;
	}
	if (kind === 'hosted') return kernel === 'api/kernel';
	return (kind === 'static' || kind === 'desktop') && kernel === undefined;
}

/** `pluginId` in `loam-plugin.v1.json`. */
const PLUGIN_ID = /^[a-z][a-z0-9-]{0,31}$/;
const PROVIDER_ID = /^[a-z][a-z0-9-]{0,31}$/;
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/;
const PROVIDER_KINDS: ReadonlyArray<unknown> = ['anthropic', 'openai', 'openai-compatible', 'test'];

/**
 * Whether a version 4 projection's `copilot` is one `readBoot`'s `copilotOf` reads (phase 5 specification, 4.1): 1 to
 * 16 providers of an id, a kind and a model and no other key, ids once each, and a `default` naming one. Written
 * again here rather than imported, so stage B shares no module with first paint, which would part `read-boot` into a
 * chunk of its own; `copilot.test.ts` holds the two to the same answers.
 */
function copilotAdmitted(value: unknown): boolean {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
	const { default: chosen, providers, ...rest } = value as Record<string, unknown>;
	if (Object.keys(rest).length > 0 || !Array.isArray(providers)) return false;
	if (providers.length === 0 || providers.length > 16) return false;
	const ids = new Set<string>();
	for (const entry of providers) {
		if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return false;
		const { id, kind, model, ...extra } = entry as Record<string, unknown>;
		if (
			Object.keys(extra).length > 0 ||
			typeof id !== 'string' ||
			!PROVIDER_ID.test(id) ||
			ids.has(id) ||
			!PROVIDER_KINDS.includes(kind) ||
			typeof model !== 'string' ||
			!MODEL_ID.test(model)
		)
			return false;
		ids.add(id);
	}
	return typeof chosen === 'string' && ids.has(chosen);
}

const SHA256_HEX = /^[0-9a-f]{64}$/;
const PROJECT_SLUG = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Whether a version 5 projection's `packs` array matches `projection.v5.json` (phase 5 specification, 9.6):
 * lightweight index rows only — no local path, env, command, credential or suggestedToml.
 */
function packsAdmitted(value: unknown): boolean {
	if (!Array.isArray(value) || value.length > 32) return false;
	const seen = new Set<string>();
	for (const entry of value) {
		if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return false;
		const {
			id,
			title,
			version,
			bundleSha256,
			manifestSha256,
			enabled,
			scopeLevels,
			projects,
			package: pkg,
			...extra
		} = entry as Record<string, unknown>;
		if (
			Object.keys(extra).length > 0 ||
			typeof id !== 'string' ||
			!PACK_ID_PATTERN.test(id) ||
			seen.has(id) ||
			typeof title !== 'string' ||
			title.length < 1 ||
			title.length > 80 ||
			typeof version !== 'string' ||
			!PACK_SEMVER_PATTERN.test(version) ||
			typeof bundleSha256 !== 'string' ||
			!SHA256_HEX.test(bundleSha256) ||
			typeof manifestSha256 !== 'string' ||
			!SHA256_HEX.test(manifestSha256) ||
			typeof enabled !== 'boolean' ||
			!Array.isArray(scopeLevels) ||
			scopeLevels.length === 0 ||
			new Set(scopeLevels).size !== scopeLevels.length ||
			!scopeLevels.every((level) => level === 'workspace' || level === 'project') ||
			typeof pkg !== 'string' ||
			pkg !== `packs/${id}/`
		)
			return false;
		if (projects !== undefined) {
			if (
				!Array.isArray(projects) ||
				new Set(projects).size !== projects.length ||
				!projects.every((slug) => typeof slug === 'string' && PROJECT_SLUG.test(slug))
			)
				return false;
		}
		seen.add(id);
	}
	return true;
}

/** As the validator would report a key the check reads by hand: `DEPLOYMENT_INVALID`, keyed by it. */
function refusedAt(key: 'identity' | 'host' | 'copilot' | 'packs'): ProjectionSchemaErrors {
	const error = { instancePath: `/${key}`, keyword: key, message: 'is invalid', params: {} };
	return { ok: false, schemaErrors: [error] };
}

/**
 * `apps` with each mounted entry's `trusted = true` (#5633) removed; any other stays, for the validator to refuse. A
 * projection holds it only when true, so `false` is refused as any unknown key is.
 */
function withoutTrusted(apps: unknown[]): unknown[] {
	return apps.map((app) => {
		const { trusted, ...base } = (app ?? {}) as { trusted?: unknown; transport?: unknown };
		return trusted === true && base.transport ? base : app;
	});
}

/**
 * `apps` with each mounted entry's valid `caller_identity`, and the `plugin` written with it, removed; any other stays,
 * for the validator to refuse. On a hosted deployment, whose relay sends the account alone, only `account` is valid.
 */
function withoutCallerIdentity(apps: unknown, hosted: boolean): unknown {
	if (!Array.isArray(apps)) return apps;
	return apps.map((app) => {
		if (!app || typeof app !== 'object' || !Object.hasOwn(app, 'caller_identity')) return app;
		const { caller_identity, plugin, ...base } = app;
		const named = callerIdentityOf(caller_identity);
		return named &&
			!(hosted && (named.includes('calling-app') || plugin !== undefined)) &&
			(plugin === undefined || (typeof plugin === 'string' && PLUGIN_ID.test(plugin))) &&
			base.transport &&
			(base.boot === undefined || base.boot?.kind === 'mounted')
			? base
			: app;
	});
}

/**
 * Checks versions 2 to 5. The generated validator is version 2's; a version 3 projection adds `identity`,
 * version 4 adds `host` and `copilot`, and version 5 adds lightweight `packs` index rows (phase 5 specification, 9.6).
 */
export function checkProjection(json: unknown): ProjectionRead | ProjectionSchemaErrors {
	let checked = json;
	const { identity, host, copilot, packs, ...rest } = (json ?? {}) as Record<string, unknown>;
	const version = rest.deployment_version;
	if (version === 3 || version === 4 || version === 5) {
		if (!admitted(identity)) return refusedAt('identity');
		if (version === 3 ? host !== undefined : !hostAdmitted(host, version)) return refusedAt('host');
		if (copilot !== undefined && (version === 3 || !copilotAdmitted(copilot)))
			return refusedAt('copilot');
		if (packs !== undefined && (version !== 5 || !packsAdmitted(packs))) return refusedAt('packs');
		if (
			version === 5 &&
			typeof rest.workspace === 'object' &&
			rest.workspace !== null &&
			(rest.workspace as { id?: unknown }).id === 'packs'
		) {
			const error = {
				instancePath: '/workspace/id',
				keyword: 'not',
				message: 'must NOT be valid',
				params: {},
			};
			return { ok: false, schemaErrors: [error] };
		}
		// The shared v2 validator knows nothing of v5 folder grants. Check them before removing them from its copy.
		if (version === 5 && Array.isArray(rest.apps)) {
			rest.apps = rest.apps.map((app) => {
				if (
					!app ||
					typeof app !== 'object' ||
					Array.isArray(app) ||
					!Object.hasOwn(app, 'workspace_folder')
				)
					return app;
				const { workspace_folder, ...base } = app;
				return isWorkspaceFolder(workspace_folder) &&
					base.transport &&
					(base.boot === undefined || base.boot?.kind === 'mounted')
					? base
					: app;
			});
			rest.apps = withoutTrusted(rest.apps as unknown[]);
		}
		// Nor of caller identity (#5639): on a mounted entry, in version 4 on the desktop alone, whose own materializer
		// writes it (a hand-written file takes it from version 5).
		const kind = (host as { kind?: unknown } | undefined)?.kind;
		if ((version === 5 || (version === 4 && kind === 'desktop')) && rest.apps)
			rest.apps = withoutCallerIdentity(rest.apps, kind === 'hosted');
		checked = { ...rest, deployment_version: 2 };
		if (
			rest.sandbox_origin === 'loam-sandbox://localhost' &&
			(host as { kind?: unknown } | undefined)?.kind === 'desktop'
		)
			checked = { ...rest, deployment_version: 2, sandbox_origin: null };
	}
	if (!validateProjection(checked))
		return { ok: false, schemaErrors: validateProjection.errors ?? [] };
	const projection = json as ProjectionV5;
	const refusals: DeploymentRefusal[] = [];
	const seen = new Set<string>();
	projection.apps.forEach((app, index) => {
		if (seen.has(app.instance)) {
			refusals.push({
				code: 'DEPLOYMENT_INVALID',
				key: keyOf(`/apps/${index}/instance`),
				message: `The instance \`${app.instance}\` is repeated.`,
				suggestion: 'Rewrite it with `loam deployment write`.',
			});
		}
		seen.add(app.instance);
		// N6: a preview's `optional`, as the deployment's reader refuses it, so the kernel never reads part of one.
		const commands = (app as { commands?: Record<string, { preview?: unknown } | undefined> })
			.commands;
		for (const [name, command] of Object.entries(commands ?? {})) {
			const preview = command?.preview as Parameters<typeof optionalRefusals>[1] | undefined;
			if (!preview?.optional) continue;
			optionalRefusals(name, preview, (code, pointer, message, suggestion) => {
				refusals.push({ code, key: keyOf(`/apps/${index}${pointer}`), message, suggestion });
			});
		}
	});
	return refusals.length > 0
		? { ok: false, refusals, warnings: [] }
		: { ok: true, projection, warnings: [] };
}
