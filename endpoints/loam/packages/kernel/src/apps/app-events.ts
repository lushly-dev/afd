/**
 * @fileoverview App events (phase 7 specification, 13.2; D230): `ctx.events.publish(event, payload)` on a handler's
 * call, and the internal `app-event-append` that writes a succeeded call's events to the person's `app_event` stream.
 * A chunk of its own, loaded on an instance's first publish by `app-event-port.ts`'s `lazyAppEvents` (14.13).
 *
 * Publishing is part of the call's own effect, as its store writes are, so D68 holds unchanged: a publish is checked
 * when the handler makes it (the `events` grant, a mutation, a declared name, a payload its trigger's schema admits, the
 * rates), held with the call, and written only when the handler answers success, in order, each keyed by the call's
 * trace ID and its index with `createOnly`, so a replay that runs the handler again writes nothing twice and a failed
 * call writes nothing. The answer is a random id, which orders and counts nothing.
 *
 * `app-event-append` is internal: no command, no journal entry, and no exposed read of the stream. It runs against the
 * kernel's store on the local and desktop lanes; a hosted lane keeps no stream until phase 7's step 16 moves it to the
 * server with the automations' claims, so a publish there is `EVENT_STREAM_UNAVAILABLE`.
 */

import type { CommandContext } from '@lushly-dev/afd-core';
import type { ManifestV5 } from '@lushly-dev/loam-manifest';
import type { ScopeV1 } from '@lushly-dev/loam-sdk';
import type { BatchOperation, DataAdapter } from '@lushly-dev/local-db';
import { LoamKernelError, type LoamKernelErrorCode } from '../errors.js';
import { personOf } from '../scope/access.js';
import type { AppEventRatesV1 } from './app-event-port.js';
import type { AppRecord } from './operations.js';
import { readClock, readRandom, scopeOf } from './support.js';

/** Each person's stream (13.2): one row per event, by workspace, person and `seq`. */
export const APP_EVENT_TABLE = 'app_event';
/** A written event's key, `(trace ID, index)`, inserted with `createOnly`, so a replayed call writes nothing again. */
export const APP_EVENT_KEY_TABLE = 'app_event_key';
/** Each stream's head and oldest kept `seq`. */
export const APP_EVENT_HEAD_TABLE = 'app_event_head';
/** Each person's stream keeps its newest 10,000 (`EVENT_RETENTION`'s figure, 13.2). */
export const APP_EVENT_RETENTION = 10_000;
/** A payload's bound as encoded JSON (13.2). */
export const APP_EVENT_PAYLOAD_BYTES = 4096;
/** 20 publishes a second for an instance, and 600 a minute for a person (13.2). */
export const APP_EVENT_RATE = Object.freeze({ instance: 20, person: 600 });
/** A lost race for the head is tried again this many times. */
const APPEND_ATTEMPTS = 8;

/** A row of a person's stream (13.2). `seq` is internal: no command or result holds it. */
export interface AppEventRowV1 {
	id: string;
	workspace: string;
	person: string;
	seq: number;
	/** The event's random id, `evt_` and 20 base-32 characters. */
	eventId: string;
	at: number;
	instance: string;
	/** The plugin id. */
	app: string;
	source: AppRecord['source'];
	artifact?: string;
	version?: number;
	/** The full name, `<plugin id>.<event>`. */
	event: string;
	payload: Record<string, unknown>;
	scope: ScopeV1;
	/** `automation:<id>` when the call ran inside an automation's run. */
	cause?: string;
	/** Its row in {@link APP_EVENT_KEY_TABLE}. */
	key: string;
}

/** One event a call published, held until the call succeeds. */
export interface HeldAppEventV1 {
	eventId: string;
	event: string;
	payload: Record<string, unknown>;
	at: number;
}

/** What `app-event-append` writes: a succeeded call's events and what it knows of the call. */
export interface AppEventAppendV1 {
	traceId: string;
	workspace: string;
	person: string;
	scope: ScopeV1;
	instance: string;
	app: string;
	source: AppRecord['source'];
	artifact?: string;
	version?: number;
	cause?: string;
	events: readonly HeldAppEventV1[];
}

