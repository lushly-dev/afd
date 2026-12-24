/**
 * @fileoverview `readBoot`: what stage A reads of `deployment.json` (phase 2 specification, 2.2), in
 * first paint and holding no validator. Each field is checked as it is read. A boot record is for
 * display: the rail's text and a layout's first shape. Stage B reads the projection with
 * `readProjection` and each manifest with `readManifest`, and corrects whatever a record got wrong.
 * The one value stage A trusts further is `workspace.id`, so it is held to its pattern here.
 */

export interface BootRefusalV2 {
	code: string;
	message: string;
	suggestion: string;
}

export interface BootAppV2 {
	instance: string;
	app: string;
	title: string;
	kind: 'native' | 'view' | 'mounted';
	icon: string;
	order: number;
	scopeLevels: Array<'workspace' | 'project'>;
	rail: boolean;
	/** Whether the app has an experiment gate of its own, so stage A holds it out of the rail (#2111). */
	gated?: boolean;
	parts: string[];
	layout: unknown;
	refusal: BootRefusalV2 | null;
}

/** A way to sign in to a `provider` deployment (phase 3 specification, 2.2; D99). */
export type IdentityMethodV1 = 'passkey' | 'password' | `oidc:${string}`;

/**
 * A deployment's identity as its projection carries it (phase 3 specification, 2.1 and 2.2): `local`, a
 * personal store where every actor is a member and an owner, or `provider`, with the bound organization's
 * slug for display only, the provider's path relative to `site.base_path`, and the ways in.
 */
export type IdentityV1 =
	| { mode: 'local'; organization?: undefined }
	| { mode: 'provider'; organization: string; path: string; methods: IdentityMethodV1[] };

/** A copilot provider as the projection names it: never a key or an endpoint (phase 5 specification, 4.1). */
export interface CopilotProjectionProviderV1 {
	id: string;
	kind: 'anthropic' | 'openai' | 'openai-compatible' | 'test';
	model: string;
}

/** Version 4's `copilot`: the providers and the one a new session takes (phase 5 specification, 4.1). */
export interface CopilotProjectionV1 {
	default: string;
	providers: CopilotProjectionProviderV1[];
}

export interface BootProjectionV2 {
	generation: string;
	workspace: { id: string; name: string };
	apps: BootAppV2[];
	/** Version 3's `identity`; `readBoot` always sets it, `local` for a version 2 projection or none (2.2). */
	identity?: IdentityV1;
	/**
	 * Version 4's `copilot`, when it is exactly what `projection.v4.json` admits, and the sandbox origin its frame
	 * loads from (phase 5 specification, 3.2 and 4.1). Anything else reads as no copilot: the panel stays off.
	 */
	copilot?: { projection: CopilotProjectionV1; sandboxOrigin: string };
	/**
	 * True when stage B must read the projection though it may list no app: a version 5 one with agent packs (9.6), or the
	 * desktop's when it left a plugin out (#5670).
	 */
	hasPacks?: true;
	/**
	 * Whether a version 4 or 5 projection's `host` names `hosted` (phase 6 specification, 3.3). Only its kind is read
	 * here; stage B checks the rest. Given a boot, the kernel routes to a server only when this is true, so a port the
	 * host gives is never enough on its own (#3833). `readBoot` always sets it; a boot made without it is not hosted.
	 */
	hosted?: boolean;
}

