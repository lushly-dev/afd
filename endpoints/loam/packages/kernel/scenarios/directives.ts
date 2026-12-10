/**
 * @fileoverview The step directives of Loam's runner (phase 4 specification, Jobs and scenarios, the grammar table):
 * at the start of a step's description, a caller (`[agent]`, `[caller: <instance>]` or `[caller: <instance>,
 * inactive]`) and then a scope (`[scope: <project id>]`); or phase 7's `[copy: preview]`, the person's call on their
 * preview copy (its 7.2); or phase 7's `[person: <name>]` (its 10.9), the step run in that person's browser on the
 * hosted lane. An unknown directive, two callers or a scope before a caller fails the file.
 */

export type Directive = {
	caller?: { agent: true } | { instance: string; inactive: boolean };
	scope?: string;
	copy?: 'preview';
	/** `[person: <name>]`: the hosted lane's person whose browser runs the step, by the name before `@`. */
	person?: string;
	/** `[reload]` (Mail F8 §9.3): dispose and reload the kernel over the same store before running the step. */
	reload?: true;
	/** `[restart: <instance>]` (Mail F8 §9.3): restart the named mounted fixture instance before running the step. */
	restart?: string;
};

/** Read and strip a step description's directives. */
export function readDirectives(description: string): Directive {
	const out: Directive = {};
	let rest = description;
	for (;;) {
		const match = /^\[([^\]]*)\]\s*/.exec(rest);
		if (!match) break;
		rest = rest.slice(match[0].length);
		const body = (match[1] ?? '').trim();
		if (body === 'agent') {
			if (out.caller || out.person) throw new Error(`Two caller directives in "${description}"`);
			if (out.scope) throw new Error(`A scope before a caller in "${description}"`);
			out.caller = { agent: true };
		} else if (body.startsWith('caller:')) {
			if (out.caller) throw new Error(`Two caller directives in "${description}"`);
			if (out.scope) throw new Error(`A scope before a caller in "${description}"`);
			const [instance, flag] = body
				.slice('caller:'.length)
				.split(',')
				.map((part) => part.trim());
			if (!instance || (flag !== undefined && flag !== 'inactive'))
				throw new Error(`A malformed caller in "${description}"`);
			out.caller = { instance, inactive: flag === 'inactive' };
		} else if (body.startsWith('person:')) {
			if (out.caller || out.person || out.copy)
				throw new Error(`A person beside a caller in "${description}"`);
			const name = body.slice('person:'.length).trim();
			if (!/^[a-z][a-z0-9-]*$/.test(name))
				throw new Error(`A malformed person in "${description}"`);
			out.person = name;
		} else if (body === 'copy: preview') {
			if (out.caller || out.copy) throw new Error(`A copy beside a caller in "${description}"`);
			out.copy = 'preview';
		} else if (body === 'reload') {
			if (out.reload) throw new Error(`Two reload directives in "${description}"`);
			out.reload = true;
		} else if (body.startsWith('restart:')) {
			if (out.restart) throw new Error(`Two restart directives in "${description}"`);
			const instance = body.slice('restart:'.length).trim();
			if (!/^[a-z][a-z0-9-]*$/.test(instance))
				throw new Error(`A malformed restart in "${description}"`);
			out.restart = instance;
		} else if (body.startsWith('scope:')) {
			const project = body.slice('scope:'.length).trim();
			if (!project) throw new Error(`A malformed scope in "${description}"`);
			out.scope = project;
		} else {
			throw new Error(`An unknown directive [${body}] in "${description}"`);
		}
	}
	return out;
}