/** A call's publishes as this module checks them: each at once, then written by `commit` on success. */
export interface AppEventCallInnerV1 {
	/** Check and hold one event; throws the refusal as a {@link LoamKernelError}. */
	publish(event: unknown, payload: unknown): { id: string };
	/** Write the held events, once, when the call succeeded. */
	commit(): Promise<void>;
}

/** An instance's publisher, which `lazyAppEvents` wraps. */
export interface AppEventsInnerV1 {
	call(context: CommandContext, mutation: boolean): AppEventCallInnerV1;
}

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

/** `evt_` and 20 base-32 characters, from the call's random source, so a replay draws the same id. */
export function appEventId(next: () => number): string {
	let out = 'evt_';
	for (let group = 0; group < 4; group++) {
		let bits = Math.floor(next() * 33_554_432) >>> 0;
		for (let i = 0; i < 5; i++) {
			out += BASE32[bits & 31];
			bits >>>= 5;
		}
	}
	return out;
}

const refusal = (
	code: LoamKernelErrorCode,
	message: string,
	suggestion: string,
	extra: { retryable?: boolean; details?: Record<string, unknown> } = {}
): LoamKernelError => new LoamKernelError({ code, message, suggestion, ...extra });

type FlatSchema = {
	properties?: Record<
		string,
		{ type?: string; enum?: unknown[]; minimum?: number; maximum?: number; maxLength?: number }
	>;
	required?: string[];
};

/**
 * What in `payload` its trigger's flat schema (13.1's rules, which the manifest held it to) refuses, or undefined: a plain
 * object of the declared properties alone, each of its type, `enum`, bounds and `maxLength` in code points (4,096 by
 * default), each required one its own property; one not required may be `null` or absent.
 */
export function payloadProblem(schema: unknown, payload: unknown): string | undefined {
	// A plain object, as JSON writes it: a `Date`, a `Map` or a class's instance is not what is stored.
	const prototype =
		typeof payload === 'object' && payload !== null ? Object.getPrototypeOf(payload) : undefined;
	if (prototype !== Object.prototype && prototype !== null) return 'a payload is an object';
	const { properties = {}, required = [] } = (schema ?? {}) as FlatSchema;
	for (const name of required)
		if (
			!Object.hasOwn(payload as object, name) ||
			(payload as Record<string, unknown>)[name] === undefined
		)
			return `\`${name}\` is required`;
	for (const [name, value] of Object.entries(payload as object)) {
		const property = Object.hasOwn(properties, name) ? properties[name] : undefined;
		if (!property) return `\`${name}\` is not a property of the event's schema`;
		if (value === null && !required.includes(name)) continue;
		const { type } = property;
		const fits =
			type === 'string'
				? typeof value === 'string' && [...value].length <= (property.maxLength ?? 4096)
				: type === 'boolean'
					? typeof value === 'boolean'
					: typeof value === 'number' &&
						Number.isFinite(value) &&
						(type === 'number' || Number.isInteger(value)) &&
						(property.minimum === undefined || value >= property.minimum) &&
						(property.maximum === undefined || value <= property.maximum);
		if (!fits || (property.enum !== undefined && !property.enum.includes(value)))
			return `\`${name}\` is not a value its schema admits`;
	}
	return undefined;
}

const utf8Bytes = (text: string): number => new TextEncoder().encode(text).length;

/** The rates (13.2), one per apps runtime: each instance's publishes in a second, each person's in a minute. */
export function createAppEventRates(): AppEventRatesV1 {
	const windows = new Map<string, number[]>();
	const within = (key: string, at: number, span: number, max: number): boolean => {
		const kept = (windows.get(key) ?? []).filter((time) => time > at - span);
		windows.set(key, kept);
		return kept.length < max;
	};
	return {
		charge(instance, person, at) {
			const one = `i\u0000${instance}`;
			const all = `p\u0000${person}`;
			if (!within(one, at, 1000, APP_EVENT_RATE.instance)) return false;
			if (!within(all, at, 60_000, APP_EVENT_RATE.person)) return false;
			windows.get(one)?.push(at);
			windows.get(all)?.push(at);
			return true;
		},
	};
}

