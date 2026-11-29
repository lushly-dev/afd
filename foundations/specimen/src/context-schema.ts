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
