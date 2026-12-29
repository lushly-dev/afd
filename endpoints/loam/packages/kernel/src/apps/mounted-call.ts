/**
 * @fileoverview A mounted view's `tools/call` to its own instance (phase 5 specification, 9.3's amendment for #4860,
 * D239). The view names a tool as its server does; the kernel finds the command discovery registered for it and runs
 * it as the person's own call, so exposure, scope, approvals and the journal hold as they do for any call. Nothing but
 * this instance's catalog is looked in, so the view reaches no other app and no shell command.
 *
 * A picture travels inside the call, as a file argument the tool declares with `x-mcp-file` (MCP's draft for file
 * inputs), and so do plain bytes, such as a part of a recording, for a tool that asks for them (#6453). Its bytes are
 * checked here and set apart from the input, so the limits, the journal and the gates see the file's facts alone;
 * `mounted.ts` puts the bytes back as it sends the call.
 */

import type { CommandResult } from '@lushly-dev/afd-core';
import type { ScopeV1 } from '@lushly-dev/loam-sdk';
import type { CommandOwner, OwnCallV1 } from '../apps-runtime.js';
import type { KernelCallFields } from '../context-fields.js';
import type { LoamKernelErrorCode } from '../errors.js';
import { measureJson } from '../limits.js';
import type { McpToolCallResult } from '../types.js';
import { takeCall } from './call-rate.js';
import { claimsIdentity, refuseIdentityClaim } from './engine-account.js';
import { toolCallResult } from './handler-frame.js';
import { createLimitGuard } from './limit-guard.js';
import { bytesOf, imageOf, MOUNTED_ASSET_LIMITS, mimeOf } from './mounted-asset.js';
import type { CatalogCommandV1 } from './mounted-catalog.js';
import { VIEW_TASK } from './mounted-view-task.js';
import { ASKED, askedState } from './people-only.js';
import { refuseRequest } from './support.js';
import type { AppsHost } from './types.js';

/** The bytes a view's call carries, base64 by the argument each belongs to: never journaled, and never input. */
export const VIEW_FILES = Symbol('dev.loam/view-files');
type FilesV1 = ReadonlyMap<string, string>;

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

/** A mark MCP's draft puts on an argument that is a file, at the top of a tool's input schema. */
const FILE_MARK = 'x-mcp-file';

/** The type of bytes nobody looks into: a tool takes them where its mark's `accept` names it, in so many words. */
const PLAIN = 'application/octet-stream';

const LOCAL_REF = /^#\/(\$defs|definitions)\/([^/]+)$/;

/** A property or a shared definition of a schema, and those that refer to it. */
interface Place {
	schema: unknown;
	from: Place[];
	/** Whether a mark that holds for it names plain bytes. Undefined: it is no file. */
	plain?: boolean;
}

/**
 * The arguments `schema` declares as files, each with whether it takes plain bytes too: its own top-level properties
 * marked `x-mcp-file`, themselves or through a local `$ref` or a branch, as a shared or a nullable one is. A mark on the
 * argument itself holds over what it refers to. Of several it leads to, one that names plain bytes holds.
 *
 * Each definition is read once, and a mark then goes back to all that lead to it. So definitions that refer to each
 * other hide no mark, and a schema that refers to itself many times over costs no more than its size.
 */
export function fileArgumentsOf(schema: unknown): Map<string, boolean> {
	if (!isRecord(schema) || !isRecord(schema.properties)) return new Map();
	const definition = (ref: string): unknown => {
		const [, group = '', key = ''] = LOCAL_REF.exec(ref) ?? [];
		const shared = schema[group];
		return isRecord(shared) && Object.hasOwn(shared, key) ? shared[key] : undefined;
	};
	const named = Object.entries(schema.properties).map(
		([name, property]) => [name, { schema: property, from: [] } as Place] as const
	);
	const shared = new Map<string, Place>();
	const marked: { plain: Place[]; picture: Place[] } = { plain: [], picture: [] };
	// Both lists grow as they are walked.
	const places = named.map(([, place]) => place);
	for (const place of places) {
		const parts = [place.schema];
		for (const part of parts) {
			if (!isRecord(part)) continue;
			const { [FILE_MARK]: mark, $ref } = part;
			if (isRecord(mark)) {
				const plain = Array.isArray(mark.accept) && mark.accept.includes(PLAIN);
				marked[plain ? 'plain' : 'picture'].push(place);
				continue;
			}
			if (typeof $ref === 'string') {
				let to = shared.get($ref);
				if (!to) {
					to = { schema: definition($ref), from: [] };
					shared.set($ref, to);
					places.push(to);
				}
				to.from.push(place);
			}
			for (const branches of [part.anyOf, part.oneOf, part.allOf])
				if (Array.isArray(branches)) for (const branch of branches) parts.push(branch);
		}
	}
	for (const kind of ['plain', 'picture'] as const)
		for (const place of marked[kind]) {
			if (place.plain !== undefined) continue;
			place.plain = kind === 'plain';
			for (const from of place.from) marked[kind].push(from);
		}
	return new Map(
		named.flatMap(([name, { plain }]) => (plain === undefined ? [] : [[name, plain]]))
	);
}

