---
"lushly-botcore": minor
---

### Added

- **`evidence-publish` can check whether the factory's App could publish a pull request's video walkthrough** ([#5456](https://github.com/lushly-dev/afd/issues/5456)). With `check_walkthrough {pr, pilot?}` and no `bundle` it writes nothing. It reports the artifact read, the document publication and the native video attachment apart, for the holder's open pull request at the tested head. An attachment needs the receipt of an authorized pilot and is then only `reported`, since the receipt is the caller's word. Saved Markdown whose clip failed is refused `WALKTHROUGH_PARTIAL`. A maintenance hold does not refuse a check, and `gateway-audit` does not list it as a write. No outcome turns uploads on, and publishing images is unchanged.
