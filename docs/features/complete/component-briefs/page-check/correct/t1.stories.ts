import type { Meta, StoryObj } from '@lushly-dev/specimen/types';

import '../button/violet-button.define';
import '../checkbox/violet-checkbox.define';
import '../option/violet-option.define';
import '../select/violet-select.define';
import '../switch/violet-switch.define';
import '../text-area/violet-text-area.define';
import '../text-field/violet-text-field.define';

function page(invalid: boolean): HTMLElement {
	const main = document.createElement('main');
	main.innerHTML = `
    <h1 id="member-settings">Member settings</h1>
    <form aria-labelledby="member-settings" style="display: grid; gap: 16px; max-width: 32rem;">
      <violet-text-field label="Name" name="name" required
        ${invalid ? 'invalid error-text="Enter a name."' : 'value="Sam Rivers"'}></violet-text-field>
      <violet-text-area label="Bio" name="bio"></violet-text-area>
      <violet-select label="Role" name="role" value="editor">
        <violet-option value="viewer">Viewer</violet-option>
        <violet-option value="editor">Editor</violet-option>
        <violet-option value="admin">Admin</violet-option>
      </violet-select>
      <violet-switch name="notifications" checked>Email notifications</violet-switch>
      <violet-checkbox name="terms">I accept the terms</violet-checkbox>
      <div style="display: flex; gap: 8px;">
        <violet-button id="save" type="submit">Save</violet-button>
        <violet-button appearance="secondary">Cancel</violet-button>
      </div>
    </form>`;
	const form = main.querySelector('form') as HTMLFormElement;
	form.addEventListener('submit', (event) => event.preventDefault());
	main.querySelector('#save')?.addEventListener('click', () => form.requestSubmit());
	return main;
}

const meta = { title: 'Trial/Member settings' } satisfies Meta;
export default meta;

export const Page: StoryObj = { render: () => page(false) };
export const Invalid: StoryObj = { render: () => page(true) };