/** A file's own type, its size and the ending of the name it gets, or why it is refused. */
function fileOf(mimeType: unknown, data: string, plain: boolean) {
	const mime = mimeOf(mimeType);
	if (plain && mime === PLAIN) {
		const bytes = bytesOf(data, {
			whole: 'the bytes',
			most: 'Send at most 8 MiB in one call, and a larger file in parts',
		});
		return typeof bytes === 'number' ? { mimeType: PLAIN, bytes, ending: 'bin' } : bytes;
	}
	const image = imageOf(mime, data);
	if (!('why' in image)) return { ...image, ending: image.mimeType.slice('image/'.length) };
	return plain && !MOUNTED_ASSET_LIMITS.mime.includes(mime)
		? { ...image, suggestion: `Send any other file with the type ${PLAIN}` }
		: image;
}

const refused = (
	message: string,
	suggestion: string,
	code: LoamKernelErrorCode = 'VIEW_CALL_REFUSED'
) => refuseRequest({ code, rpcCode: -32602, message, suggestion });

/**
 * A call's arguments with each declared file's bytes set apart. What stays is the file as the kernel describes it: an
 * id and a name of its own making, so a name or path the view gives never reaches the app, the size it measured, and
 * the type: a picture's, which its bytes show, or plain bytes'.
 *
 * @throws LoamKernelError `VIEW_CALL_REFUSED`, or `INPUT_TOO_LARGE` when the files are over the limit
 */
export function takeFiles(
	schema: unknown,
	given: Readonly<Record<string, unknown>>
): { input: Record<string, unknown>; files: FilesV1 } {
	const input: Record<string, unknown> = { ...given };
	const files = new Map<string, string>();
	let total = 0;
	for (const [name, plain] of fileArgumentsOf(schema)) {
		const file = Object.hasOwn(given, name) ? given[name] : undefined;
		// No file: the server's schema says whether the argument may be left out, null or the id of one it holds.
		if (typeof file !== 'object' || file === null) continue;
		if (!isRecord(file) || typeof file.data !== 'string')
			throw refused(
				`'${name}' is a file, and it holds no bytes`,
				"Pass { mimeType, data } with the file's bytes as base64 in `data`"
			);
		const taken = fileOf(file.mimeType, file.data, plain);
		if ('why' in taken) throw refused(`'${name}' was not sent: ${taken.why}`, taken.suggestion);
		total += taken.bytes;
		if (total > MOUNTED_ASSET_LIMITS.bytes)
			throw refused(
				'The files of one call are over 8 MiB together',
				'Send them in separate calls',
				'INPUT_TOO_LARGE'
			);
		files.set(name, file.data);
		const id = `file-${files.size}`;
		input[name] = {
			id,
			name: `${id}.${taken.ending}`,
			mimeType: taken.mimeType,
			size: taken.bytes,
		};
	}
	return { input, files };
}

/** `input` with the bytes its call carries, for the one message sent to the instance. */
export function withFiles(input: unknown, context: object): unknown {
	const files = (context as { [VIEW_FILES]?: FilesV1 })[VIEW_FILES];
	if (!files || files.size === 0 || !isRecord(input)) return input;
	const sent: Record<string, unknown> = { ...input };
	for (const [name, data] of files) sent[name] = { ...(input[name] as object), data };
	return sent;
}

const ASK_LATER = `Tell the person it waits in Loam. To learn their answer, make this call again with the notification's id, from \`details\`, as \`_meta["${ASKED}"]\``;

export interface ViewCallerOptions {
	instance: string;
	host: Pick<AppsHost, 'limits' | 'runAs' | 'clock' | 'owners'>;
	/** The commands discovery admitted, read live. */
	catalog(): readonly CatalogCommandV1[];
	/** The deployer's opt-in and the sandbox origin, which every route of a view needs (9.3). */
	refusal(): CommandResult<never> | undefined;
	/** A plain MCP server's, whose view reads its tool's own content (9.7). */
	plain(): boolean;
}

