---
"lushly-botcore": patch
---

### Fixed

- **`llm_chat` and `llm_chat_stream` stop the turn when it reaches its timeout** (lushly-dev/afd#5738). The model used to keep working in the session, and could still call tools, after the caller was told that the chat failed. The turn is now aborted before the `CHAT_ERROR` is sent, and its suggestion says that the turn was told to stop and can be retried with a longer `timeout`. If the runtime does not answer the abort within 5 seconds, the suggestion says that the turn may still be running and names `llm_session_create` to retry in a new session. That limit also applies to the abort after a cancelled chat.
