import type { PatternStatus } from './pattern-types.js';

/** What a library's component pack says of the components a page uses, in one short answer. */
export interface BriefRequest {
	/** Components to brief: a tag (`violet-button`) or its short name (`button`). */
	tags?: string[];
	/** A source file whose components are briefed too, relative to the project root. */
	file?: string;
	/** Packs to read instead of the project's own and its dependencies'. */
	packs?: string[];
	/** `full` adds what a short brief leaves out. Default `brief`. */
	detail?: 'brief' | 'full';
	/** Shared rules to leave out, as `<id>` or `<library>/<id>`. */
	excludeRules?: string[];
	/** Bytes of JSON to stay under. */
	maxBytes?: number;
}

/** One component. Every fact is a line of text; `BriefResult.about` says what it rests on. */
export interface BriefComponent {
	/** Named only when more than one library answered. */
	library?: string;
	import?: string;
	/** Absent when stable. */
	status?: Exclude<PatternStatus, 'stable'>;
	replacedBy?: string;
	summary?: string;
	/** `yes`, and what that rests on. */
	formAssociated?: string;
	attributes?: string[];
	slots?: string[];
	events?: string[];
	commands?: string[];
	cssProperties?: string[];
	role?: string[];
	usage?: string[];
	a11y?: string[];
	example?: string;
	examples?: string[];
	themes?: string[];
	patterns?: string[];
	detail?: string;
	/** What the library has not written or shown for it: `summary`, `usage`, `a11y`, `role` or `example`. */
	missing?: string[];
}

export interface BriefResult {
	/** How to read the rest. */
	about: string;
	libraries: {
		library: string;
		title?: string;
		package?: string;
		version?: string;
		/** The pack's directory, relative to the project root. */
		pack: string;
	}[];
	components?: Record<string, BriefComponent>;
	/** Shared rules, each once; `for` names its components when it is not all of them. */
	rules?: { id: string; text: string; for?: string[] }[];
	/** Every component as `tag: summary`, when neither tags nor a file were given. */
	catalog?: string[];
	/** Names no library has; `ambiguous` when each of `nearest` fits. */
	unknown: { name: string; ambiguous?: true; nearest: string[] }[];
	/** What was left out, and the call that returns it. */
	omitted: { what: string; get: string; tags?: string[] }[];
	/** Packs that were found and could not be used. */
	problems: { pack: string; code: string; message: string }[];
}
