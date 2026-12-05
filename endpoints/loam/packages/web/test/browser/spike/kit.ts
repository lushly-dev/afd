/** Phase 7 spike 0a (throwaway): SDK 1's kit elements that load no URL, defined globally. */
import { defineVioletBadge } from '@lushly-dev/violet-elements/badge/define';
import { defineVioletButton } from '@lushly-dev/violet-elements/button/define';
import { defineVioletCheckbox } from '@lushly-dev/violet-elements/checkbox/define';
import { defineVioletDivider } from '@lushly-dev/violet-elements/divider/define';
import { defineVioletEmptyState } from '@lushly-dev/violet-elements/empty-state/define';
import { defineVioletIcon } from '@lushly-dev/violet-elements/icon/define';
import { defineVioletOption } from '@lushly-dev/violet-elements/option/define';
import { defineVioletSelect } from '@lushly-dev/violet-elements/select/define';
import { defineVioletSwitch } from '@lushly-dev/violet-elements/switch/define';
import { defineVioletTextArea } from '@lushly-dev/violet-elements/text-area/define';
import { defineVioletTextField } from '@lushly-dev/violet-elements/text-field/define';

export const kitDefined = Promise.all([
	defineVioletBadge(),
	defineVioletButton(),
	defineVioletCheckbox(),
	defineVioletDivider(),
	defineVioletEmptyState(),
	defineVioletIcon(),
	defineVioletOption(),
	defineVioletSelect(),
	defineVioletSwitch(),
	defineVioletTextArea(),
	defineVioletTextField(),
]);
