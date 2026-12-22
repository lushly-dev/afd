import type { Meta, StoryObj } from '@lushly-dev/specimen/types';

import '../badge/violet-badge.define';
import '../breadcrumb/violet-breadcrumb.define';
import '../breadcrumb-item/violet-breadcrumb-item.define';
import '../button/violet-button.define';
import '../empty-state/violet-empty-state.define';
import '../spinner/violet-spinner.define';
import '../tab/violet-tab.define';
import '../tab-panel/violet-tab-panel.define';
import '../tabs/violet-tabs.define';
import '../tree/violet-tree.define';
import '../tree-item/violet-tree-item.define';

function page(): HTMLElement {
	const main = document.createElement('main');
	main.innerHTML = `
    <violet-breadcrumb label="Breadcrumb">
      <violet-breadcrumb-item href="#home">Home</violet-breadcrumb-item>
      <violet-breadcrumb-item href="#projects">Projects</violet-breadcrumb-item>
      <violet-breadcrumb-item current>Atlas</violet-breadcrumb-item>
    </violet-breadcrumb>
    <h1>Atlas</h1>
    <violet-tree label="Files" value="app">
      <violet-tree-item value="src" expanded>src
        <violet-tree-item value="index">index.ts</violet-tree-item>
        <violet-tree-item value="app" selected>app.ts</violet-tree-item>
      </violet-tree-item>
      <violet-tree-item value="docs" expandable>docs</violet-tree-item>
    </violet-tree>
    <violet-tabs label="Project" activeid="activity">
      <violet-tab id="files">Files</violet-tab>
      <violet-tab id="activity">Activity <violet-badge size="sm">3</violet-badge></violet-tab>
      <violet-tab id="settings">Settings</violet-tab>
      <violet-tab-panel><violet-spinner label="Loading files"></violet-spinner></violet-tab-panel>
      <violet-tab-panel>
        <h2>Activity</h2>
        <violet-empty-state heading="No activity yet">
          <violet-button slot="actions">Invite a teammate</violet-button>
        </violet-empty-state>
      </violet-tab-panel>
      <violet-tab-panel>Settings</violet-tab-panel>
    </violet-tabs>`;
	return main;
}

const meta = { title: 'Trial/Project browser' } satisfies Meta;
export default meta;

export const Page: StoryObj = { render: () => page() };
