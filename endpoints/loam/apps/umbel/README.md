# Mount Umbel in Loam

One package can serve several Umbel workspaces. The Loam console discovers commands
from each running host and its enabled plugins. The app has no custom view.

From the repository root, with the Loam CLI built, run

```sh
node endpoints/loam/packages/cli/bin/loam.mjs app check endpoints/loam/apps/umbel
node endpoints/loam/packages/cli/bin/loam.mjs app pack endpoints/loam/apps/umbel --out ./packed/umbel
```

Save this as `loam.deployment.toml` beside the `packed` directory. For a local Umbel
HTTP server, substitute its listening URL and the path to its token file on the
Loam host. Keep both in the private deployment configuration.

```toml
deployment_version = 2

[apps.work]
app = "umbel"
package = "./packed/umbel"
prefix = "work"
audience = "person"
transport = "http"
url = "http://127.0.0.1:7410/mcp"
bearer_file = "/path/to/work/state/keys/http.token"
```

Validate the configuration from the same directory.

```sh
node endpoints/loam/packages/cli/bin/loam.mjs deployment check loam.deployment.toml
```

Loam discovers commands at mount time through the hosted relay or desktop host.
A static site alone has no relay. With the hello plugin enabled, look for `work-hello-greet` in the
console. Mutations stay hidden unless explicitly exposed in the instance entry.

To add another workspace, reuse the package with a distinct instance id and
prefix, its own URL and token file. See the [instance contract](../../docs/phases/1-app-contract/spec.md)
for exposure and scope rules.