/**
 * A view's `tools/call` in `scope`, its slot's: `{ name, arguments }`, as MCP Apps sends it. With `own` it is the kernel's,
 * for a document's tab (D270), whose answer is what a page would get, where no page can be shown too.
 */
export function createViewCaller(options: ViewCallerOptions) {
	const { instance, host } = options;
	const guard = createLimitGuard(host, instance);
	return async function call(
		params: unknown,
		scope: ScopeV1,
		own?: OwnCallV1
	): Promise<McpToolCallResult> {
		const blocked = own ? undefined : options.refusal();
		if (blocked) return toolCallResult(blocked);
		const { name, arguments: given = {} } = isRecord(params) ? params : {};
		const command =
			typeof name === 'string' ? options.catalog().find((each) => each.tool === name) : undefined;
		// The call's place in the instance's rate, whatever answers it, as a view app's (phase 4's section 11).
		const label = command?.name ?? (typeof name === 'string' ? name.slice(0, 256) : 'tools/call');
		const { callsPerSecond, inputBytes } = host.limits?.values() ?? {};
		const wait = host.limits && takeCall(host.limits, instance, host.clock());
		if (wait !== undefined && callsPerSecond !== undefined)
			return toolCallResult(
				await guard.refuse(label, 'callsPerSecond', callsPerSecond, { retryAfterMs: wait })
			);
		if (claimsIdentity(params)) throw refuseIdentityClaim();
		if (!command)
			throw refused(
				"A mounted view calls only its own instance's tools",
				"Name a tool as the instance's server lists it"
			);
		if (!command.expose.palette)
			throw refused(
				`This deployment does not offer '${command.tool}' to a person`,
				`Ask the deployer to set expose.palette = true for "${command.name}" under the instance's commands`
			);
		const meta = (params as { _meta?: unknown })._meta;
		if (isRecord(meta) && Object.hasOwn(meta, ASKED))
			return toolCallResult(
				askedState(
					await host.runAs('confirmation-get', { notification: meta[ASKED] }, own, {
						caller: instance,
						surface: 'view',
						scope,
					} as KernelCallFields),
					meta[ASKED]
				)
			);
		if (!isRecord(given))
			throw refused("A tool's arguments are an object", 'Pass `arguments` as {}');
		const { input, files } = takeFiles(command.inputSchema, given);
		const owner: CommandOwner | undefined = host.owners().get(command.name);
		// An approval is answered later, by a run that holds the stored input alone: the bytes would be gone.
		if (files.size > 0 && (owner?.approval === 'required' || owner?.release || owner?.peopleOnly))
			throw refused(
				`'${command.tool}' waits for a person's approval, which cannot carry a file`,
				'Add the file with a tool that needs no approval, then name it by its id in this one'
			);
		if (inputBytes !== undefined) {
			const measured = measureJson(input, inputBytes);
			if (measured.over)
				return toolCallResult(
					await guard.refuse(
						label,
						'inputBytes',
						inputBytes,
						measured.unserializable ? { reason: 'json' } : {}
					)
				);
		}
		const result = await host.runAs(command.name, JSON.parse(JSON.stringify(input)), own, {
			caller: instance,
			surface: 'view',
			scope,
			// Its own view's call, which a task-capable command answers when its task ends (#4944).
			[VIEW_TASK]: instance,
			...(files.size > 0 ? { [VIEW_FILES]: files } : {}),
		} as KernelCallFields);
		// Its answer goes to this question alone (#6402), so the page is told how to ask what became of it.
		const { error } = result;
		if (owner?.peopleOnly && error?.code === 'CONFIRMATION_PENDING' && error.details?.notification)
			return toolCallResult({ ...result, error: { ...error, suggestion: ASK_LATER } });
		return (options.plain() && ownAnswer(result)) || toolCallResult(result);
	};
}

/**
 * A plain MCP tool's own answer, which its page expects, out of the `CommandResult` the kernel wrapped it in
 * (`parsePlainMcpResult`). Undefined for one the server itself answered as a `CommandResult`, which has other fields.
 */
function ownAnswer(result: CommandResult): McpToolCallResult | undefined {
	if (!result.success || !isRecord(result.data)) return undefined;
	const { content, structuredContent, ...others } = result.data;
	if (!Array.isArray(content) || Object.keys(others).length > 0) return undefined;
	return {
		content,
		...(structuredContent !== undefined ? { structuredContent } : {}),
		isError: false,
	};
}
