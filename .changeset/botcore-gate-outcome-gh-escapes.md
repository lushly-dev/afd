---
"lushly-botcore": patch
---

### Fixed

- **`gate-outcome-collect` reads job logs again with gh 2.104 and later.** Those versions refuse to print a response that holds terminal escape sequences unless `--allow-escape-sequences` is passed, and a job's log has its colours in them, so the `ci` source stopped at the first failed group step's log as `partly` (`github: GitHub stopped answering as expected`). A request `gh` refuses that way is now asked once more with the flag, and later requests in the same process pass it from the start. Earlier `gh` versions, which do not know the flag, are never given it.
