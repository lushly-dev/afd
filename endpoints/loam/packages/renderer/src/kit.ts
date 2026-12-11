/**
 * @fileoverview The renderer frame's kit (phase 7 specification, 3.2 and 4.2): the 18 Violet elements of
 * `WORKER_KIT_ELEMENT_NAMES_V1`, defined in the frame, built as `kit.js` and loaded after `bootstrap.js`. An element
 * joins here only when it joins the allow-list (`scripts/allow-list.mjs`'s `WORKER_KIT_TAGS`).
 *
 * Each `define` entry ends in a top-level `await` of its own definition, which a classic script cannot hold, so the
 * frame's build drops that line (`scripts/build-frame.mjs`) and the kit calls each definition itself.
 */

import { defineVioletAlert } from '@lushly-dev/violet-elements/alert/define';
import { defineVioletBadge } from '@lushly-dev/violet-elements/badge/define';
import { defineVioletButton } from '@lushly-dev/violet-elements/button/define';
import { defineVioletCheckbox } from '@lushly-dev/violet-elements/checkbox/define';
import { defineVioletDialog } from '@lushly-dev/violet-elements/dialog/define';
import { defineVioletDivider } from '@lushly-dev/violet-elements/divider/define';
import { defineVioletEmptyState } from '@lushly-dev/violet-elements/empty-state/define';
import { defineVioletIcon } from '@lushly-dev/violet-elements/icon/define';
import { defineVioletIconButton } from '@lushly-dev/violet-elements/icon-button/define';
import { defineVioletOption } from '@lushly-dev/violet-elements/option/define';
import { defineVioletSegment } from '@lushly-dev/violet-elements/segment/define';
import { defineVioletSegmentedControl } from '@lushly-dev/violet-elements/segmented-control/define';
import { defineVioletSelect } from '@lushly-dev/violet-elements/select/define';
import { defineVioletSlider } from '@lushly-dev/violet-elements/slider/define';
import { defineVioletSpinner } from '@lushly-dev/violet-elements/spinner/define';
import { defineVioletSwitch } from '@lushly-dev/violet-elements/switch/define';
import { defineVioletTextArea } from '@lushly-dev/violet-elements/text-area/define';
import { defineVioletTextField } from '@lushly-dev/violet-elements/text-field/define';

void Promise.all([
	defineVioletAlert(),
	defineVioletBadge(),
	defineVioletButton(),
	defineVioletCheckbox(),
	defineVioletDialog(),
	defineVioletDivider(),
	defineVioletEmptyState(),
	defineVioletIcon(),
	defineVioletIconButton(),
	defineVioletOption(),
	defineVioletSegment(),
	defineVioletSegmentedControl(),
	defineVioletSelect(),
	defineVioletSlider(),
	defineVioletSpinner(),
	defineVioletSwitch(),
	defineVioletTextArea(),
	defineVioletTextField(),
]);
