import type { Meta, StoryObj } from '@lushly-dev/specimen/types';
import { checkEditor } from './check-editor.js';
import { inspector } from './inspector.js';

export default {
	title: 'Professional Workspaces/Property editor',
	parameters: { a11y: { test: 'error' } },
} satisfies Meta;

export const Opacity: StoryObj = {
	render: (_, { globals }) => inspector('opacity', globals.theme),
	play: ({ canvasElement }) => checkEditor(canvasElement, 'opacity'),
};

export const Gain: StoryObj = {
	render: (_, { globals }) => inspector('gain', globals.theme),
	play: ({ canvasElement }) => checkEditor(canvasElement, 'gain'),
};
