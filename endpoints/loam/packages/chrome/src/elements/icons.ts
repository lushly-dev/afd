/**
 * @fileoverview The system icons the chrome uses, registered once (design.md, "Iconography").
 * Importing `violet-icon` registers no icon.
 */

import '@lushly-dev/violet-elements/icon/define';
import { registerVioletIcons } from '@lushly-dev/violet-elements/icon-registry';
import { brandLoamIcon } from '@lushly-dev/violet-elements/icons/brand-loam';
import { systemChatIcon } from '@lushly-dev/violet-elements/icons/system-chat';
import { systemCloseIcon } from '@lushly-dev/violet-elements/icons/system-close';
import { systemDocumentIcon } from '@lushly-dev/violet-elements/icons/system-document';
import { systemFolderIcon } from '@lushly-dev/violet-elements/icons/system-folder';
import { systemGridIcon } from '@lushly-dev/violet-elements/icons/system-grid';
import { systemInboxIcon } from '@lushly-dev/violet-elements/icons/system-inbox';
import { systemPanelBottomIcon } from '@lushly-dev/violet-elements/icons/system-panel-bottom';
import { systemPanelLeftIcon } from '@lushly-dev/violet-elements/icons/system-panel-left';
import { systemPanelRightIcon } from '@lushly-dev/violet-elements/icons/system-panel-right';
import { systemPersonIcon } from '@lushly-dev/violet-elements/icons/system-person';
import { systemPlusIcon } from '@lushly-dev/violet-elements/icons/system-plus';
import { systemSearchIcon } from '@lushly-dev/violet-elements/icons/system-search';
import { systemSettingsIcon } from '@lushly-dev/violet-elements/icons/system-settings';

let registered = false;

export function registerChromeIcons(): void {
	if (registered) return;
	registered = true;
	registerVioletIcons([
		brandLoamIcon,
		systemChatIcon,
		systemCloseIcon,
		systemDocumentIcon,
		systemFolderIcon,
		systemGridIcon,
		systemInboxIcon,
		systemPanelBottomIcon,
		systemPanelLeftIcon,
		systemPanelRightIcon,
		systemPersonIcon,
		systemPlusIcon,
		systemSearchIcon,
		systemSettingsIcon,
	]);
}
