/** @fileoverview `ICONS_V1`, registered in the nav's lazy chunk (phase 1 specification, 4.2). */

import { registerVioletIcons } from '@lushly-dev/violet-elements/icon-registry';
import { systemAttachIcon } from '@lushly-dev/violet-elements/icons/system-attach';
import { systemCalendarIcon } from '@lushly-dev/violet-elements/icons/system-calendar';
import { systemCheckmarkIcon } from '@lushly-dev/violet-elements/icons/system-checkmark';
import { systemClockIcon } from '@lushly-dev/violet-elements/icons/system-clock';
import { systemDocumentIcon } from '@lushly-dev/violet-elements/icons/system-document';
import { systemFolderIcon } from '@lushly-dev/violet-elements/icons/system-folder';
import { systemImageIcon } from '@lushly-dev/violet-elements/icons/system-image';
import { systemLayoutIcon } from '@lushly-dev/violet-elements/icons/system-layout';
import { systemMusicIcon } from '@lushly-dev/violet-elements/icons/system-music';
import { systemShapesIcon } from '@lushly-dev/violet-elements/icons/system-shapes';
import { systemTypeIcon } from '@lushly-dev/violet-elements/icons/system-type';
import { systemVideoIcon } from '@lushly-dev/violet-elements/icons/system-video';
import { systemWarningIcon } from '@lushly-dev/violet-elements/icons/system-warning';

let registered = false;

export function registerAppIcons(): void {
	if (registered) return;
	registered = true;
	registerVioletIcons([
		systemAttachIcon,
		systemCalendarIcon,
		systemCheckmarkIcon,
		systemClockIcon,
		systemDocumentIcon,
		systemFolderIcon,
		systemImageIcon,
		systemLayoutIcon,
		systemMusicIcon,
		systemShapesIcon,
		systemTypeIcon,
		systemVideoIcon,
		systemWarningIcon,
	]);
}
