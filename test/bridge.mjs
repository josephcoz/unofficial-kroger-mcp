// Tests the stdio bridges in packages/ against the Worker under `wrangler dev` and the mock Kroger API.
// Python bridge: full sign-in through its local callback, tools over stdio, then a second run that reuses
// the saved tokens. npm bridge: argument handling (its OAuth flow is mcp-remote's, which opens a browser).
//
//   node test/bridge.mjs [path to the unofficial-kroger-mcp Python command]
import { spawn, spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { startMockKroger } from './mock-kroger.mjs';

const PORT = 8789;
const ORIGIN = `http://localhost:${PORT}`;
const MOCK = 9912;
const CALLBACK_PORT = 33499;
const PY = process.argv[2] || 'unofficial-kroger-mcp';

let passed = 0;
const trace = (...a) => process.env.TRACE && console.error('[trace]', ...a);
const step = async (name, fn) => {
	await fn();
	passed++;
	console.log(`ok - ${name}`);
};

function startWorker() {
	const vars = {
		PUBLIC_ORIGIN: ORIGIN,
		KROGER_API_BASE: `http://localhost:${MOCK}/v1`,
		KROGER_CLIENT_ID: 'test-client',
		KROGER_CLIENT_SECRET: 'test-secret',
	};
	const args = ['wrangler', 'dev', '--port', String(PORT), '--persist-to', '.wrangler/bridge-state', '--show-interactive-dev-session=false', '--infer-origin-from-routes=false'];
	for (const [k, v] of Object.entries(vars)) args.push('--var', `${k}:${v}`);
	const child = spawn('npx', args, { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, NO_COLOR: '1' } });
	let out = '';
	child.stdout.on('data', (d) => (out += d));
	child.stderr.on('data', (d) => (out += d));
	const ready = (async () => {
		for (let i = 0; i < 120; i++) {
			try {
				if ((await fetch(`${ORIGIN}/`)).ok) return;
			} catch {}
			await new Promise((r) => setTimeout(r, 500));
		}
		throw new Error(`wrangler dev did not start:\n${out}`);
	})();
	return { child, ready };
}

const children = [];

// Runs the Python bridge as an MCP client would: JSON-RPC lines on stdin/stdout.
function startBridge(configHome) {
	const child = spawn(PY, ['--port', String(CALLBACK_PORT), '--debug'], {
		stdio: ['pipe', 'pipe', 'pipe'],
		env: { ...process.env, UNOFFICIAL_KROGER_MCP_URL: `${ORIGIN}/mcp`, UNOFFICIAL_KROGER_MCP_NO_BROWSER: '1', XDG_CONFIG_HOME: configHome },
	});
	children.push(child);
	let stderr = '';
	const signInUrl = new Promise((resolve, reject) => {
		setTimeout(() => reject(new Error(`no sign-in link from the bridge\n${stderr}`)), 30000).unref();
		child.stderr.on('data', (d) => {
			stderr += d;
			const m = /sign in to connect: (\S+)/.exec(stderr);
			if (m) resolve(m[1]);
		});
	});
	const waiting = new Map();
	createInterface({ input: child.stdout }).on('line', (line) => {
		const msg = JSON.parse(line);
		if (msg.id !== undefined && waiting.has(msg.id)) {
			waiting.get(msg.id)(msg);
			waiting.delete(msg.id);
		}
	});
	let id = 0;
	const request = (method, params = {}) =>
		new Promise((resolve, reject) => {
			const n = ++id;
			const timer = setTimeout(() => reject(new Error(`no reply to ${method}\n${stderr}`)), 30000);
			waiting.set(n, (m) => {
				clearTimeout(timer);
				resolve(m);
			});
			child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n');
		});
	const notify = (method, params = {}) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
	const exited = new Promise((resolve, reject) => {
		child.on('exit', (code) => resolve(code));
		setTimeout(() => reject(new Error(`bridge did not exit\n${stderr}`)), 60000).unref();
	});
	exited.catch(() => {});
	return { child, request, notify, signInUrl, exited, stderr: () => stderr };
}

const initialize = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'bridge-test', version: '0' } };