export interface AppEventsOptionsV1 {
	record: Pick<AppRecord, 'instance' | 'app' | 'source'>;
	manifest: ManifestV5;
	/** An installed artifact's id and the version that runs (13.2), so revocation and provenance can find its events. */
	artifact?: { artifact: string; version: number };
	/** Whether this lane keeps the stream: the local and desktop lanes do, a hosted lane not before step 16. */
	local: boolean;
	rates: AppEventRatesV1;
	append(append: AppEventAppendV1): Promise<void>;
}

/** An instance's publisher (13.2). */
export function createAppEvents(options: AppEventsOptionsV1): AppEventsInnerV1 {
	const { record, manifest } = options;
	const triggers = new Map(
		(manifest.ui?.automations?.triggers ?? []).map((trigger) => [trigger.event, trigger])
	);
	return {
		call(context, mutation) {
			const held: HeldAppEventV1[] = [];
			let committed = false;
			return {
				publish(event, payload) {
					if (!options.local)
						throw refusal(
							'EVENT_STREAM_UNAVAILABLE',
							'This hosted lane keeps no app event stream yet',
							"Publish from the local or desktop shell; a hosted lane serves app events with the automations that read them (phase 7's step 16)"
						);
					if (!mutation)
						throw refusal(
							'EVENT_PUBLISH_IN_QUERY',
							'A query cannot publish an event',
							"Publish from a mutation's handler, as a store write is: declare `store-write` on the command"
						);
					const trigger = typeof event === 'string' ? triggers.get(event) : undefined;
					if (!trigger)
						throw refusal(
							'EVENT_NOT_DECLARED',
							`'${String(event).slice(0, 48)}' is not an event this app declares`,
							"Declare it under `[[ui.automations.triggers]]`, and publish it by that name, without the app's id"
						);
					// Checked as it is stored: the clone, which keeps no getter, symbol or non-enumerable property.
					const given = payload ?? {};
					let value: unknown = given;
					let bytes = Number.POSITIVE_INFINITY;
					try {
						const json = JSON.stringify(given) ?? '';
						bytes = utf8Bytes(json);
						value = structuredClone(given);
					} catch {}
					const problem =
						bytes > APP_EVENT_PAYLOAD_BYTES
							? `the payload is over ${APP_EVENT_PAYLOAD_BYTES} bytes as JSON`
							: payloadProblem(trigger.schema, value === given ? undefined : value);
					if (problem)
						throw refusal(
							'EVENT_PAYLOAD_INVALID',
							`The payload of '${trigger.event}' is refused: ${problem}`,
							"Send what the trigger's schema declares, at most 4,096 bytes as JSON"
						);
					const at = readClock(context);
					if (!options.rates.charge(record.instance, personOf(context), at))
						throw refusal(
							'EVENT_PUBLISH_RATE',
							'Too many events: at most 20 a second for an app, and 600 a minute for a person',
							'Publish again after a second',
							{ retryable: true }
						);
					const eventId = appEventId(() => readRandom(context));
					held.push({
						eventId,
						event: `${manifest.plugin.id}.${trigger.event}`,
						payload: value as Record<string, unknown>,
						at,
					});
					return { id: eventId };
				},
				async commit() {
					if (committed || held.length === 0) return;
					committed = true;
					const scope = scopeOf(context);
					const actor = context.actor as { kind?: string; id?: string } | undefined;
					const cause =
						actor?.kind === 'agent' && actor.id?.startsWith('automation:') ? actor.id : undefined;
					await options.append({
						traceId: context.traceId ?? '',
						workspace: scope.workspace,
						person: personOf(context),
						scope: { ...scope },
						instance: record.instance,
						app: manifest.plugin.id,
						source: record.source,
						...(options.artifact
							? { artifact: options.artifact.artifact, version: options.artifact.version }
							: {}),
						...(cause !== undefined ? { cause } : {}),
						events: held,
					});
				},
			};
		},
	};
}

const enc = encodeURIComponent;
const pad = (seq: number): string => String(seq).padStart(15, '0');
const streamId = (workspace: string, person: string): string => `${workspace}\u0000${person}`;
const rowId = (workspace: string, person: string, seq: number): string =>
	`${streamId(workspace, person)}\u0000${pad(seq)}`;