const PROVIDER_ID = /^[a-z][a-z0-9-]{0,31}$/;
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/;
const PROVIDER_KINDS: ReadonlyArray<string> = ['anthropic', 'openai', 'openai-compatible', 'test'];
/** A sandbox origin, as the projection's pattern has it, or the desktop's scheme (phase 6 specification, 10.2). */
const SANDBOX_ORIGIN = /^(https?:\/\/[^/?#\s]+|loam-sandbox:\/\/localhost)$/;

/**
 * `value` when it is a copilot `projection.v4.json` admits, with its default naming one of its providers and no id
 * repeated; otherwise undefined. Both stages read it with this, so a copilot stage A starts is one stage B accepts.
 */
export function copilotOf(value: unknown): CopilotProjectionV1 | undefined {
	const table = recordOf(value);
	if (!table) return undefined;
	const { default: chosen, providers, ...rest } = table;
	if (Object.keys(rest).length > 0 || !Array.isArray(providers)) return undefined;
	if (providers.length === 0 || providers.length > 16) return undefined;
	const read: CopilotProjectionProviderV1[] = [];
	for (const entry of providers) {
		const provider = recordOf(entry);
		if (!provider) return undefined;
		const { id, kind, model, ...extra } = provider;
		if (
			Object.keys(extra).length > 0 ||
			typeof id !== 'string' ||
			!PROVIDER_ID.test(id) ||
			typeof kind !== 'string' ||
			!PROVIDER_KINDS.includes(kind) ||
			typeof model !== 'string' ||
			!MODEL_ID.test(model) ||
			read.some((seen) => seen.id === id)
		)
			return undefined;
		read.push({ id, kind: kind as CopilotProjectionProviderV1['kind'], model });
	}
	if (typeof chosen !== 'string' || !read.some(({ id }) => id === chosen)) return undefined;
	return { default: chosen, providers: read };
}

/** An instance id or app id, as the projection's schema has it. */
const ID = /^[a-z][a-z0-9]{0,31}$/;
/**
 * A workspace id (4.1), with the segments a deployment's own files use reserved (6.1). Those with a dot
 * or a `~` are off the pattern already.
 */
const WORKSPACE_ID = /^(?!(?:apps|assets|mounts|sandbox|p)$)[a-z0-9][a-z0-9-]{0,62}$/;
const ICON = /^[a-z][a-z0-9-]{0,30}\/[a-z0-9][a-z0-9-]{0,31}$/;

type Unchecked = Record<string, unknown>;

/** `value` when it is a plain object, else undefined, so a field of it can be read. */
const recordOf = (value: unknown): Unchecked | undefined =>
	typeof value === 'object' && value !== null && !Array.isArray(value)
		? (value as Unchecked)
		: undefined;

const text = (value: unknown, max: number): string | undefined =>
	typeof value === 'string' && value.length > 0 && value.length <= max ? value : undefined;

const integer = (value: unknown): number | undefined =>
	Number.isSafeInteger(value) ? (value as number) : undefined;

/** `value` when it is one of the space-separated `allowed`. */
const oneOf = (value: unknown, allowed: string): string | undefined =>
	typeof value === 'string' && allowed.split(' ').includes(value) ? value : undefined;

/** The first of each value from `allowed`, or undefined when the list holds anything else. */
function members(value: unknown, allowed: string): string[] | undefined {
	return Array.isArray(value) && value.every((item) => oneOf(item, allowed))
		? [...new Set(value as string[])]
		: undefined;
}

/** One entry, or undefined when its `instance` or `app` would name a layout id or a record wrongly. */
function appOf(value: unknown): BootAppV2 | undefined {
	const entry = recordOf(value);
	const instance = entry?.instance;
	const app = entry?.app;
	if (
		typeof instance !== 'string' ||
		!ID.test(instance) ||
		typeof app !== 'string' ||
		!ID.test(app)
	) {
		return undefined;
	}
	const boot = recordOf(entry?.boot) ?? {};
	const refusal = recordOf(boot.refusal);
	const { code, message, suggestion } = refusal ?? {};
	return {
		instance,
		app,
		title: text(boot.title, 80) ?? text(entry?.title, 80) ?? instance,
		kind: (oneOf(boot.kind, 'native view mounted') ?? 'native') as BootAppV2['kind'],
		icon: typeof boot.icon === 'string' && ICON.test(boot.icon) ? boot.icon : 'system/folder',
		order: integer(boot.order) ?? integer(entry?.order) ?? 100,
		scopeLevels: (members(boot.scope_levels, 'workspace project')?.length
			? members(boot.scope_levels, 'workspace project')
			: ['workspace']) as BootAppV2['scopeLevels'],
		rail: typeof boot.rail === 'boolean' ? boot.rail : true,
		...(boot.gated === true ? { gated: true } : {}),
		parts: members(boot.parts, 'sidebar inspector panel') ?? [],
		layout: recordOf(boot.layout) ?? {},
		refusal:
			typeof code === 'string' && typeof message === 'string' && typeof suggestion === 'string'
				? { code, message, suggestion }
				: null,
	};
}

/**
 * Stage A's reading of a version 3 projection's `identity` (2.1): `local` only when there is none or it is
 * exactly `{ mode: 'local' }`; anything else is `provider`, signed out until a session is proved, the
 * stricter mode. Its fields are not checked here: they are for display, and stage B's `readProjection`
 * refuses a malformed one. So nothing malformed boots as `local`, and first paint holds no full check (13).
 */
const bootIdentity = (value: unknown): IdentityV1 =>
	// One key, so its JSON has one spelling: exactly `{ mode: 'local' }`.
	value === undefined || JSON.stringify(value) === '{"mode":"local"}'
		? { mode: 'local' }
		: ({ ...recordOf(value), mode: 'provider' } as IdentityV1);

/**
 * Undefined when `raw` is not a version 2, 3, 4 or 5 projection at all. Of a version 4 projection's `host`, only
 * whether its kind is `hosted` is read (`hosted`); the rest is stage B's (phase 6 specification, 14). Its `copilot` is read whole or not at all
 * (`copilotOf`). Each field is checked as it is read, as
 * `unavailableApps` did: a display field out of shape takes its default, after the entry's own `title`
 * and `order` where it has them, and the entry stays listed,
 * since stage B will refuse it with its reason. An entry whose `instance` or `app` fails its pattern,
 * or repeats an instance, is dropped. A `workspace.id` off its pattern makes the whole result undefined.
 */
export function readBoot(raw: unknown): BootProjectionV2 | undefined {
	const projection = recordOf(raw);
	const workspace = recordOf(projection?.workspace);
	const id = workspace?.id;
	const version = projection?.deployment_version;
	const v = version === 2 || version === 3 || version === 4 || version === 5 ? version : 0;
	const identity = v >= 3 ? bootIdentity(projection?.identity) : { mode: 'local' as const };
	if (
		!projection ||
		v === 0 ||
		!Array.isArray(projection.apps) ||
		typeof id !== 'string' ||
		!WORKSPACE_ID.test(id) ||
		(v >= 5 && id === 'packs')
	) {
		return undefined;
	}
	const seen = new Set<string>();
	const apps: BootAppV2[] = [];
	for (const entry of projection.apps) {
		const app = appOf(entry);
		if (!app || seen.has(app.instance)) continue;
		seen.add(app.instance);
		apps.push(app);
	}
	const copilot = v >= 4 ? copilotOf(projection.copilot) : undefined;
	const sandboxOrigin = projection.sandbox_origin;
	return {
		generation: typeof projection.generation === 'string' ? projection.generation : '',
		workspace: { id, name: text(workspace?.name, 80) ?? id },
		apps,
		identity,
		hosted: v >= 4 && recordOf(projection.host)?.kind === 'hosted',
		...(copilot && typeof sandboxOrigin === 'string' && SANDBOX_ORIGIN.test(sandboxOrigin)
			? { copilot: { projection: copilot, sandboxOrigin } }
			: {}),
		...(((v === 5 ? projection.packs : recordOf(projection.host)?.unreadable_plugins) as unknown[])
			?.length
			? { hasPacks: true as const }
			: {}),
	};
}
