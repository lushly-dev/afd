/**
 * Regression test for F8e finding ID 17: programmatic `panel.close(false)` does NOT steal focus
 * from a replacing modal/palette, and `shell` closes any open drawer/palette on titlebar click.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@lushly-dev/fast-element', () => ({
	css: () => '',
	html: () => ({}),
	observable: () => {},
	when: () => ({}),
	ref: () => ({}),
	FASTElement: class {
		static define() {}
	},
	Updates: { next: () => Promise.resolve() },
}));

import { LoamTasksPanel } from './task-panel.js';

const HERE = dirname(fileURLToPath(import.meta.url));

describe('F8e ID 17: programmatic close avoids focus steal and titlebar action uses openTasks', () => {
	it('passes restoreFocus=false on panel.close(false) and routes case task-panel through openTasks', () => {
		const panel = new LoamTasksPanel();
		const dialog = {
			open: true,
			close: vi.fn(() => {
				dialog.open = false;
				panel.handleClose();
			}),
		};
		panel.dialog = dialog as unknown as HTMLDialogElement;
		const onClosed = vi.fn();
		panel.onClosed = onClosed;

		panel.close(false);
		expect(onClosed).toHaveBeenCalledWith(false);

		dialog.open = true;
		panel.close(true);
		expect(onClosed).toHaveBeenLastCalledWith(true);

		const shellSrc = readFileSync(resolve(HERE, '../elements/shell.ts'), 'utf8');
		const taskPanelCase = shellSrc.match(/case 'task-panel':[\s\S]*?break;/)?.[0] ?? '';
		expect(taskPanelCase).toContain('this.openTasks(');
	});
});