interface HeadRowV1 {
	id: string;
	workspace: string;
	person: string;
	/** The last `seq` written, 0 before any. */
	head: number;
	/** The oldest `seq` kept, 1 before any is pruned. */
	oldest: number;
}

const isConflict = (cause: unknown): boolean => (cause as { status?: number })?.status === 409;

/**
 * `app-event-append` (13.2), on the kernel's own store: each event not written yet, by its `(stream, trace ID, index)`
 * key, so on the server's shared table one person's trace ID never stands for another's event; at the person's next
 * `seq`, the head moved and the oldest pruned past 10,000, in one batch. A lost race for a `seq` (another tab of the
 * same person) conflicts on its `createOnly` row, and the batch is tried again from the head.
 */
export async function appendAppEvents(store: DataAdapter, append: AppEventAppendV1): Promise<void> {
	const { workspace, person } = append;
	const id = streamId(workspace, person);
	const keys = append.events.map((_, index) => `${id}\u0000${append.traceId}\u0000${index}`);
	for (let attempt = 0; attempt < APPEND_ATTEMPTS; attempt++) {
		const written = await Promise.all(keys.map((key) => store.get(APP_EVENT_KEY_TABLE, key)));
		const fresh = append.events
			.map((event, index) => ({ event, key: keys[index] as string }))
			.filter((_, index) => written[index] === null);
		if (fresh.length === 0) return;
		const head = (await store.get<HeadRowV1>(APP_EVENT_HEAD_TABLE, id)) ?? {
			id,
			workspace,
			person,
			head: 0,
			oldest: 1,
		};
		const operations: BatchOperation[] = [];
		let seq = head.head;
		for (const { event, key } of fresh) {
			seq += 1;
			const row: AppEventRowV1 = {
				id: rowId(workspace, person, seq),
				workspace,
				person,
				seq,
				eventId: event.eventId,
				at: event.at,
				instance: append.instance,
				app: append.app,
				source: append.source,
				...(append.artifact !== undefined ? { artifact: append.artifact } : {}),
				...(append.version !== undefined ? { version: append.version } : {}),
				event: event.event,
				payload: event.payload,
				scope: append.scope,
				...(append.cause !== undefined ? { cause: append.cause } : {}),
				key,
			};
			operations.push(
				{ method: 'POST', path: `/${APP_EVENT_TABLE}`, body: row, createOnly: true },
				{
					method: 'POST',
					path: `/${APP_EVENT_KEY_TABLE}`,
					body: { id: key, workspace, person, seq },
					createOnly: true,
				}
			);
		}
		// Retention (13.2): the oldest go in the batch that writes, with their keys, so one person's apps push out only
		// their own person's events.
		const oldest = Math.max(head.oldest, seq - APP_EVENT_RETENTION + 1);
		const pruned: number[] = [];
		for (let at = head.oldest; at < oldest; at++) pruned.push(at);
		const prunedRows = await Promise.all(
			pruned.map((at) => store.get<AppEventRowV1>(APP_EVENT_TABLE, rowId(workspace, person, at)))
		);
		pruned.forEach((at, index) => {
			operations.push({
				method: 'DELETE',
				path: `/${APP_EVENT_TABLE}/${enc(rowId(workspace, person, at))}`,
			});
			const key = prunedRows[index]?.key;
			if (key !== undefined)
				operations.push({ method: 'DELETE', path: `/${APP_EVENT_KEY_TABLE}/${enc(key)}` });
		});
		operations.push({
			method: 'PUT',
			path: `/${APP_EVENT_HEAD_TABLE}/${enc(id)}`,
			body: { ...head, head: seq, oldest } satisfies HeadRowV1,
		});
		try {
			const result = await store.batch(operations);
			if (result.summary.failed === 0) return;
			if (!result.results.some((each) => each.status === 409))
				throw new Error(
					result.results.find((each) => each.status >= 400 && each.status !== 424)?.error ??
						'The app event stream could not be written'
				);
		} catch (cause) {
			if (!isConflict(cause)) throw cause;
		}
	}
	throw new Error('The app event stream stayed contended; the events were not written');
}
