---
name: afd-site-design
description: >
  Design rules for site/ (afd.dev, afd.design): tokens, colour fields, type,
  heroes, sections, tool pages, Refined UI, motion and checks. Use when editing
  site pages/CSS or reviewing site design; for Loam chrome, use loam-design.
---

# AFD Site Design

The site explains AFD to a developer in plain words and shows it working: every live
demo runs real command code in the browser. **Clear and practical, never hype.** The
owner's rule: say what the real value is in plain language, beautifully rendered. The
design follows one idea: **one loud thing at a time, then room to breathe.**

## Two sides

AFD has two sites that share one wordmark, type system and token layer:

- **afd.dev, Agent-First Development.** Opens on red (a person, the UI). Commands,
  code and packages.
- **afd.design, Agent-First Design.** Opens on mint (an agent). What a person sees
  and what an agent is told.

A tool's page has the same address on both sides (`site/violet/` and
`site/design/violet/`), and the Dev/Design switch in the nav links the pair. `<html>`
carries `data-side="dev"` or `data-side="design"`. Give a tool a page on both sides
only when each has something of its own to say.

**Public and working pages.** Every page is public (listed in `site/sitemap.xml`, no
`noindex`, a title naming Agent-First Development or Agent-First Design) except the
redirects, `404.html` and the working pages (`styleguide.html`, `fast-af/review/`), which
carry `noindex`; a working page says "A working page" where a visitor reads it.
`scripts/check-site.mjs` keeps the sitemap equal to the indexable pages and
`scripts/site-indexing.test.mjs` checks what each public page says; a new page goes in the
sitemap or in that test's `NOT_PUBLIC` list. A tool's page says what AFD is under its crumb (`.crumb-about`).

## Files

