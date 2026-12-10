---
"lushly-botcore": minor
---

### Changed

- **`code-reviewer` holds test requests to what a test is for** ([#4800](https://github.com/lushly-dev/afd/issues/4800)): the skill gains a "Tests worth asking for" paragraph. A reviewer asks for a missing test only when it would catch a real regression, follows the repository's own what-to-test policy where it has one, and reports a low-signal new test as an IMPROVEMENT that names its fix (fold, delete, keep one layer). The BLOCKER row's "untested new behaviour" now reads "new behaviour that can break left with no test that would catch the break". The rules for a deleted, skipped or loosened test are unchanged.
