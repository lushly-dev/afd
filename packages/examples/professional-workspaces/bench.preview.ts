import type { Preview } from '@lushly-dev/specimen/types';

export default {
	globalTypes: {
		theme: { toolbar: { items: ['light', 'dark', 'high-contrast'] } },
	},
	initialGlobals: { theme: 'light' },
} satisfies Preview;
