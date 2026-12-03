---
"lushly-botcore": patch
---

### Fixed

- **`gate-outcome-collect` keeps going when GitHub drops a request** (#3948). A request that gets no answer (a timeout or a dropped connection) is asked once more before the source stops. The run list is now split until one page holds each part, so a page that fails loses only its own part: the parts already listed are kept, and a collection within the hour does not list them again. Splitting reads each splitting page only for its count, so a busy day takes about two and a half times the list requests it did. Before this, one slow page of a busy day's runs threw away that day's earlier pages, and collections of `lushly-dev/afd` never finished listing. Listed spans that later, overlapping spans cover whole, and that are not settled, are dropped from the state, so hourly collections that split a busy day at different moments do not leave them behind.
