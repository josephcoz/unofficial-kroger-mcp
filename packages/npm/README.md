# unofficial-kroger-mcp

A one-command way to connect any MCP client to the hosted **[Unofficial Kroger MCP](https://grocery-mcp.josephcoz.com)** server: search groceries and fill **your own** pickup cart at Kroger-family stores (Kroger, Smith's, King Soopers, Fred Meyer, Ralphs, QFC, Fry's, Harris Teeter and more). No Kroger API key, nothing else to install.

This package is a thin stdio bridge built on [mcp-remote](https://www.npmjs.com/package/mcp-remote). If your client can connect to remote MCP servers itself, you can skip it and use the URL directly: `https://grocery-mcp.josephcoz.com/mcp`.

> **Unofficial.** Not affiliated with, endorsed by or sponsored by The Kroger Co. It uses Kroger's public developer API and can never check out or pay; you do that on your store's site or app.

## Use it

Claude Code:

```bash
claude mcp add kroger -- npx -y unofficial-kroger-mcp
```

Claude Desktop, Cursor and other clients that take a JSON config:

```json
{
  "mcpServers": {
    "kroger": { "command": "npx", "args": ["-y", "unofficial-kroger-mcp"] }
  }
}
```

The first time it connects, a browser window opens: approve the connection, then sign in on your store's own Kroger sign-in page (the server never sees your password). Tokens are kept in `~/.mcp-auth` on your machine.

## Options

- `UNOFFICIAL_KROGER_MCP_URL`: use a self-hosted copy of the server instead of the hosted one.
- Any other arguments go to mcp-remote, for example `--debug`.

## Links

[Docs](https://grocery-mcp.josephcoz.com/docs) · [Privacy policy](https://grocery-mcp.josephcoz.com/privacy-policy) · [Source](https://github.com/josephcoz/unofficial-kroger-mcp) · [Issues](https://github.com/josephcoz/unofficial-kroger-mcp/issues) · MIT license
