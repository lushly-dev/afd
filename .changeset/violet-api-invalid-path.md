---
'@lushly-dev/violet-server': patch
---

The REST API answers 400 `INVALID_PATH` to a request whose path is not a valid URL. An unexpected error in its own request handling is answered with a 500 whose message is `Internal server error`, and the details go to the server's log instead of the reply. A command's own failure is still returned as its result.
