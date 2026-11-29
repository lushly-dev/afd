---
"afd-spec": patch
---

`spec/tasks.md`: a task's input is validated before the task is recorded, and an input the schema refuses is answered inline; the store sees the validated input and may refuse a call as a task with an error of its own, answered inline (#3011).
