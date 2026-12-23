# Controls, phase C: the component state contract

The specification of phase C of [Controls](controls.proposal.md): the three rules of the
proposal's [section 4.6](controls.proposal.md#46-the-librarys-part) as codes in Specimen's story
contract, the declaration a component makes in its guide file, `violet-elements`' components
brought to the rules, and the declared contracts shipped as one file in the library's package.

## Status

- **State:** drafted 2026-12-04 for [#2489](https://github.com/lushly-dev/afd/issues/2489),
  after phase B ([#2488](https://github.com/lushly-dev/afd/issues/2488)) merged in #3946.
  C1 ([#4222](https://github.com/lushly-dev/afd/issues/4222)), Specimen's part, merged in
  #4288; C2 ([#4223](https://github.com/lushly-dev/afd/issues/4223)), fields and toggles,
  merged in #4352; C3 ([#4224](https://github.com/lushly-dev/afd/issues/4224)), choices and
  dates, merged in #4573; C4
  ([#4225](https://github.com/lushly-dev/afd/issues/4225)), navigation and disclosure, merged in #4727;
  C5 ([#4226](https://github.com/lushly-dev/afd/issues/4226)), overlays, merged in #4811;
  C6 ([#4227](https://github.com/lushly-dev/afd/issues/4227)), ship and enforce, merged in #5001.
- **Approved approach:** the proposal's sections 4.5, 4.6, 8 and 10. The owner was shown the
  recommendation "I recommend yes, as a later phase" for its question 6 and answered "Agree
  with all six recommendations". On 2026-12-04 he was shown this document's five questions
  again, with the recommendations revised after a look at the platform and other component
  libraries, and answered "Let's go with your new proposals"; [section 9](#9-the-owners-decisions)
  records each. This document holds where it is more exact than the proposal; what it settles
  that the proposal left open is under [What this settles](#8-what-this-settles).
- **Acceptance:** the issue's "Done when": `pnpm test:stories` holds every stateful component
  to the three rules, and the library ships its contracts as one file. The tests are in
  [section 7](#7-tests-and-exit).

## 1. The survey

Every component directory in `foundations/fast-af/packages/violet-elements/src/` was read on
2026-12-04 by one reader agent, citing a line for each claim, and the session checked a sample
first-hand. Two reviewers sampled the cites again and found the components it missed, which a
script over `custom-elements.json` then confirmed. It replaces the sampled table in the
proposal's section 2, whose eleven findings it confirms (the combobox's `selectValue()` is at
`violet-combobox.ts:848`, not `:815`).

**Which components.** A script listed each tag in the manifest with a public property named
`value`, `checked`, `open`, `expanded`, `selected` or `files`, or an event named `change`,
`input`, `open-change` or `expanded-change`: 47 tags. That list is
`MISSING_STATE_DECLARATION`'s ([section 4.2](#42-codes)); every tag on it declares its state or
says why it has none. `violet-data-grid`, `violet-file-explorer` and `violet-option-group`
are added by hand, since their selection events are not on it: 50 tags in all.

Two facts explain most of what breaks:

- **`$emit` bubbles, composes and can be cancelled by default**
  (`foundations/fast-af/packages/element/packages/fast-element/src/components/element-controller.ts:28`),
  so a child element's event leaves its host unless the host stops it.
- **A native `input` event leaves a shadow root.** The checkbox and the switch listen only for
  their inner input's `change` (`violet-checkbox.ts:274`, `violet-switch.ts:308`), so a person's
  click reaches the page as the host's `change` and a second, detail-less `input`.

S, A and Q are the rules Settable, Announced and Quiet as [section 2](#2-the-rules-exactly)
states them, Q being Echoed for a lifecycle entry: ✓ holds, ✗ breaks, ? not traced. `also` is
the event [section 3](#3-the-declaration) lets a declaration list.

**Declared, in this phase (33 tags):**

| Component | Declared state (`event`, `also`) | S | A | Q | What breaks |
| --- | --- | --- | --- | --- | --- |
| `violet-text-field` | `value` (`input`, `change`) | ✓ | ✓ | ✓ | Nothing |
| `violet-text-area` | `value` (`input`, `change`) | ✓ | ✓ | ✓ | Nothing |
| `violet-time-picker` | `value` (`input`, `change`) | ✓ | ✓ | ✓ | Nothing |
| `violet-chat-composer` | `value` (`input`) | ✓ | ✗ | ✓ | Typing lets the inner field's detail-less `input` out (`violet-chat-composer.ts:138`, `:262`) |
| `violet-slider` | `value` (`input`, `change`) | ✓ | ✓ | ✓ | Nothing (`slider.events`) |
| `violet-range-slider` | `valueStart`, `valueEnd` (`input`, `change`) | ✓ | ✓ | ✓ | Not in the shared rule `form.participation` though form-associated (`:427`) |
| `violet-radio` | `checked` (`change`) | ✓ | ✓ | ✓ | Nothing |
| `violet-checkbox` | `checked` (`change`, `input`) | ✓ | ✗ | ✓ | The native `input` leaks with no detail |
| `violet-switch` | `checked` (`change`, `input`) | ✓ | ✗ | ✓ | The same |
| `violet-radio-group` | `value` (`change`) | ✓ | ✗ | ✓ | A click lets the radio's `change` `{ checked, value }` out beside the group's (`:198`) |
| `violet-segmented-control` | `value` (`change`) | ✓ | ✗ | ✓ | `change` has no detail (`:297`, `:359`); the segment's `select-request` `{ value }` leaks; a click on the chosen segment emits again |
| `violet-select` | `value` (`change`, `input`) | ✓ | ✗ | ✓ | Choosing the chosen option emits again (`:808`) |
| `violet-listbox` | `value` (`change`, `input`) | ✓ | ✓ | ✓ | Nothing; `selectedValues` is its multiple mode's reading of `value` ([3](#3-the-declaration)) |
| `violet-combobox` | `selectedOptionValue` (`change`, `input`) | ✗ | ✗ | ✓ | Assigning changes the submitted value and not the shown text; only `selectValue()` does both (`:848`); `change` carries the text as `value` and the choice as `selectedValue`, not `selectedOptionValue` (`:866`) |
| `violet-color-picker` | `value` (`change`, `input`) | ✓ | ✓ | ✓ | Nothing for `value`; its popup's `open` is not declared (below) |
| `violet-file-upload` | `files` (`change`, `input`) | ✓ | ✗ | ✓ | A removal also emits `remove` `{ file, index, files }` (`:785`) |
| `violet-calendar` | `value`, `start`, `end` (`change`, `input`) | ✓ | ✗ | ✓ | In range mode the detail gives an empty end as `null` where the property reads `""` (`:435`); re-picking the picked day emits again (`:439`). `locale-change` (`:384`) is not state |
| `violet-date-picker` | `value` (`change`, `input`) | ✓ | ✓ | ✓ | Nothing for `value`; a script's `open` emits (`:509`), which is not declared (below) |
| `violet-date-range-picker` | `start`, `end` (`change`, `input`) | ✓ | ✗ | ✓ | The calendar's `input` leaks (no `@input`, `:247`) |
| `violet-pagination` | `page` (`change`) | ✓ | ✗ | ✓ | `page-change` `{ page }` and a detail-less `change` (`:252`) |
| `violet-tabs` | `activeid` (`change`) | ✓ | ✗ | ✗ | `change` carries the tab element (`:426`); a script's write emits, at startup too (`:301`) |
| `violet-carousel` | `activeIndex` (`change`) | ✓ | ✗ | ✗ | `slide-change` and a detail-less `change`; a script's write emits (`:341`) |
| `violet-accordion-item` | `expanded` (`change`) | ✓ | ✗ | ✓ | Announces a request (`:230`); its parent changes it, and the parent's own `change` `{ item, expanded }` (`violet-accordion.ts:97`) announces for it |
| `violet-tree` | `value` (`change`) | ✓ | ✗ | ✓ | The item's `select-request` leaks; re-selecting emits again (`:502`) |
| `violet-reasoning-block` | `expanded` (`change`) | ✓ | ✗ | ✓ | A click toggles it and announces nothing (`violet-reasoning-block.ts:176`) |
| `violet-tool-result-card` | `expanded` (`change`) | ✓ | ✗ | ✓ | The same (`violet-tool-result-card.ts:288`) |
| `violet-dialog` | `open` (`open-change`), lifecycle | ✓ | ✗ | ✓ | A person's change carries no `reason`; a script's write already echoes (`:473`, `:381`) |
| `violet-confirm-dialog` | `open` (`open-change`), lifecycle | ✓ | ✗ | ✗ | Emits no `open-change`: the manifest lists only `confirm` and `cancel`, and it stops its inner dialog's (`violet-confirm-dialog.ts:136`), so a script's write echoes nothing and a person's cancel announces only `cancel` (`:159`) |
| `violet-popover` | `open` (`open-change`), lifecycle | ✓ | ✗ | ✓ | No `reason`; a script's write echoes (`:165`) |
| `violet-menu` | `open` (`open-change`), lifecycle | ✓ | ✗ | ✓ | No `reason`; a script's write echoes (`:367`) |
| `violet-teaching-tip` | `open` (`open-change`), lifecycle | ✓ | ✗ | ✗ | No `reason`; a script's close also emits `dismiss` (`violet-teaching-tip.ts:400`) |
| `violet-toast`, `violet-snackbar` | `open` (`open-change`), lifecycle | ✓ | ✗ | ✓ | No `reason`, a timer's close included; a script's write echoes (toast `:296`, snackbar `:242`) |

`request-close` (a cancelable request before a dialog closes), `dismiss` `{ reason }`, `invoke`
and `cancel` carry no declared property and are not announcements of it
([section 2](#2-the-rules-exactly)); they stay, so their listeners in Loam's palette
(`palette.ts:68`), `violet-confirm-dialog` (`:52`) and the todo examples
(`packages/examples/todo/frontends/react/src/App.tsx:461`, `:474`;
`packages/examples/todo/frontends/fast-af/src/todo-app.ts:353`, `:365`) are unaffected.

**A field's popup is not declared.** `violet-select` (`:351`), `violet-combobox` (`:349`),
`violet-color-picker`, `violet-date-picker` and `violet-date-range-picker` have a public `open`
for the list or panel a person chooses from. It is part of choosing, not a state an application
binds, so none declares it, and its events are not this phase's. The proposal's survey counted
`violet-color-picker`'s unsettable `open` and the date pickers' noisy `open-change` as breaks;
the date pickers' echo is what a lifecycle entry asks for, and declaring the popups' `open` as
lifecycle entries, with the color picker's made settable, is a follow-up filed with C6.

**Not declared (17 tags), each with `stateless` and its reason:**

| Component | Reason |
| --- | --- |
| `violet-accordion` | Its items hold the state; its own `change` is removed in C4 ([section 6](#6-the-work-in-order)) |
| `violet-option-group` | Its options hold the state; `group-state-change` is not a person's change |
| `violet-option`, `violet-segment`, `violet-tree-item` | Their parent holds the state (`violet-tree-item`'s `expanded` is left out, below) |
| `violet-tooltip` | Opens on hover and focus (`violet-tooltip.ts:379`); presentation, not a choice |
| `violet-color-swatch`, `violet-progress` | Shows a value a person does not change |
| `violet-data-grid`, `violet-gantt`, `violet-file-explorer` | Selections and expansion of many rows; a follow-up issue |
| The six `violet-data-grid-*` cell editors (`-rating`, `-pill-select`, `-multi-picker`, `-persona-picker`, `-reference-picker`, `-attachment-cell`) | Edit a cell inside the grid and are bound through it; the same follow-up |

Seventeen tags have no guide file and need one to carry `state` or `stateless`:
`violet-calendar`, `violet-carousel`, `violet-pagination`, `violet-date-range-picker`,
`violet-chat-composer`, `violet-snackbar`, `violet-teaching-tip`, `violet-color-swatch`,
`violet-data-grid`, `violet-gantt`, `violet-file-explorer` and the six editors. The step
that touches each adds it.

**Who listens.** These listeners depend on a script's write emitting or on an event this phase
changes. Each moves, or is checked, in the pull request that changes its component, and that
step's exit runs Loam's suites:

- Five listeners watch an overlay's `open-change`, and a lifecycle entry
  ([section 2](#2-the-rules-exactly)) keeps the echo they rely on, so none moves; C5 checks each
  with the added `reason`, which none reads.
  `endpoints/loam/packages/chrome/src/elements/palette.ts:70` calls `violet-dialog`'s `hide()`
  and resets its own state on the `open-change` that follows (`:383`), and cancels
  `request-close` (`:68`, `:378`). `endpoints/loam/packages/chrome/src/rail/switcher.ts:64`
  listens to `violet-popover`'s `open-change` but sets its own state after `show()` and `hide()`
  (`:251`, `:267`) and ignores an unchanged one.
  `endpoints/loam/packages/chrome/src/new/new-menu.ts:224` keeps `aria-expanded` and focus in
  step with `violet-menu`'s, reading only `detail.open` (`:225`). Inside the library,
  `violet-confirm-dialog` focuses its Cancel button on its inner dialog's `open-change` after a
  script opens it (`violet-confirm-dialog.ts:51`, `:141`), and
  `foundations/fast-af/packages/violet-elements/src/foundations/violet-popover-layer.ts:91`
  re-promotes popovers on a dialog's `open-change`.
- `endpoints/loam/packages/chrome/src/sections/tree.ts:300` acts on every `violet-tree`
  `change`, including Enter on the selected item, which it treats as choosing it again
  (`:346`). C4 keeps that path: a person's Enter on the selected item stops emitting `change`,
  so the listener moves to the tree's activation, which C4 adds as its own event.
- `endpoints/loam/packages/chrome/src/sections/tree.ts:303` reads `expanded-change`, which this
  phase leaves as it is.

The listeners on `violet-listbox`'s and `violet-segmented-control`'s `change`, in Loam and the
todo examples, read `detail.value` or `event.target.value` and are unaffected. No listener was
found for `page-change`, `slide-change`, `toggle-request` or `select-request`. Loam's
`endpoints/loam/packages/web/test/browser/documents/new.test.ts:871` calls `select.selectValue()`
as a person would, which [decision 1](#9-the-owners-decisions) keeps working.
`site/js/vendor/fast-af.js` is a built copy and is rebuilt after the changes.

## 2. The rules, exactly

A component's **declared state** is a property named in its guide file
([section 3](#3-the-declaration)). An event **announces** a declared property when it is named
`input` or `change`, or its `detail` holds a key of that property's name. An event comes **from
the host** when a listener on the host, not in the capture phase, receives it: that is what
leaves the host, so an event the component stops inside its shadow tree, or on the slot or
light-DOM child it came from, is not from the host. One it stops in a listener on the host
itself still is, since `stopPropagation()` does not stop other listeners on the same node.
Only the **watched types** count: the events the manifest lists on any tag, since a child's
event that reaches the host is the host's to answer for (section 4.4), the declared `event` and `also`, and
`input` and `change`. A `focusin` or `click` that follows a write is
not the component's to answer for.

1. **Settable.** Assigning the property from script makes it read back as assigned and changes
   what is shown. For a `control` property of a form-associated component, it also changes
   the entries the element contributes to the form. A method is never the only way to set it.
2. **Announced.** A person's action, or the component's own timer, that changes the property
   emits its declared `event` from the host once, with a `detail` holding the new state under
   the property's name, equal to what the property reads after the event. Besides it, the
   other event of the native pair, `input` or `change`, may come from the host once for the
   same action with the same `detail`, if the declaration lists it under `also`, as a native
   `input` and `select` do. No other event from the host announces the property. An action
   that changes nothing emits neither, with one exception: a field that announces each edit
   on `input` and commits on `change`, as a native text input does, emits that `change` when a
   person commits, announcing the edits since the last `change`. Each edit is its own action,
   so a play's `person` window holds one.
3. **Quiet.** Assigning the property from script emits no event of a watched type from the
   host as a result, including a task later, as an overlay's native `toggle` and a dialog's
   `close` come.

Two declared properties with the same `event` share one emission whose `detail` holds each it
changed (a range's `start` and `end`). Properties with different events are announced apart, and an
event that announces nothing declared, such as a date picker's `open-change` as its panel
closes on a pick, is not restricted.

**Lifecycle state.** An overlay's `open` is declared `lifecycle`
([section 3](#3-the-declaration)), and rule 3 becomes **Echoed** for it: assigning the property
from script, in a way that changes it, emits its declared `event` from the host once before the
`script` window settles ([section 4.1](#41-evidence-from-a-play)), with a `detail` holding the
new state and no `reason`, and emits no other event of a watched type; a write that changes
nothing emits nothing. The platform's `toggle` comes a task later, which the window allows. Rule
2 adds that a change this element's own script write did not make carries a `reason` in the
`detail`: a person's action, a call of one of its `personMethods`, the component's own timer, or
the browser's light dismiss of a `popover="auto"` element, which also closes one when a script
opens another popover or a modal dialog elsewhere. The `reason` is one of the entry's `reasons`,
named as the component already names that cause in `request-close`'s `source` and `dismiss`'s
`reason` (`"keyboard"`, `"overlay"`, `"close-button"`, `"timeout"`, `"dismiss-button"`), with
new names in the same style (`"trigger"`, `"light-dismiss"`, `"cancel"`). An application or
binder reads a `reason` as "not this element's script write", and an event without one as its
echo; a light dismiss may have come from a script elsewhere, which the component cannot tell
from inside. This follows the platform, whose `<details>`, popovers and `<dialog>` fire `toggle`
on a script's change too, and the web-component libraries, Fluent's among them, that announce
every open and close ([decision 4](#9-the-owners-decisions)); a value's Quiet follows the same
sources, which agree that a value set from script announces nothing.

**Methods.** A public method that only opens or closes (`show()`, `hide()`, `toggle()`) is a
script's write and does what a write of the property does: an overlay's echoes with no `reason`,
whether the method writes the property or, as in menu and popover, calls the Popover API
(`violet-menu.ts:206`, `violet-popover.ts:196`). A method that acts as a person may announce as
a person's action does, and its entry lists it under `personMethods`, as the platform's
`click()` and `requestSubmit()` fire events where `submit()` and `stepUp()` do not:
`selectValue()`, `toggleValue()`, `setFiles()`, `clearFiles()`, `removeFileAt()` and
`goToPage()` for values, and dialog's `requestClose(source)` and toast's and snackbar's
`dismiss(reason)` for overlays, whose argument is the `reason`. A public `handle…` method that
the component's template binds to an event is its internals, not a method an application calls,
and is outside this classification; Loam's new-document menu calls one as a person would
(`new-menu.ts:286`). The classification is documentation: the guide check confirms only that
each listed method exists ([section 3](#3-the-declaration)), and plays assign properties, so no
code calls a method to check what it emits. Any other method is a script's write
([decision 1](#9-the-owners-decisions)).

**A person's change that goes through the setter.** In tabs and carousel a person's action
assigns the property, which today is also how it announces (`violet-tabs.ts:200`,
`violet-carousel.ts:382`). Quiet writes need those components to announce from the person's
path, not from the property's change callback. Menu's person's path also goes through the
Popover API and its `toggle` (`violet-menu.ts:333`); C5's marking (section 6) decides its
`reason`.

## 3. The declaration

A component guide (`<tag>.guide.json`) gains `state` or `stateless`, not both.

- **`state`** is a list of entries, one per declared property. `binds` says which binder an
  entry is for: `control` for a value a form holds (phase B's `bindControl`), `view` for a
  disclosure or position (`bindViewState`).
- **`stateless`** is the reason the component declares none.

```jsonc
// violet-date-picker.guide.json
"state": [
  {
    "property": "value",
    "event": "change",
    "also": ["input"],
    "binds": "control",
    "kind": "text",
    "format": "date",
    "label": { "attribute": "label" },
    "disabledProperty": "disabled",
    "requiredProperty": "required"
  }
]

// violet-dialog.guide.json
"state": [
  {
    "property": "open",
    "event": "open-change",
    "binds": "view",
    "lifecycle": true,
    "reasons": ["keyboard", "overlay", "close-button"]
  }
]
```

- **At most one `control` entry per tag,** since phase B's `bindControls` takes one contract
  per tag (`packages/view-state/src/controls/bind.ts:130`) and one element is one control. A
  component whose value has parts, or whose properties depend on a mode, declares them as
  `view` entries: `violet-range-slider`'s `valueStart` and `valueEnd`, `violet-calendar`'s
  `value`, `start` and `end` and `violet-date-range-picker`'s `start` and `end` are `view`
  entries, each read on its own by `bindViewState`. `violet-listbox` declares `value` alone
  (its multiple mode is `kind: "choices"` when `multiple` is set, which phase D reads from the
  element).
- **A `control` entry is a `ControlContract`** (`packages/view-state/src/controls/bind.ts:69`)
  as JSON, plus `binds`, `also` and `personMethods`: `kind`, `property`, `event`, `label`,
  `choices`, the optional `*Property` names and `format`. `secret` is not allowed: an
  application marks its secrets. `violet-file-upload`'s `files` holds `File` objects, which no
  `ControlKind` takes (`packages/view-state/src/controls/types.ts:7`), so it is a `view` entry.
- **A `view` entry** has `property`, `event`, `also` and `personMethods`, and, for an overlay's
  `open`, `lifecycle: true` and `reasons`, the non-empty list of `reason` strings its changes
  other than a script's can carry ([section 2](#2-the-rules-exactly)).
- **`also`** may hold only `input` or `change`, and not the entry's own `event`.
- **`personMethods`** lists the public methods that act as a person for the property and may
  announce; a method not listed is a script's write.
- **Checked when guides load:** each `property` is a public property, each `event` and `also`
  an event, and each of `personMethods` a public method, of the tag in the manifest; a
  property appears once per component; a `control` entry of kind `choice` or `choices` names
  its `choices`; `lifecycle` and `reasons` appear together and only on a `view` entry. A
  failure is a guide problem, as an unknown member is today. A protected field is not public,
  though the manifest's schema keeps it among the properties other channels read, and naming
  one is an error even with a plugin configured, since no plugin can make it public
  ([#4328](https://github.com/lushly-dev/afd/issues/4328)). With a plugin configured, an
  unknown property or event is deferred at load, since the plugin's schema source could add it
  in the page; the contract run settles it against the schema a story of the tag reports there,
  or the manifest's when no story does, and reports what is still missing as
  `GUIDE_UNKNOWN_MEMBER`, an error. That a tag on the 47-tag list has
  `state` or `stateless` is checked by the contract instead, as `MISSING_STATE_DECLARATION`,
  at the rule set's severity: a load problem is always an error, and a tag can have no guide
  file.

The schema change is to `foundations/specimen/src/guide-schema.ts` and the committed
`schema/guide/` files.

## 4. The check

### 4.1 Evidence from a play

A play shows each rule through two helpers exported beside `claim()` from
`@lushly-dev/specimen/evidence`, the browser-safe entry a story already imports. Without a
state recorder (such as under `specimen run` or Storybook), they run what they are given and
wait two animation frames for the component to draw, so a story still runs outside a contract
run.

```ts
import { claim, person, script } from '@lushly-dev/specimen/evidence';

await person(select, 'value', () => userEvent.click(secondOption)); // as a person
await script(select, 'value', 'b');                                 // assigns, then records
await claim(select, 'state:value', 'shows-b', () => expect(trigger).toHaveTextContent('B'));
```

- **`person(element, property, act)`** records the events from the host from the start of
  `act` until it has settled, with the property's value before and after. `act` may wait for
  the component's own timer.
- **`script(element, property, value)`** reads the property, assigns the value and records the
  events from the host until it has settled, then reads the property back and, for a `control`
  property of a form-associated element in a form, every entry the element contributes to it.
  The window holds the value before and after, as a `person` window does.
- **Order.** The channel keeps `person` windows, `script` windows and claims in the order they
  ran, so a `state:<property>` claim counts for the `script` window before it on the same
  element and property. A `state:` claim needs a check, as a `guide:` claim does
  (`foundations/specimen/src/evidence.ts:37`).
- **Settled** is two animation frames and then 100 ms with no event, the wait Specimen's event
  recorder already gives an absent event (`DEFAULT_ABSENT_WAIT_MS`,
  `foundations/specimen/src/browser/events.ts:22`).
- **Recorded** is every event of a watched type (section 4.4) that a listener on the host receives outside
  the capture phase, with
  its `detail` as the event channel describes it. The record is a new channel of the evidence,
  `state`, kept only in contract and coverage runs. Values are compared structurally after the
  same serialization, a `File` by its name, size and type, and `undefined` as
  `{ $undefined: true }`, which no string equals (#4359).
- **Plumbing.** `runStory` passes only `observe` to the browser today
  (`foundations/specimen/src/contract.ts:36`); C1 also passes each tag's declarations.
  `ContractRun.rules` becomes a list, and `ContractFinding` gains `property` and `story`
  (`foundations/specimen/src/types.ts:583`).

Settable's "what is shown" is not observable generically: the play asserts it after `script`
and links the assertion with `claim(element, 'state:<property>', …)`, as `guide:` claims are
linked today.

### 4.2 Codes

Added to the story contract (`foundations/specimen/src/contract.ts`) under a second rule set,
`component-state@1`, reported beside `fastbot-parity@1`.

| Code | When |
| --- | --- |
| `MISSING_STATE_DECLARATION` | A tag with a public property named `value`, `checked`, `open`, `expanded`, `selected` or `files`, or an event named `change`, `input`, `open-change` or `expanded-change`, has neither `state` nor `stateless` |
| `MISSING_PERSON_EVIDENCE` | No `person` window changed a declared property |
| `MISSING_SCRIPT_EVIDENCE` | No `script` window changed a declared property, or no `state:<property>` claim after one that did |
| `STATE_NOT_APPLIED` | After `script`, the property read back other than assigned, or, for a `control` property of a form-associated element, the form entry did not change with it |
| `STATE_NOT_ANNOUNCED` | A `person` window changed the property and its declared `event` did not come from the host, or, for a lifecycle entry, a `script` window changed it and no echo came |
| `STATE_ANNOUNCED_TWICE` | A `person` window, or a lifecycle entry's `script` window, had the declared `event` more than once, an `also` event more than once, or another event that announces the property |
| `STATE_DETAIL_MISMATCH` | The declared `event` or an `also` event lacks the property in its `detail`, or holds other than the property read after, or the two carry different `detail`s; or, for a lifecycle entry, a `person` window's lacks a `reason` from the entry's `reasons`, or a `script` window's has one |
| `STATE_ANNOUNCED_UNCHANGED` | A `person` window, or a lifecycle entry's `script` window, that left the property as it was had an event that announces it, other than a commit `change` after an `input` since the last `change` |
| `STATE_WRITE_NOT_QUIET` | A `script` window recorded any event, other than a lifecycle entry's one echo |

Each finding names the component, the property and the story, with a suggestion, as the codes
of `fastbot-parity@1` do.

**Severity is set per component.** `specimen.config.json` gains `contract.state`: a default
(`"warning"` unless set) and a list of tags held at `"error"`. Each step from C2 adds the tags it
brings to the rules, so a component fixed in one step cannot regress in a later one unseen; C6
sets the default to `"error"`.

### 4.3 Fixtures

Specimen's tests gain one passing and one failing fixture per code under
`foundations/specimen/fixtures/state/`: a small element that holds each rule, and one that
breaks exactly that rule. Among them are an element that stops a child's event inside its shadow
tree (passing), one that emits a task after a write (failing `STATE_WRITE_NOT_QUIET`), a
lifecycle element that echoes a write a task later (passing), and lifecycle elements that stay
quiet on a write (failing `STATE_NOT_ANNOUNCED`), put a `reason` on the echo or leave it off a
person's close (failing `STATE_DETAIL_MISMATCH`), echo twice (failing `STATE_ANNOUNCED_TWICE`),
echo a write that changes nothing (failing `STATE_ANNOUNCED_UNCHANGED`) or emit another watched
event beside the echo (failing `STATE_WRITE_NOT_QUIET`). Each failing fixture is seen to fail
before its code is written (`maintain-gates`).

### 4.4 What review of C1 settled

[#4333](https://github.com/lushly-dev/afd/issues/4333) closed six gaps that review of C1 found,
each with a test that fails without it:

- **A window watches every event the manifest lists on any tag,** with the declared ones,
  `input` and `change`, since a child's event, such as a segment's or a tree item's
  `select-request`, comes from the host when it reaches the host, and the manifest lists it on
  the child (fixture `s-leaks-child`). That includes a light-DOM child's event the host stops
  in a listener on itself, which section 2 counts as from the host: `violet-listbox`
  (`:183`, `:341`), `violet-select` (`:443`, `:693`) and `violet-combobox` (`:417`, `:724`)
  stop `violet-option`'s `request-select` `{ value }` that way, so C3 moves each stop to the
  option or the slot, as C2 and C4 do for the segment and the tree item.
- **A `person` window reads the tag's other declared properties too,** so a sibling the same
  action changed (a range's `end` with its `start`) is held to rule 2 on that window's events:
  one emission's `detail` holds each property it changed (fixture `s-range`). An event of a
  type another entry of the tag declares, whose `detail` names that entry's property and not
  this one, is that entry's announcement, so a choice that also closes a list emits `change`
  and `open-change` once each; it still holds this property to its `detail` when this one
  changed. One that names neither, such as a native `input` with no detail, stays this
  property's to answer for. A commit that leaves a sibling as it was, and names it, still ends
  that sibling's pending edits.
- **The pair's other event carries the declared event's `detail`,** compared whole, so an
  `input` and a `change` for one action cannot disagree.
- **`component-state@1` runs only for a project with the `guides` key.** A guide source
  (`guideSources`) gives shared rules, not a component's guide, so it does not count.
- **A tag in `contract.state.error` that the manifest does not describe is refused** before any
  story runs, so a misspelt tag cannot stay a warning unseen.
- **The recorder is in place before a story's modules load,** in `resolve` as well as at mount,
  so a story that replaces `FormData` at module scope cannot become the recorder's own (fixture
  `s-form-patched`).
- **A coverage run records windows without the declarations,** so it watches only `input` and
  `change` and reads no siblings; only a contract run applies the rules.

## 5. The shipped file

- **`state-contracts.json`** at the root of `@lushly-dev/violet-elements`, generated from the
  guides by `scripts/state-contracts.mjs` (`pnpm state-contracts:build`), validated in `build`
  (`--check`), listed in `files` and exported as `./state-contracts.json`.
- **Shape:** `{ "version": 1, "library": "violet-elements", "components": { "<tag>": [<entry>] } }`,
  the declared entries only, keys sorted, so a diff reads as the guides changed.
- **Drift:** `test:stories` fails when the committed file differs from what the guides give,
  as the pack check does today.
- The library imports nothing from AFD for it, and `afd-view-state` imports nothing from the
  library: phase D reads the file by path from the installed package. Phase D passes a
  `control` entry to `bindControl` without `binds`, `also` and `personMethods`, and settles how
  its registry hears an `also` event, since phase B's custom-element binder listens on `event` alone
  (`bind.ts:731`) while its native binder listens on `input` and `change`.

## 6. The work in order

Each step is one pull request and one sub-issue of [#3741](https://github.com/lushly-dev/afd/issues/3741):
C1 to C6 are #4222 to #4227.

- **Provenance.** C1 edits Specimen, which keeps per-file provenance records, and carries a
  changeset for `@lushly-dev/specimen`. The
  `violet-elements` package is its own unit, outside FAST-AF's records
  (`.claude/skills/prepare-pr/references/gates.md`), so C2 to C6 need none unless they touch
  FAST-AF's other packages.
- **Each component step** regenerates `custom-elements.json` and the committed pack, which
  `test:stories`' drift check compares (`scripts/run-stories.mjs`), adds its tags to
  `contract.state`'s `"error"` list, adds the guide files its tags lack, and carries a
  changeset for `@lushly-dev/violet-elements` that names each event changed and how a listener
  moves. Each is a change of behaviour in a preview package.

| Step | What | Done when |
| --- | --- | --- |
| C1. Specimen | The `state` and `stateless` guide fields, with `lifecycle`, `reasons` and `personMethods`, and their checks; `person`, `script` and the `state` channel; the nine codes, at `"warning"` by default with the per-tag list; the fixtures | Specimen's tests pass with every failing fixture failing on its code; `violet-elements`' `test:stories` lists the codes as warnings and stays green |
| C2. Fields and toggles | text-field, text-area, time-picker, chat-composer, slider, range-slider, radio, checkbox, switch, radio-group and segmented-control. Give the leaked native `input` the host's detail or stop it; stop the radio's and segment's events at their group's slot, not in a listener on the group; give segmented-control's `change` a `{ value }` detail and emit only on a change; chat-composer announces typing. Add range-slider and color-picker to `form.participation` | These eleven at `"error"` |
| C3. Choices and dates | select, listbox, combobox, color-picker, file-upload, calendar, date-picker and date-range-picker. Nothing on re-choosing; combobox's `selectedOptionValue` sets the text too and its `change` carries `selectedOptionValue` ([decision 2](#9-the-owners-decisions)); `remove` loses `files`; the calendar's range detail gives `""` as the property does, and nothing on re-picking; the calendar's `input` stops at the range picker; the option's `request-select` stops at the option or the slot, not on the host (4.4) | These eight at `"error"` |
| C4. Navigation and disclosure | tabs (`change` with `{ activeid }`, quiet writes, nothing at startup), pagination (`change` with `{ page }`, no `page-change`), carousel (`change` with `{ activeIndex }`, no `slide-change`, quiet writes), accordion-item (`change` `{ expanded }` from each item a person's action changed, the accordion's own `change` removed), tree (`value` only, no leaked `select-request`, nothing on re-select, an activation event for Loam's tree), reasoning-block and tool-result-card (`change` `{ expanded }`). `stateless` on accordion, option, option-group, segment and tree-item. A stop that a group makes in a listener on itself moves to the slot or the child | These seven at `"error"`; Loam's suites pass |
| C5. Overlays | dialog, confirm-dialog, popover, menu, teaching-tip, toast and snackbar declare `open` as lifecycle entries with their `reasons` and `personMethods`. A script's `open` and `show()`, `hide()` and `toggle()` echo once, with no `reason` and no other watched event: teaching-tip emits `dismiss` only on a change with a `reason`, and confirm-dialog gains `open-change`, echoing a script's write and announcing a person's cancel and its inner dialog's close with their `reason` (`"cancel"`, `"keyboard"`, `"overlay"`, `"close-button"`); a person's confirm leaves it open and announces only `confirm` (`violet-confirm-dialog.ts:94`, `:189`). Each overlay keeps one pending cause, set only immediately before a call that will change `open` (after the `:popover-open` or `open` check, and after `request-close` was not prevented) and cleared when it emits or when the call that set it changes nothing. A person's path sets its `reason`: a trigger, popover's external-anchor click (`violet-popover.ts:279`), dialog's Escape and close button through `requestClose` (`violet-dialog.ts:398`, `:401`), teaching-tip's close button (`violet-teaching-tip.ts:187`), menu's and popover's own paths through `hide()` and `toggle()` (`violet-menu.ts:296`, `violet-popover.ts:210`), and the toast's and snackbar's `dismiss(reason)`. `openChanged`, `show()`, `hide()` and `toggle()` set the cause to a script's only when none is pending, since FAST calls `openChanged` inside the setter a person's path also uses. A close the browser makes with nothing pending gets a fallback before `open` is written: `handleToggle` (`violet-menu.ts:331`, `violet-popover.ts:214`, `violet-teaching-tip.ts:388`) sets `"light-dismiss"`, and dialog's `handleClose` (`violet-dialog.ts:375`) sets `"keyboard"` for a close without `cancel`, as Chrome makes on a second Escape (`violet-confirm-dialog.ts:149`), assuming no `<form method="dialog">` inside, which neither the library nor Loam has. Dialog's `handleCancel` tells Escape (`"keyboard"`) from a `closedby="any"` click outside (`"overlay"`, `violet-dialog.ts:538`) for `request-close`'s `source` and the `reason`. Loam's palette, switcher and new-document menu (`new-menu.ts:286`), `violet-confirm-dialog` and `violet-popover-layer` keep their `open-change` listeners and are checked | These seven at `"error"`; Loam's suites pass |
| C6. Ship and enforce | `stateless` with the follow-up issue on the grid, its six editors, gantt, file-explorer, tooltip, color-swatch and progress; `state-contracts.json`, its drift check and its place in `scripts/verify-package-exports.mjs`' allowlists (`:80`, `:122`); follow-up issues for the composite widgets and the fields' popups; `contract.state`'s default at `"error"`; the rebuilt `site/js/vendor/fast-af.js`; follow-up issues for renaming the overlays' `open-change` to the native `toggle` and for moving combobox's `value` toward the value it submits, as a native `<select>`'s is ([section 9](#9-the-owners-decisions)) | `pnpm test:stories` passes with every tag on the list declared or `stateless` and every declared one held to the rules: the issue's "Done when" |

**Out of this phase:** the grid, its editors, the Gantt chart, the file explorer and the
tree's expansion ([decision 3](#9-the-owners-decisions)), kept visible by their `stateless` reasons
and a follow-up issue filed with C6.

## 7. Tests and exit

- C1: per code, a failing fixture and the passing one; the guide checks of section 3, each with
  a failing guide; `person` and `script` without a state recorder run their argument, wait two
  animation frames when `requestAnimationFrame` is present, and record nothing.
- C2 to C5: each changed component's stories use `person` and `script` for every declared
  property; each fix has a story that failed before it.
- C6: the drift check fails on a hand-edited `state-contracts.json`; in a Chromium test, every
  `control` entry is bound with `bindControl` to a mounted element and a value of its `kind` is
  written and read back through a `ControlRegistry`, since `bindControl`'s validation checks
  names, not kinds (`bind.ts:151`).
- Each step runs `pnpm verify` on the `.nvmrc` Node.

## 8. What this settles

Against the proposal's section 4.6, this document:

- **declares by property, not by component,** since three components hold more than one state,
  and says which binder each is for (`binds`), with at most one `control` per tag;
- **reads "one event" as one per declared event,** allowing the native `input` and `change` pair
  under `also` (decision 5), so a component announces as a native control does. The proposal's
  survey counted the pair as a break; this reading keeps select's, listbox's, slider's,
  calendar's, file-upload's and date-picker's events as they are;
- **leaves a field's popup `open` undeclared,** as part of choosing;
- **defines announcing** as an event named `input` or `change`, or one whose `detail` holds the
  property, so `request-close`, `dismiss` and `invoke` stay;
- **records what leaves the host,** so a component that stops a child's event passes;
- **times Quiet and an echo past the next task,** since an overlay's native events come a task
  later;
- **declares an overlay's `open` as lifecycle state,** echoed on a script's write as the
  platform and Fluent do, with a person's change told apart by `reason` (decision 4). The
  proposal had a script's `open` go quiet;
- **covers a change the component makes itself** (a toast's timer) as a person's;
- **puts a method that acts as a person outside Quiet,** listed under `personMethods` (decision 1);
- **checks through two play helpers,** since a person's change cannot be told from a script's
  by `isTrusted` when plays drive the page with synthetic events;
- **raises severity per component as each step lands,** so the codes land before the
  components hold;
- **leaves the grid, its editors, the Gantt chart, the file explorer and the tree's expansion
  out** (decision 3), and the tooltip, the swatch and the progress bar as not a person's state.

## 9. The owner's decisions

The owner answered on 2026-12-04, "Let's go with your new proposals", to these five
recommendations, given in this order after a look at the platform, web.dev's and Lit's
guidance, and Shoelace's, Material Web's, Fluent's and React Aria's components. Values set
from script are quiet in all of them; an overlay opened or closed from script is announced by
the platform and the web-component libraries, and quiet only in React's controlled components.

1. **Methods.** `show()`, `hide()` and `toggle()` announce as the property they write does. A
   method that acts as a person (`selectValue()`, `setFiles()`, `goToPage()`) may announce and
   is documented as acting for a person, as the platform's `click()` and `requestSubmit()` fire
   events where `submit()` and `stepUp()` do not.
2. **Combobox's state.** Declare `selectedOptionValue`, and its assignment updates the shown
   text, keeping chosen value and typed text apart as React Aria (`selectedKey`, `inputValue`)
   and MUI (`value`, `inputValue`) do. Moving `value` toward the submitted value, as a native
   `<select>`'s is, is a follow-up issue.
3. **The composite widgets.** The data grid with its six cell editors, the Gantt chart, the
   file explorer and the tree's expansion are out of phase C, each `stateless` with a
   follow-up issue.
4. **Overlays keep announcing.** The seven overlays announce every open and close, a script's
   included, and a person's close adds a `reason` to the `detail`, as `dismiss` has, so a
   binder can tell it from a script's. Renaming `open-change` to the native `toggle` is a
   separate breaking change, filed as a follow-up.
5. **The native pair.** A component may emit `input` beside `change` for one action, declared
   under `also`, as native checkboxes and selects do and Shoelace and Material Web follow.

This document's readings, not the owner's words: a `reason` is required on every change other
than a script's, a person's open as well as a close, the component's own timer and the browser's
light dismiss included, so a binder can attribute each, and a light dismiss that a script
elsewhere caused carries one too, since the component cannot tell it apart (section 2); the
reasons reuse the names the components already give in `request-close` and `dismiss`;
`personMethods` lists, beyond the owner's examples, `toggleValue()`, `clearFiles()`,
`removeFileAt()`, dialog's `requestClose()` and toast's and snackbar's `dismiss()`, a template's
`handle…` methods are outside the classification, which is documentation and not checked; every
`script` window records the value before it writes, and `MISSING_SCRIPT_EVIDENCE` asks for one
that changed the property; and the guide fields are named `lifecycle`, `reasons` and
`personMethods` (section 3).
