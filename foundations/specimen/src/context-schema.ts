import { z } from 'zod';

/** The rendering context a capture records, and the one a new request asks for. */
export const recordedContextSchema = z.strictObject({
	viewport: z.strictObject({
		width: z.number().int().min(1).max(8192),
		height: z.number().int().min(1).max(8192),
	}),
	container: z
		.strictObject({
			width: z.number().int().min(1).max(8192),
			height: z.number().int().min(1).max(8192).optional(),
		})
		.optional(),
	theme: z.enum(['light', 'dark', 'high-contrast']),
	locale: z.string().min(1),
	pointer: z.enum(['coarse', 'fine']).optional(),
	reducedMotion: z.enum(['reduce', 'no-preference']),
	motion: z.enum(['natural', 'settled']),
	themeMedia: z.literal('browser-default').optional(),
});
/** New requests need a BCP 47 locale; saved captures keep whatever locale they recorded. */
export const contextSchema = recordedContextSchema.extend({
	locale: z
		.string()
		.min(1)
		.refine((value) => {
			try {
				return Intl.getCanonicalLocales(value).length === 1;
			} catch {
				return false;
			}
		}, 'Locale must be a BCP 47 language tag'),
});

/** What each condition means, for the requests that take one. */
export const CONTEXT_FIELD_HELP = {
	viewport: "The browser's size. Default 1280x720; for a story, its own size or else 1200x900.",
	container: 'The size of the element the entry is mounted in.',
	theme:
		"The theme to render in. Default: the story's own, else light. Naming one overrides the story's only where the project's preview declares a theme global.",
	locale: 'The locale, as a BCP 47 tag such as fr-FR. Default en-US.',
	pointer: 'Primary CSS pointer type. Omit to keep the browser default.',
	reducedMotion:
		'What the page is told of reduced motion. Default no-preference, or reduce for specimen-themes.',
	motion: 'Let animations run (natural, the default) or pause them (settled).',
	themeMedia:
		"Leave prefers-color-scheme and prefers-contrast at the browser's own, so that only the page applies the theme. Stories always do.",
};
/**
 * The conditions a request may set. Apart from `contextSchema`, so that the descriptions stay out of
 * the published pattern schemas and of what a capture records.
 */
export const requestContextSchema = contextSchema
	.extend({
		viewport: contextSchema.shape.viewport.describe(CONTEXT_FIELD_HELP.viewport),
		container: contextSchema.shape.container.describe(CONTEXT_FIELD_HELP.container),
		theme: contextSchema.shape.theme.describe(CONTEXT_FIELD_HELP.theme),
		pointer: contextSchema.shape.pointer.describe(CONTEXT_FIELD_HELP.pointer),
		reducedMotion: contextSchema.shape.reducedMotion.describe(CONTEXT_FIELD_HELP.reducedMotion),
		motion: contextSchema.shape.motion.describe(CONTEXT_FIELD_HELP.motion),
		themeMedia: contextSchema.shape.themeMedia.describe(CONTEXT_FIELD_HELP.themeMedia),
		locale: contextSchema.shape.locale.describe(CONTEXT_FIELD_HELP.locale),
	})
	.partial();
