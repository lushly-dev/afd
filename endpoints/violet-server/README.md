# @lushly-dev/violet-server

MCP server and local REST API for Violet Design, a hierarchical design token platform. Every Violet command whose `expose.mcp` offers it is exposed as an MCP tool and over HTTP; `violet-system-validate` and `violet-system-doctor`, which run on or inspect the server host, set it false and stay in the CLI. Each tool has the same input schema and result as the CLI.

```bash
npm install @lushly-dev/violet-server@preview
npx violet-mcp            # MCP over stdio
```

```ts
import { createApiServer, createMcpServer, generateTools, startStdioServer } from '@lushly-dev/violet-server';
```

## License

MIT
