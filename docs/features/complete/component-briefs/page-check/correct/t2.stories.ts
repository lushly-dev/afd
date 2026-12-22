import type { Meta, StoryObj } from '@lushly-dev/specimen/types';

import '../button/violet-button.define';
import '../confirm-dialog/violet-confirm-dialog.define';
import { registerSystemSettingsIcon } from '../icon/generated';
import { registerVioletIcon } from '../icon/icon-registry';
import '../icon/violet-icon.define';
import '../icon-button/violet-icon-button.define';
import '../menu/violet-menu.define';
import '../menu/violet-menu-item.define';
import '../tooltip/violet-tooltip.define';
import type { VioletConfirmDialog } from '../confirm-dialog/violet-confirm-dialog';

registerSystemSettingsIcon();
registerVioletIcon({
	name: 'trial/help',
	svg: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" xmlns="http://www.w3.org/2000/svg"><path d="M9 9a3 3 0 1 1 3 4v2M12 18v.5"/></svg>',
	sourceId: 'trial',
	originalFile: 'help.svg',
});

function page(open: boolean): HTMLElement {
	const main = document.createElement('main');
	main.innerHTML = `
    <h1>Project</h1>
    <div role="toolbar" aria-label="Project" style="display: flex; gap: 8px;">
      <violet-menu label="Actions">
        <violet-button slot="trigger" appearance="secondary">
          <violet-icon slot="before" icon="system/settings" decorative></violet-icon>Actions
        </violet-button>
        <violet-menu-item>Rename</violet-menu-item>
        <violet-menu-item>Duplicate</violet-menu-item>
        <violet-menu-item id="delete">Delete</violet-menu-item>
      </violet-menu>
      <violet-tooltip content="Deleting a project cannot be undone.">
        <violet-icon-button label="Help">
          <violet-icon icon="trial/help" decorative></violet-icon>
        </violet-icon-button>
      </violet-tooltip>
    </div>
    <violet-confirm-dialog heading="Delete project?" message="This removes the project and its files."
      confirm-label="Delete" cancel-label="Cancel" destructive ${open ? 'open' : ''}></violet-confirm-dialog>`;
	main.querySelector('#delete')?.addEventListener('invoke', () => {
		(main.querySelector('violet-confirm-dialog') as VioletConfirmDialog).show();
	});
	return main;
}

const meta = { title: 'Trial/Project actions' } satisfies Meta;
export default meta;

export const Closed: StoryObj = { render: () => page(false) };
export const ConfirmOpen: StoryObj = { render: () => page(true) };
