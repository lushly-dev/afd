---
'@lushly-dev/violet-core': minor
'@lushly-dev/violet-afd': patch
---

The token matrix moves from violet-afd into `@lushly-dev/violet-core/analysis` ([#1781](https://github.com/lushly-dev/afd/issues/1781)):

- **`analyzeTokenMatrix(scope, input)`** returns what `violet-token-matrix` answers with: every token across a subtree or explicit columns, each cell's value and how it arrived, paged and grouped. It throws `NodeNotFoundError` or `TokenDomainError` where the command fails.
- **`countTokenMatrix` and `computeTokenMatrix`**, which other analysis builds on, with the matrix schemas and limits (`MAX_MATRIX_NODES`, `MAX_MATRIX_PAGE_SIZE`).

As in the other analysis functions, a bound caller sees only its branch: a root or column outside it is refused, by `countTokenMatrix` and `computeTokenMatrix` too, and copy or include sources in other branches are not named. violet-afd's command and exports answer as before.
