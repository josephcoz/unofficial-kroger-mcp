#!/usr/bin/env node
// Bridges a stdio MCP client (Claude Desktop, Claude Code, Cursor, an agent framework…) to the hosted
// Unofficial Kroger MCP server over Streamable HTTP, using mcp-remote. The first run opens a browser so the
// user can approve the connection and sign in on their store's own Kroger sign-in page; mcp-remote keeps the
// resulting tokens in ~/.mcp-auth on this machine.

const DEFAULT_URL = 'https://grocery-mcp.josephcoz.com/mcp';
const args = process.argv.slice(2);

if (args.includes('--help') || args.includes('-h')) {
	process.stderr.write(`unofficial-kroger-mcp: stdio bridge to the hosted Unofficial Kroger MCP server

Usage (as an MCP server command):  npx -y unofficial-kroger-mcp [mcp-remote options]

Server: ${DEFAULT_URL}
Set UNOFFICIAL_KROGER_MCP_URL to use a self-hosted copy instead.
Other arguments are passed to mcp-remote (for example --debug).
Unofficial: not affiliated with, endorsed by or sponsored by The Kroger Co.
`);
	process.exit(0);
}

const url = process.env.UNOFFICIAL_KROGER_MCP_URL || DEFAULT_URL;
let parsed;
try {
	parsed = new URL(url);
} catch {
	process.stderr.write(`unofficial-kroger-mcp: not a valid URL: ${url}\n`);
	process.exit(1);
}
const local = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
if (parsed.protocol !== 'https:' && !(local && parsed.protocol === 'http:')) {
	process.stderr.write('unofficial-kroger-mcp: the server URL must use https (http is allowed only for localhost)\n');
	process.exit(1);
}

// mcp-remote reads its arguments from process.argv when its entry module loads.
process.argv = [process.argv[0], process.argv[1], url, ...(local ? ['--allow-http'] : []), ...args];
await import('mcp-remote/dist/proxy.js');