// What the user does in the browser: approve on the consent page, sign in at (mock) Kroger, land on the
// bridge's local callback.
async function approveInBrowser(url) {
	const cookies = new Map();
	const keep = (res) => {
		for (const c of res.headers.getSetCookie()) {
			const [pair] = c.split(';');
			const i = pair.indexOf('=');
			cookies.set(pair.slice(0, i), pair.slice(i + 1));
		}
	};
	const cookie = () => [...cookies].map(([k, v]) => `${k}=${v}`).join('; ');
	trace('consent', url);
	const consent = await fetch(url, { redirect: 'manual' });
	assert.equal(consent.status, 200);
	keep(consent);
	const html = await consent.text();
	assert.match(html, /Python bridge/);
	const handle = /name="handle" value="([^"]+)"/.exec(html)[1];
	const approve = await fetch(`${ORIGIN}/authorize`, {
		method: 'POST',
		redirect: 'manual',
		headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: cookie() },
		body: new URLSearchParams({ handle, decision: 'approve' }),
	});
	assert.equal(approve.status, 302);
	keep(approve);
	trace('to kroger', approve.headers.get('location'));
	const kroger = await fetch(approve.headers.get('location'), { redirect: 'manual' });
	trace('back', kroger.status, kroger.headers.get('location'));
	const back = await fetch(kroger.headers.get('location'), { redirect: 'manual', headers: { cookie: cookie() } });
	assert.equal(back.status, 302);
	const local = new URL(back.headers.get('location'));
	assert.equal(local.origin, `http://127.0.0.1:${CALLBACK_PORT}`);
	trace('local callback', local.href);
	const done = await fetch(local);
	trace('callback answered', done.status);
	assert.equal(done.status, 200);
	assert.match(await done.text(), /Signed in/);
}

rmSync('.wrangler/bridge-state', { recursive: true, force: true });
const configHome = mkdtempSync(join(tmpdir(), 'ukm-bridge-'));
const mock = await startMockKroger({ port: MOCK });
const worker = startWorker();
try {
	await worker.ready;

	await step('python bridge: first run signs in through the local callback, then serves tools over stdio', async () => {
		const b = startBridge(configHome);
		const init = b.request('initialize', initialize);
		init.catch(() => {});
		await approveInBrowser(await b.signInUrl);
		const r = await init;
		assert.ok(r.result?.serverInfo, JSON.stringify(r));
		b.notify('notifications/initialized');
		const list = await b.request('tools/list');
		const names = list.result.tools.map((t) => t.name);
		for (const n of ['find_stores', 'search_products', 'add_to_cart', 'show_products', 'disconnect']) assert.ok(names.includes(n), n);
		const call = await b.request('tools/call', { name: 'get_preferred_store', arguments: {} });
		assert.ok(!call.result.isError, JSON.stringify(call));
		b.child.stdin.end();
		assert.equal(await b.exited, 0, b.stderr());
	});

	await step('python bridge: tokens are saved owner-only and reused without signing in again', async () => {
		const dir = join(configHome, 'unofficial-kroger-mcp');
		const [file] = readdirSync(dir).filter((f) => f.endsWith('.json'));
		assert.equal(statSync(join(dir, file)).mode & 0o777, 0o600);
		assert.equal(statSync(dir).mode & 0o777, 0o700);
		const b = startBridge(configHome);
		const r = await b.request('initialize', initialize);
		assert.ok(r.result?.serverInfo);
		b.notify('notifications/initialized');
		assert.ok((await b.request('tools/list')).result.tools.length >= 9);
		assert.doesNotMatch(b.stderr(), /sign in to connect/);
		b.child.stdin.end();
		assert.equal(await b.exited, 0, b.stderr());
	});

	await step('npm bridge: --help, and refuses a non-https URL', async () => {
		const bin = 'packages/npm/bin/unofficial-kroger-mcp.js';
		const help = spawnSync('node', [bin, '--help'], { encoding: 'utf8' });
		assert.equal(help.status, 0);
		assert.match(help.stderr, /grocery-mcp\.josephcoz\.com\/mcp/);
		const bad = spawnSync('node', [bin], { encoding: 'utf8', env: { ...process.env, UNOFFICIAL_KROGER_MCP_URL: 'http://example.com/mcp' } });
		assert.equal(bad.status, 1);
		assert.match(bad.stderr, /must use https/);
	});

	console.log(`\n${passed} passed`);
} catch (e) {
	console.error(e);
	process.exitCode = 1;
} finally {
	for (const c of children) c.kill();
	worker.child.kill();
	await mock.close?.();
	rmSync(configHome, { recursive: true, force: true });
}
process.exit(process.exitCode ?? 0);
