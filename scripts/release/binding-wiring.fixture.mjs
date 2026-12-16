/**
 * Test fixtures for scripts/release/binding-wiring.mjs: the two required workflows with the
 * binding wired as the rule asks, which a test then breaks one way at a time.
 */
import { BASE_REF, BINDING_FILES, BINDING_STEP, BINDING_WORKFLOWS } from './binding-wiring.mjs';

/** The checkout every workflow here pins, written out so a test does not take it from the rule. */
export const CHECKOUT = 'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1';

/** `file`'s workflow with the binding wired; `extra` adds base checkout lines. */
export function wiredWorkflow(file, { sparse = BINDING_FILES } = {}) {
	const job = BINDING_WORKFLOWS[file];
	const env = Object.entries(BINDING_STEP.env)
		.map(([key, value]) => `          ${key}: ${value === '' ? "''" : value}`)
		.join('\n');
	return `name: fixture
on:
  pull_request:
    branches: [main]
    types: [opened, synchronize, reopened, edited]
  merge_group:

jobs:
  ${job}:
    name: ${job}
    runs-on: ubuntu-latest
    steps:
      - uses: ${CHECKOUT} # v7.0.1
        with:
          ref: ${BASE_REF}
          path: .verdict
          persist-credentials: false
          sparse-checkout: |
${sparse.map((path) => `            ${path}`).join('\n')}
          sparse-checkout-cone-mode: false

      - name: ${BINDING_STEP.name}
        env:
${env}
        run: ${BINDING_STEP.run}
`;
}
