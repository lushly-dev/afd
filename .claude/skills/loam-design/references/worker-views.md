# Worker views

A worker app's view is drawn by Loam's renderer from a tree the worker sends,
so it uses only the allow-listed kit: 18 Violet elements and 16 plain tags.
There is **no `class` and no `style`**: the chrome's CSS, tokens and patterns
in this skill do not apply. The frame's own sheet sets the page surface, text,
body type, heading font, body padding and the focus ring, in every theme,
density and forced colors; the elements draw themselves on Violet's tokens.
Design with structure, element choice and appearances, not styling.

`app-kit-list` returns the exact allow-list. A name off it is refused when it
runs, and `app-check` warns of a literal one (`APP_KIT_UNKNOWN`).

## Which element for what

| Need | Element | Key attributes |
| --- | --- | --- |
| An action | `violet-button` | Text child; `appearance` `primary` (one per view, the main action), `secondary`, `quiet`, `transparent` or `danger` (destructive); `disabled`; `type` |
| One line of text, a number, an email, a search | `violet-text-field` | `label`; `type` `text`, `search`, `email`, `number`, `tel` or `url`; `inputmode`; `required`, `min`, `max`, `step`, `minlength`, `maxlength`, `pattern`; `placeholder`; `supporting-text`; `readonly` |
| Several lines of text | `violet-text-area` | `label`, `rows`, `maxlength`, `placeholder`, `supporting-text`, `required` |
| One choice of several | `violet-select` with `violet-option` children | Select: `label`, `placeholder`, `value`, `required`. Option: text child, `value`, `selected`, `disabled` |
| Yes or no, submitted with other fields | `violet-checkbox` | Text child as its label; `checked`, `indeterminate`, `required` |
| A setting that takes effect at once | `violet-switch` | Text child as its label; `checked` |
| A status, a count, a tag | `violet-badge` | Text child; `color` `neutral`, `accent`, `success`, `warning` or `danger`; `appearance` `filled`, `outline` or `subtle`; `size` `sm`, `md` or `lg`; `icon` |
| A symbol | `violet-icon` | `icon`, a registered icon's name; `label`, or `decorative` when text beside it says the same |
| A break between groups | `violet-divider` | `appearance` `subtle` or `strong`; `orientation` |
| Nothing to show yet | `violet-empty-state` | `heading`, `message`; `appearance` `plain`, `subtle` or `outline` |
| A number on a range: a size, an opacity | `violet-slider` | `label`, `min`, `max`, `step`, `value`; `value-text` when the number alone does not say it ("40%"); `show-ticks` |
| One of a few views or modes, side by side | `violet-segmented-control` with `violet-segment` children | Control: `label`, `value`. Segment: text child, `value`, `disabled` |
| An action shown as a symbol: a toolbar, a row's hide or delete | `violet-icon-button` with a `violet-icon` child (`decorative`) | `label` (required: the button's name); `appearance` `primary`, `secondary`, `quiet` or `transparent`; `disabled` |
| A message that stays until it is dealt with: a refusal, a warning | `violet-alert` | Text child; a `span` with `slot="title"`; `tone` `default`, `info`, `success`, `warning` or `danger`; `announcement` `off`, `polite` or `assertive`; `dismissible` |
| Work under way | `violet-spinner` | `label` ("Generating"), or `decorative` when text beside it says the same; `size` `sm`, `md` or `lg` |
| A task that interrupts the view: a form, a confirmation | `violet-dialog` | A `span` with `slot="title"`, then its body and a `slot="footer"` group of buttons; `open`; `type` `modal`, `non-modal` or `alert`; `padding`; `no-close-button` |

Every element also takes the global attributes: `id`, `role`, `hidden`,
`title`, `lang`, `dir`, `tabindex`, `slot`, `data-part` and the `aria-*`
attributes. Each attribute has a closed type (an enum, a boolean, a bounded
number or a bounded string, never a URL); a value outside it is refused.

## Events, values and methods

- Fields, a select and a slider send `input` and `change` with `{ value }`; a
  checkbox and a switch add `{ checked }`; a segmented control sends `change`
  with the chosen segment's `{ value }`. Every tag sends `click`. A `form`
  sends no `submit`: put the action on its button's `click`.
- An alert sends `dismiss` when the person dismisses it: remove it then. A
  dialog sends `open-change` with `{ open }` after any open or close, the
  view's own included; a close the person made with Escape or the close
  button comes after a `request-close`, and the view treats it as cancelled.
- Set what a person sees with `setValue` and `setChecked`; the `value`
  attribute is for the first render.
- Methods are `focus`, `checkValidity`, `reportValidity`, `show` and `hide`.
  `focus`, `reportValidity`, `show` and `hide` (and setting or removing a
  select's or a dialog's `open`) run only
  while the view's frame has focus, and are refused otherwise, so move focus
  only in answer to the person's own action. A refused close leaves the
  dialog open: close it from the click or `change` that ends its task.
- Never name `autocomplete`: the renderer turns autofill off on text fields
  itself.

## Layout with plain tags

The plain tags are `div`, `span`, `p`, `h1`, `h2`, `h3`, `ul`, `ol`, `li`,
`section`, `header`, `footer`, `strong`, `em`, `label` (with `for`) and `form`.

- Lay the view out in document order: a `header` with the view's one `h1`, then
  a `section` per task with an `h2`, then lists. Headings go in order, without
  skipping a level.
- A list of records is a `ul` of `li`, each with its text and its actions;
  show `violet-empty-state` in its place while it is empty.
- Group a form's fields in a `form` in reading order, with the primary button
  last.
- `data-part` names a region (`data-part="items"`, lowercase with hyphens) for
  people reading the tree and for tests. Nothing styles it: the frame has no
  sheet that reads it.
- Keep a view short and single-purpose; a second task is a second `section`,
  not a second page.

## Labels and focus

- Give every field its `label` attribute; a `label` tag with `for` names a
  plain control by its `id`. Ids are scoped to the view.
- An icon-only button needs `aria-label`. A decorative icon or badge takes
  `decorative`.
- Show an error on the field: `invalid` with `error-text` saying how to fix
  it, not color alone.
- Keep the natural tab order; use `tabindex` only as `0` or `-1`.
- The theme comes from the host (`context.current.theme`); there are no colors
  to choose, and none to get wrong in dark or high contrast.
