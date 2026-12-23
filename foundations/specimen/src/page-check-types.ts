import type { SpecimenContext } from './types.js';

/** A draft page to open once: a story file the project need not list. */
export interface PageCheckRequest {
	/** The story file, inside the project and relative to its root. Every story in it is a page. */
	file: string;
	/** The viewport, theme or locale to open it in. The project's preview applies the theme. */
	context?: Partial<SpecimenContext>;
	/** How long each page may take. The project's story deadline when absent. */
	timeoutMs?: number;
}

export interface PageCheckOptions {
	/** The project's root. Modules outside it are not loaded. */
	root: string;
	/** Its configuration, relative to the root. A project may have none: `specimen.config.json`. */
	configFile?: string;
	/** Another Chromium than the one Specimen finds. */
	executablePath?: string;
}

/** Something that went wrong when the page opened. */
export interface PageCheckError {
	/**
	 * `file`: the file could not be read as pages. `render`: the page did not load or draw. `play`:
	 * its own test failed. `page`: an uncaught error. `console`: the page logged an error.
	 * `accessibility`: the accessibility check itself failed.
	 */
	kind: 'file' | 'render' | 'play' | 'page' | 'console' | 'accessibility';
	message: string;
	suggestion?: string;
}

/** An accessibility rule the page breaks, or one axe could not decide. */
export interface PageCheckRule {
	rule: string;
	impact: string | null;
	help: string;
	/** Selectors of the elements concerned, at most five. */
	targets: string[];
	/** Targets left out. */
	more?: number;
	/** Axe's explanation of the first target, such as the contrast it measured. */
	detail?: string;
}

export interface PageCheckPage {
	/** The story's export name. */
	story: string;
	id: string;
	/** Whether the check found nothing wrong. */
	valid: boolean;
	errors: PageCheckError[];
	/** Errors left out, past the first ten. */
	moreErrors?: number;
	/** Custom elements in the page that nothing defines: a misspelt tag or a missing import. */
	undefinedElements: string[];
	/** What the check could not look at, such as a theme nothing applied. A fault there is not listed. */
	notChecked: string[];
	accessibility: {
		/** False when the check did not run or finish, so an empty `violations` says nothing. */
		checked: boolean;
		/** Why not. */
		reason?: string;
		violations: PageCheckRule[];
		/** What a person or a closer look must decide, such as contrast over an image. */
		undecided: PageCheckRule[];
	};
	/** The picture's path, or null when the page did not draw. */
	screenshot: string | null;
}

export interface PageCheckResult {
	/** The file checked, relative to the root. */
	file: string;
	/** Whether the file has pages and the check found nothing wrong with any. */
	valid: boolean;
	/** Why the file has no page to open. */
	errors: PageCheckError[];
	stories: PageCheckPage[];
}
