---
"lushly-botcore": patch
---

### Fixed

- **Connectors no longer send a create twice** (lushly-dev/afd#5747). When a `POST` or `PATCH` times out, loses its connection or gets a 5xx answer, the connector returns `OUTCOME_UNKNOWN` and suggests checking whether the item exists, instead of sending the request again. It still retries a refused connection or a 429. A connection the server closes without answering is now a `CommandResult` too, not an exception, and `GET`, `PUT` and `DELETE` retry it like any other network error.
