/**
 * @fileoverview The renderer's allow-list (phase 7 specification, 4.2 to 4.4, D202), as the renderer applies it and as
 * `app-kit-list` lists it: generated from Violet's custom-elements manifest into `allow.generated.json` by
 * `scripts/generate-allow.mjs`. No DOM, so the kernel can import it (`@lushly-dev/loam-renderer`).
 */

import generated from './allow.generated.json' with { type: 'json' };

/** A closed attribute value type (D202). */
export type AllowedValueType =
	/** Present, written as `""`, or removed with `null`. */
	| { type: 'boolean' }
	| { type: 'enum'; values: readonly string[] }
	/** A decimal number, as text, within `min` and `max`; only digits, with a fraction where not `integer`. */
	| { type: 'number'; min: number; max: number; integer: boolean }
	| { type: 'string'; maxLength: number; pattern?: string }
	/** One scoped id (4.2), prefixed by the renderer. */
	| { type: 'idref' }
	/** Scoped ids, separated by single spaces. */
	| { type: 'idrefs' };

/** What one allowed tag takes: its own attributes (by type name), its events and its live properties (4.1, 4.3). */
export interface AllowedTag {
	attributes: Readonly<Record<string, string>>;
	events: readonly string[];
	properties: readonly ('value' | 'checked')[];
}

/** The whole allow-list: every tag also takes `global`'s attributes, and every element `methods` where it has them. */
export interface RendererAllowList {
	version: 1;
	/** The form of a scoped id, before its prefix. */
	scopedId: string;
	methods: readonly string[];
	types: Readonly<Record<string, AllowedValueType>>;
	global: Readonly<Record<string, string>>;
	tags: Readonly<Record<string, AllowedTag>>;
}

/** The allow-list a worker view is held to, exactly as the renderer frame applies it. */
export const RENDERER_ALLOW_LIST = generated as RendererAllowList;
