# Mounted workspace writes and caller identity

[Issue #4863](https://github.com/lushly-dev/afd/issues/4863), 2026-12-14. The owner decided on 2026-12-12 that only a mounted app may declare `workspace-write`, only with an explicit folder grant from the deployer for that instance. The shell sets the caller kind to `person` or `agent`.

## Disposable cases first

- Load the same package twice. Only one instance has a folder. Refuse the other before forwarding a write, including through plain MCP. An ordinary read gets no folder.
- Keep `MANIFEST_EFFECT_REFUSED` for native and view commands. Older profiles keep their refusal. A mounted app declares effects on `mount.tools`, since its commands come from discovery.
- Give the fixture two sibling directories and an outside sentinel. Accept a file in the granted directory. Refuse absolute names, traversal, links and a caller's attempt to substitute the sibling. Check the sentinel after each refusal.
- Call through the person and agent interfaces, both first-class and through `afd-call`. Try forged metadata in arguments and in a mounted view request. Discovery carries neither grant nor caller kind. A confirmation preserves the original actor.

## Boundaries

Use the version 5 instance entry for the grant. Name a folder relative to the mounted server's workspace root so the projection needs no machine path. Never infer a grant from a working directory, a writable process, an app grant or another instance. Keep the existing mutation, exposure, scope and approval gates.

The kernel constructs command metadata separately from input. The hosted relay must rebuild the folder from its own instance and catalog. A session authenticates a person even when their copilot initiated a call. Preserve an agent restriction across that hop without accepting a request to elevate to person. Leave subscription framing, lifecycle and routing to [#5068](https://github.com/lushly-dev/afd/issues/5068).

Loam controls dispatch. The mounted server opens the file. A remote HTTP process has its own filesystem and a desktop stdio process already runs as trusted code (D56). A path string alone cannot confine either process. Enforce file access at the server with a directory capability, reject link traversal at open time and fail closed where confinement is unavailable. Exercise only disposable directories and in-process transports. No live deployment or grant is part of this work.

## Wire contract

In a version 5 deployment, `workspace_folder = "project/exports"` on an instance names an existing directory under the server's workspace root. It is visible in the projection. Use up to 255 ASCII characters, slash-separated components of letters, digits, underscores, hyphens and dots, with no leading dot. The server must authenticate the shell and bind the workspace root to that connection. Never accept grants on an unauthenticated endpoint.

The version 5 mounted package lists `effects = ["workspace-write"]` on the corresponding `[[mount.tools]]` entry. An instance command override can also declare this effect. Either declaration requires the grant. Without a valid grant discovery omits that tool with `MOUNT_WORKSPACE_REFUSED`. With a grant it remains a mutation requiring explicit exposure. No grant passes to another tool by default.

On inline calls and task starts, read `params._meta["dev.loam/callerKind"]` and, for a writer, `params._meta["dev.loam/workspaceFolder"]`. The [caller kind](spec.md#71-what-the-copilot-may-call) identifies session authority. An app acting without a gesture under its own calls grant can carry `person`. Never use this value as proof of consent. Ignore similarly named arguments. Treat a missing or unknown caller kind as unverified. On the hosted hop only, the sandboxed agent has no session access. Its kernel sends `dev.loam/agentRequest = true` to restrict the session call. The relay consumes this marker and reconstructs both fields. An approval handle binds both the caller kind and the folder. This relies on the same trusted page boundary as D54 and D105.

For a Linux Node mounted server, import `createWorkspaceFile` from `@lushly-dev/loam-deployment/mounted-workspace`. Pass the trusted root, authenticated metadata, a single file name and the bytes. It creates a new private file and refuses existing targets. It requires Linux procfs and refuses other platforms. Servers that implement their own writes must provide equivalent confinement. A grant does not restrict unrelated OS permissions of an already-running server.
