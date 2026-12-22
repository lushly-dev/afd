# Patterns

Markup for the recurring pieces of the AFD sites, shown on `site/styleguide.html`.
The product hero, the plain `d-section` and the parts a tool's page shares are in
[area-pages.md](area-pages.md).

## Section heading

```html
<div class="editorial-heading">
	<h2>When a call fails, <span>the error says how to fix it.</span></h2>
</div>
```

- One sentence. The first clause is heavy (Archivo Black); the direct child `<span>` is thin
  (Space Grotesk 300), the same size, on its own line. No `<br>`, and nothing above it.
- On the dev home the wrapper is `<header class="plain-head">`, with the lead in it as a `<p>`.
- The rules for the words are under Type in `SKILL.md`.

## The honesty check

The rule AFD is built on, once, on the dev home, in the salmon field.

```html
<section class="slab" id="honesty">
	<span class="crop crop--tl" aria-hidden="true"></span> … (tr, bl, br)
	<div class="wrap slab__inner rule">
		<h2>Every feature has to work from the command line.</h2>
		<p>Why, in two or three sentences.</p>
	</div>
</section>
```

## A measured number

A number or a quotation from a recorded agent test names its place in `site/data/agent-test.json`.
`scripts/build-site-agent-test.mjs` writes the text and the results table, and `check-site`
refuses a page that differs. Edit the words around a number, never the number.

```html
<span data-measured="settings.commands.seconds">11 seconds</span>
<i data-share="refund.result.confidence" style="--share: 0.60" aria-hidden="true"></i>
```

`data-share` sets a bar's length from a value between 0 and 1. The number beside it stays in
the text.

| Test | Runner | Method |
|------|--------|--------|
| `settings`, `move`: a screen or commands | `packages/examples/todo/frontends/shared/benchmark/run-measure.mjs` | `docs/features/active/controls/measure.md` |
| `refund`: only the answer, or the whole result | `packages/examples/shop/measure/run-measure.mjs` | the `README.md` beside it |
| `trace`: a request log, or the command journal | the same | the same |

`refunds` holds three real replies from the example shop, not a test. The shop's
`src/replies.test.ts` records them, and the two logs. The design home takes numbers and words from
the same file, and from what the design tools wrote in `site/design/refund/`.

Say on the page what the test does not show.

## Crop marks

Only on a home page's hero, the honesty check and live stages.

```html
<span class="crop crop--tl" aria-hidden="true"></span>
<span class="crop crop--tr" aria-hidden="true"></span>
<span class="crop crop--bl" aria-hidden="true"></span>
<span class="crop crop--br" aria-hidden="true"></span>
```

## Hero slash

The AFD slash as a tone-on-tone poster shape, at the wordmark's lean (`skewX(-20deg)`).

```html
<div class="opening-art" aria-hidden="true">
	<span class="slash"></span>
</div>
```

The slash was chosen over diagonal stripes and a warm gradient. Keep the hero to this one shape.

Use the wide slash alone: `slash--thin` runs through the facts.

## Mark

A small label on a fact. Its weight says how much stands behind the word.

```html
<span class="mark" data-mark="solid">Verified</span>   <!-- proven, complete -->
<span class="mark" data-mark="outline">Observed</span> <!-- seen, partly there -->
<span class="mark" data-mark="dashed">Declared</span>  <!-- stated, not run -->
<span class="mark" data-mark="plain">Authored</span>   <!-- someone's word -->
<span class="mark" data-mark="alert">Undeclared</span> <!-- needs a decision -->
```

A page script maps a tool's own words onto these five. Never mint, and red only for
the alert.

## Facts strip

Three facts under a rule, at the foot of a hero.

```html
<dl class="hero-facts">
	<div>
		<dt>34 commands</dt>
		<dd>Checked input goes in, a structured result comes out.</dd>
	</div>
	… two more …
</dl>
```

A count a reader can check, a way in, and the one difference. Read a count from the
tool (`data-command-count`), not from memory.

## "People get / agents get"

Pairs a drawn human UI pattern with its agent equivalent, inside the agent-UX tabs.

```html
<div class="translate" aria-hidden="true">
	<div class="ux-art"><div class="ua-dialog">…</div></div>
	<span class="translate__arrow">→</span>
	<span class="translate__agent">A person gets a confirmation dialog. An agent’s caller gets the same pause.</span>
</div>
```

Available drawings: `ua-menu` (discovery), `ua-toast` (feedback), `ua-dialog`
(confirmation).

## The family list

The last section of each home page: everything else in the repository, grouped, with its
status. The list is generated between `generated:maturity:map` markers, so edit
`scripts/release/inventory.json` and run `pnpm maturity:sync`.

- `family-status--out` (paper) marks a project people can install; without it the status
  is muted. Mint and red keep their meanings, so neither is used for status.
- A status opens with its word from the one ladder (Stable, Beta, Preview, In development,
  Internal), then where it is: "Preview, on npm", "Beta, on PyPI", "In development, not
  released". The words and their meanings are in the README's "What each status means".
- Every status label (`.family-status`, `.edition`, the `.area-status` lead) carries
  `data-maturity="<part>"`. `pnpm check:maturity` checks its word against
  `scripts/release/inventory.json` and refuses a `.family-status` or `.edition` without
  one; `data-maturity="none"` marks an `.edition` that is not a status ("Open source,
  MIT"). To change a status, change the unit's `maturity` there, run
  `pnpm maturity:sync`, and fix what the check then names.
- A tool with a page links to it on that side, with a link
  that says what you will do there; the rest link out to the repository.

## Buttons

```html
<a class="button button--ink" href="#inversion">See it in action <i class="icon icon--down" aria-hidden="true"></i></a>
<a class="button button--red" href="…">Open the quickstart <i class="icon icon--out" aria-hidden="true"></i></a>
<button class="button button--mint" type="button">Request deletion <i class="icon icon--right" aria-hidden="true"></i></button>
<a class="text-link" href="…">Read the thinking <i class="icon icon--out" aria-hidden="true"></i></a>
```

Buttons are keys: rounded and one step up, flat when pressed (`refined.css`). Use `--red` for
the primary CTA, `--ink` on light fields, `--mint` for agent actions.