| File | What it is |
|------|------------|
| `site/index.html`, `site/design/index.html` | The dev home and the design home. `manifesto-3.html` and `manifesto-2.html` redirect to the dev home. |
| `site/<tool>/`, `site/design/<tool>/` | A tool's page, dev side and design side. |
| `site/css/tokens-m2.css` | **The token layer.** Every colour, size, space, motion and layer value. |
| `site/css/manifesto-2.css` | Base section and component styles. Tokens only. |
| `site/css/manifesto-3.css` | The proposal's changes to the base, loaded by every proposal page: nav switch, home hero, facts strip, the no-widows rule. |
| `site/css/area.css` | Scaffolding for the design home and every tool's page: the product hero and the plain `d-section`. |
| `site/css/area-kit.css` | Parts more than one tool's page uses: marks, chips, code tabs, package layers, install rows, steps, the foot. |
| `site/css/design.css` | The design side's mint hero and the design home's figures. |
| `site/js/refund-desk.js`, `site/js/design-refund.js` | The design home's working screen, Dana's refund drawn with Violet Components from what the shop's commands return, and what the page says beside it. Specimen captures the same screen file. |
| `site/design/refund/` | What the three design tools wrote or read for it: the token tree and its four looks (Violet), and the bench and captures (Specimen). |
| `site/css/<tool>.css`, `<tool>-dev.css` | One tool's own figures: shared by its two pages, then dev only. |
| `site/css/refined.css` | **The interface layer, Refined.** Loaded last by every page; rounds, raises and wells the controls, panels and drawn UI. See Interface below. |
| `site/svg/icons/site/` | The control icons, one `.icon--<name>` mask each in `manifesto-2.css`, drawn in Violet's system style (1.75 line, round caps, 2 to 2.5 corners). An icon-kit set: each icon's `icon.json` beside `outline-24.svg`, with `brief.md` and `provenance.md`. Draw a new one from scratch, never from an icon library; `foundations/fast-af/packages/violet-elements/icons/ATTRIBUTION.md` says how. |
| `site/css/home.css`, `site/js/agent-test.js`, `site/data/agent-test.json` | The dev home's own sections, and its three recorded tests: an agent with only the answer or the whole result, an agent with a request log or the journal, and an agent using a screen or commands. `js/refund-choice.js` runs the order picker. |
| `site/js/runtime.js` | The home pages' command registry. |
| `site/js/<tool>-runtime.js` | A tool's commands in the page, over a bundle in `site/js/vendor/`, or its recorded run. |
| `site/<tool>/` beside the page | What the tool wrote for the page, unedited: Specimen's `captures/` and `pack/`, Umbel's and Botcore's `runs.json`, FAST-AF's `library.json`. |
| `site/js/widows.js` | No one-word last lines. Every page imports it. |
| `scripts/build-site-*.mjs` | Build a vendor bundle (Violet, FAST-AF), the design home's screen, looks and captures (`refund`), the captures and the pack (Specimen), a recorded run (Umbel, Botcore), the home page's test numbers (`agent-test`, `--check` in `check-site`), or the social preview image (`og`, `site/og.png`). |
| `site/styleguide.html` | Living style guide, a working page. Reads tokens and draws samples from the real CSS, so it can't drift. |
| The family map on both homes | Generated from `scripts/release/inventory.json` (each map part's `summary` and `site` links) between `generated:maturity:map` markers; edit the inventory and run `pnpm maturity:sync`, never the block. |

Stylesheet order on a tool's page: `tokens-m2`, `manifesto-2`, `manifesto-3`, `area`,
`area-kit`, then `design` (design side only), then the tool's own.

The site's tokens are its own, though some share a name with Violet's old unprefixed ones
(`--color-text-muted`, `--shadow-well`, `--weight-medium`). The shared components read Violet's
`--violet-*` properties (violet-elements' token interface, version 4), so CSS that styles them,
in `site/fast-af/themes/` and `site/js/fast-af-*.js`, names `--violet-color-text-muted`, never the
site's token.

## Principles

1. **Show, don't claim.** Demos call real commands. Every number on a page is read
   from a run, not typed in. Scripted parts are labelled as scripted.
2. **Say what it is, in a sentence.** Someone who lands on a page knows what it is
   before they scroll, and every heading tells them something on its own. No slogans.
3. **One loud thing at a time.** A hero colour appears once as a hero. Loud fields are
   separated by rests.
4. **Colour has one job.** Red means a person or the UI; mint means an agent. A field
   colour tells you what kind of section you are in.
5. **Heavy, then thin.** A heading is one sentence: its first clause in Archivo Black,
   the rest in Space Grotesk Light at the same size.
6. **Room to breathe.** Sections are generous; backgrounds never hug their content.
7. **Motion marks a moment.** Nothing loops behind reading.

## Colour fields

Use the semantic field tokens, never raw colours. Full list in
[references/tokens.md](references/tokens.md).

| Field token | Job | Where it's used |
|-------------|-----|-----------------|
| `--field-signal` (bright red) | The single loudest statement | **A dev-side hero only** |
| `--field-rule` (salmon) | The honesty check | The dev home; and the person's half of `.both`, the design home's one split panel |
| `--field-agent` (mint) | The agent | A design-side hero; any section about the agent |
| `--field-deep` (dark green) | The agent at work | Package layers, a page's foot |
| `--field-ink` | Live demos, test results | Demos and terminals |
| `--field-rest` (cream) | Breathing room | Between colour fields |

**Placement rules**

- Bright red is a dev-side hero and nothing else. Never add a second red field.
- The salmon slab must never share a screen with the hero. Keep at least two sections
  between them.
- Never put two loud fields (signal, rule, agent) next to each other, and never two
  rests next to each other: that reads as one long "sea of text". Avoid two dark
  fields (ink, deep) in a row as well.
- The hero slash is tone-on-tone: use the matching `--numeral-on-*` token for the field.
- Small red text on light backgrounds uses `--accent-human-text`, not `--accent-human`
  (contrast).

**Dark scheme.** `prefers-color-scheme: dark` turns only the light surfaces: the page,
rests and their `--color-*` text, lines and accents (`tokens-m2.css`, section 8). The
colour fields keep their colour, and the fields and light demo windows listed there take
the light set back. So: text on a rest reads `--color-text`, never `--ink`, which stays the
fixed dark half of the ink/paper pair; text on a mint or red fill reads `--color-on-accent`.
A new loud field or light window joins that list, or carries `data-scheme="light"`.

## Interface: Refined

The site's controls follow AFD's component design, Refined (lushly-dev/afd#1430, decided by
the owner on 2026-11-17), so the site and the components it sells look like one system. It is
`site/css/refined.css`, loaded last by every page, its rules under `:root` so they outrank the
page styles. Put new interface parts there, or style them the same way.

- **Interface text is Inter** (`--font-ui`): navigation, buttons, fields, tabs, chips, pickers,
  and the text inside drawn UI. Headlines, statements, paragraphs and code keep Archivo Black,
  Space Grotesk and IBM Plex Mono.
- **Press or type into it: rounded** (`--radius-control` 8px, `--radius-mark` 5px for small marks);
  **panels a step more** (`--radius-panel` 14px). Posters, colour fields and crop
  marks stay square: the rounding is the contrast to them.
- **Surfaces and shadows, not outlines.** Filled buttons are keys (`--shadow-key`, flat with
  `--shadow-key-pressed`); an outline button is a tonal key; fields are wells (`--well`,
  `--shadow-well`); panels float (`--shadow-float`, `--shadow-float-dark` on dark fields).
  Tabs are keys, the open one filled with a 2px line inside its foot; a segmented control is a
  well with the chosen segment raised.
- **Drawn UI is Refined too.** An illustration of a menu, dialog, toast or window draws it the way
  the components would.
- **Forced colours:** an edge removed for a shadow comes back in the forced-colours block.

## Type

Font sizes use the shared ramp or a role-specific token. **Never write a px font
size in component CSS.** A size between two steps is a fraction of a step
(`calc(var(--t-display) * 0.82)`), never a new pixel value. `--t-display` uses fixed
breakpoints; check the longest word at the narrow edge of each.

| Token | Use |
|-------|-----|
| `--t-display` | A tool's name |
| `--t-opening` | A home page's opening sentence |
| `--t-sentence` | Section headings |
| `--t-statement` | A large number, as a fraction of the step |
| `--t-title` | Sub-headlines, step titles, a hero's "what it is" line |
| `--t-lead` | Opening paragraph of a section, `--weight-thin` |
| `--t-body` | Running text |
| `--t-small` | Notes, secondary UI |
| `--t-code` | Code, terminal output |
| `--t-label` | Mono labels, marks |

**Headings are plain sentences.** The thin clause is a *direct child* `<span>` of the
`h2`, which puts it on its own line (no `<br>`):

```html
<h2>When a call fails, <span>the error says how to fix it.</span></h2>
```

- It states a fact, or what the reader gets or can do, and makes sense with nothing else
  read. "Try it on this to-do list" and "Common questions" pass. "Call it. The tree
  answers." and "Don't take it on faith" are the kind the owner turned down.
- Nothing sits above it: no figure number, section index or kicker.
- One clause is fine when there is no second thing to say.
- Apostrophes in a heading are curly (’): at this size a straight one shows.
- The reader already knows that AI can use apps, by reading the screen and clicking, and has
  heard of MCP. Don't announce that agents can use yours. Say what the agent gets from an AFD
  command that a click or a bare tool call doesn't give it: what the command needs, how sure
  the result is and why, what else it could be, what to do next. The home page's hero,
  `#interface` and `#mcp` make that case; other pages and the README follow it.
- The home page tells it with one example, Dana's refund from `packages/examples/shop`:
  `#interface` (what the agent gets), `#mcp` (what a bare tool leaves out), `#log` (finding out
  later what went wrong). The design home shows the same refund as a screen, beside the words the
  agent reads. Keep to that example; a second one costs the reader a new setting.
- "Why not just add an MCP server or a CLI?" is the first thing a developer asks, so the hero links
  to `#mcp`, which answers it near the top. Be fair to MCP: AFD includes a server, a hand-written tool can say all the
  same things, and for a few simple actions it is enough.
- In dark fields the thin clause takes the field's accent (mint on deep green); in light
  fields a muted or accent-text colour.

The same goes for the text: no words that sell (powerful, seamless, effortless), no
"it's not X, it's Y", no claim without the run or the link behind it.

**Running text never ends on one word.** `p, li, dd, figcaption, blockquote` use
`text-wrap: pretty`, and `js/widows.js` ties the last two words together where a
browser lacks it. Display type (`.display`) is exempt. A hyphenated
name in running text (FAST-AF) goes in `<span class="keep">` so it cannot break at
the hyphen.

**A comparison table holds only rows that differ.** A row with the same value in
every column reads as a mistake. If it is the control (what was held equal), say it
in one sentence under the table.

## Heroes

A **home page** opens on one sentence saying what you can build, then the name in bold
and what it is, the way in, and three facts. It keeps its crop marks and has no proof
figure.

A **tool's page** opens on a product hero: the name, one line naming what kind of
thing it is, 15 to 35 words of description, the way in, one small picture as proof,
and three facts. No crop marks. Neither hero uses the thin slash, which would run
through the facts. Markup and the rules for each part are in
[references/area-pages.md](references/area-pages.md).

Each home's sentence is two `.display-line`s from 621px up and wraps on a phone. If you
change `--t-opening` or the words, check that both lines fit at 621, 900 and 1440px.

## Space

- The dev home's sections use `padding-block: var(--section-pad)`; a `d-section` uses
  `--statement-pad`.
- Below every section headline: `var(--heading-gap)`.
- Inside components: the `--space-1`…`--space-9` scale.

## Section anatomy

A heading, a sentence or two of explanation, then the thing itself. Snippets for each
piece are in [references/patterns.md](references/patterns.md).

```html
<section class="d-section d-section--deep" id="packages">
	<div class="wrap">
		<div class="editorial-heading">
			<h2>Violet is five packages. <span>Install only the ones you need.</span></h2>
		</div>
		<p class="d-lead">…</p>
		…
	</div>
</section>
```

- The design home and every tool's page use `d-section` with one of `--rest`, `--ink`,
  `--deep` or `--agent`; the modifier sets the field and the thin clause's colour.
  `index.html` uses `plain` with `--ink`, `--rest` or `--agent`, or a class per section, with
  the heading and its lead in `.plain-head`.
- The dev home follows the order a developer asks in: what it is, what an agent gets from it
  (a recorded test), why an MCP server alone doesn't give that, how it compares with using the
  screen (a second test), what you write, a demo, how to add it to an
  app they have, how to start.
- The design home shows what a person and an agent each get from one answer, the moments that
  need a screen, the words an agent goes by, what each design tool did for that screen, then
  Alfred. How to install and call the tools is on their dev pages.
- Crop marks frame a home page's hero, the honesty check and live stages. Nothing else.
- Tried and removed: figure numbers and giant numerals, quote slabs, statements that light
  up or stamp as you scroll, a founder's note in every footer, drafting grids.

## Marks

A mark is a small mono label on a fact: a status, a result, where the fact came from.
Its weight says how much stands behind the word, the same way on every page. Use
`class="mark"` with `data-mark`:

| `data-mark` | Means | Looks |
|-------------|-------|-------|
| `solid` | Proven, or complete | Ink, filled |
| `outline` | Seen, or partly there | Ink, outlined |
| `dashed` | Stated but not run, or not available | A broken outline |
| `plain` | Someone's word | No box |
| `alert` | Needs a decision | The one red mark |

A mark is never mint, and red is only the alert. Map a tool's own words onto these
five in the page script (Specimen's `verified`, `observed`, `declared`, `authored`);
don't add a sixth look.

## Motion

- **Entrance**: the hero slash slides in once (`--motion-enter`, `--ease-out`).
- **Playback**: the home page's recorded test plays once when the reader reaches it, says
  how much faster than real it runs, and can be skipped or replayed.
- Every animation has a static state under `prefers-reduced-motion`. Animate only
  transform and opacity. Hide content with `hidden`/`inert`, never opacity alone.
- Contract panels show live metadata and outcome summaries first. Full JSON is
  available in native disclosures with bounded, scrollable code regions.
- Section jumps add history entries and focus the destination heading.

## The live runtime

- A home page's commands live in `site/js/runtime.js` (`todo-*`, `section-go`,
  `install-copy`, `view-set`, `get-started`). They run on real afd-core, return real
  `CommandResult`s, and enforce `expose` per surface. Call them with
  `call(name, input, { surface })`, where `surface` is `ui`, `cli`, `palette` or
  `agent`. Validation failures go through `invalid()` so they match afd-cli's output,
  and every error has a `suggestion`.
- A tool's page runs that tool. Find the part of the tool that can really run in a
  browser tab, bundle it into `site/js/vendor/`, and build the page's demo on it.
  Where a part cannot run in a tab, say which part and why, and let the command
  report it the way it reports any failure.
  [references/area-pages.md](references/area-pages.md) has both tools' approaches.

## Changing the design

1. Change a **token** when the change is systemic (a role, a size, a spacing step). Add
   a semantic token rather than reusing a primitive for a new role.
2. Change one section in the stylesheet that owns it. Tokens only; no hex values, no
   px font sizes.
3. A part a second tool's page needs moves to `area-kit.css`, with a neutral name.
   Compare full-page screenshots of the pages that used it, before and after.
4. New section? Write its heading and lead first, then pick its field from the placement
   rules. New page for a tool? Start from
   [references/area-pages.md](references/area-pages.md).
5. Verify with [references/checklist.md](references/checklist.md) before committing.
