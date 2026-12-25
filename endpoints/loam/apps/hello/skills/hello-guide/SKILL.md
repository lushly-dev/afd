---
name: hello-guide
description: How to greet someone with Loam's reference app, and how to read back who was greeted.
---

# Hello guide

Call `hello-greet` with a `name`, or with none to use the deployment's default. `hello-list` lists the
names greeted so far, and `hello-forget` removes one, which is also how a first greeting is undone.
Undoing a repeat greeting keeps the name: it calls `hello-greet` again with the earlier greeting's `at`.
