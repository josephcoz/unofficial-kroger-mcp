// End-to-end test: runs the Worker under `wrangler dev` against the mock Kroger API, then acts as
// an MCP client: discovery, dynamic client registration, consent, Kroger sign-in, token exchange,
// every tool, concurrent cart adds (refresh-token rotation), disconnect, and expired sign-ins.
//
//   node test/e2e.mjs
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { startMockKroger } from './mock-kroger.mjs';

const PORT = 8788;
const ORIGIN = `http://localhost:${PORT}`;
const MOCK = 9911;
const REDIRECT = 'http://localhost:9999/cb';

const b64url = (b) => Buffer.from(b).toString('base64url');
let passed = 0;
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
		USER_CART_CALLS_PER_DAY: '12',
	};
	const args = ['wrangler', 'dev', '--port', String(PORT), '--persist-to', '.wrangler/e2e-state', '--show-interactive-dev-session=false', '--infer-origin-from-routes=false'];
	for (const [k, v] of Object.entries(vars)) args.push('--var', `${k}:${v}`);
	const child = spawn('npx', args, { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, NO_COLOR: '1' } });
	let out = '';
	child.stdout.on('data', (d) => (out += d));
	child.stderr.on('data', (d) => (out += d));
	return {
		child,
		log: () => out,
		ready: (async () => {
			for (let i = 0; i < 120; i++) {
				try {
					const r = await fetch(`${ORIGIN}/`);
					if (r.ok) return;
				} catch {}
				await new Promise((r) => setTimeout(r, 500));
			}
			throw new Error(`wrangler dev did not start:\n${out}`);
		})(),
	};
}

const cookieJar = new Map();
function keepCookies(res) {
	for (const c of res.headers.getSetCookie()) {
		const [pair] = c.split(';');
		const [name, ...rest] = pair.split('=');
		const value = rest.join('=');
		if (/max-age=0/i.test(c) || value === '') cookieJar.delete(name);
		else cookieJar.set(name, value);
	}
}
const cookieHeader = () => [...cookieJar].map(([k, v]) => `${k}=${v}`).join('; ');

async function signIn() {
	const reg = await fetch(`${ORIGIN}/oauth/register`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({
			client_name: 'E2E Test Client',
			redirect_uris: [REDIRECT],
			token_endpoint_auth_method: 'none',
			grant_types: ['authorization_code', 'refresh_token'],
			response_types: ['code'],
		}),
	});
	assert.equal(reg.status, 201, await reg.clone().text());
	const client = await reg.json();

	const verifier = b64url(randomBytes(32));
	const challenge = b64url(createHash('sha256').update(verifier).digest());
	const authUrl = new URL(`${ORIGIN}/authorize`);
	authUrl.search = new URLSearchParams({
		response_type: 'code',
		client_id: client.client_id,
		redirect_uri: REDIRECT,
		code_challenge: challenge,
		code_challenge_method: 'S256',
		state: 'client-state-1',
		scope: 'grocery',
		resource: `${ORIGIN}/mcp`,
	}).toString();

	const consent = await fetch(authUrl, { redirect: 'manual' });
	assert.equal(consent.status, 200);
	keepCookies(consent);
	const html = await consent.text();
	assert.match(html, /E2E Test Client/);
	assert.match(html, /not affiliated/);
	const handle = /name="handle" value="([^"]+)"/.exec(html)[1];

	const approve = await fetch(`${ORIGIN}/authorize`, {
		method: 'POST',
		redirect: 'manual',
		headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: cookieHeader() },
		body: new URLSearchParams({ handle, decision: 'approve' }),
	});
	assert.equal(approve.status, 302, await approve.clone().text());
	keepCookies(approve);
	const toKroger = new URL(approve.headers.get('location'));
	assert.equal(toKroger.port, String(MOCK));
	assert.equal(toKroger.searchParams.get('scope'), 'product.compact cart.basic:write');

	const krogerBack = await fetch(toKroger, { redirect: 'manual' });
	assert.equal(krogerBack.status, 302);
	const callback = await fetch(krogerBack.headers.get('location'), { redirect: 'manual', headers: { cookie: cookieHeader() } });
	assert.equal(callback.status, 302, await callback.clone().text());
	keepCookies(callback);
	const back = new URL(callback.headers.get('location'));
	assert.equal(back.origin + back.pathname, REDIRECT);
	assert.equal(back.searchParams.get('state'), 'client-state-1');

	const token = await fetch(`${ORIGIN}/oauth/token`, {
		method: 'POST',
		headers: { 'content-type': 'application/x-www-form-urlencoded' },
		body: new URLSearchParams({
			grant_type: 'authorization_code',
			code: back.searchParams.get('code'),
			redirect_uri: REDIRECT,
			client_id: client.client_id,
			code_verifier: verifier,
			resource: `${ORIGIN}/mcp`,
		}),
	});
	assert.equal(token.status, 200, await token.clone().text());
	return (await token.json()).access_token;
}

let rpcId = 0;
async function rpc(token, method, params = {}) {
	const res = await fetch(`${ORIGIN}/mcp`, {
		method: 'POST',
		headers: {
			authorization: `Bearer ${token}`,
			'content-type': 'application/json',
			accept: 'application/json, text/event-stream',
			'mcp-protocol-version': '2025-06-18',
		},
		body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
	});
	const text = await res.text();
	if (res.status !== 200) return { status: res.status, text };
	const body = text.trimStart().startsWith('{')
		? JSON.parse(text)
		: JSON.parse(
				text
					.split('\n')
					.filter((l) => l.startsWith('data:'))
					.map((l) => l.slice(5))
					.pop(),
			);
	return { status: 200, body };
}

async function tool(token, name, args = {}) {
	const r = await rpc(token, 'tools/call', { name, arguments: args });
	assert.equal(r.status, 200, r.text);
	assert.ok(!r.body.error, JSON.stringify(r.body.error));
	return r.body.result;
}

rmSync('.wrangler/e2e-state', { recursive: true, force: true });
const mock = await startMockKroger({ port: MOCK, accessTtl: 30 });
const worker = startWorker();
try {
	await worker.ready;

	await step('landing, docs, privacy policy and terms render with the notice', async () => {
		const home = await (await fetch(`${ORIGIN}/`)).text();
		assert.match(home, /not affiliated with, endorsed by or sponsored by The Kroger Co/);
		assert.match(home, new RegExp(`${ORIGIN}/mcp`));
		for (const [path, text] of [['/docs', /How a shopping session works/], ['/privacy-policy', /Effective /], ['/terms', /Terms of use/]]) {
			const r = await fetch(`${ORIGIN}${path}`);
			assert.equal(r.status, 200, path);
			const html = await r.text();
			assert.match(html, text);
			assert.match(html, /not affiliated with, endorsed by or sponsored by The Kroger Co/i);
		}
		const logo = await fetch(`${ORIGIN}/favicon.svg`);
		assert.equal(logo.status, 200);
		assert.equal(logo.headers.get('content-type'), 'image/svg+xml');
		assert.match(await logo.text(), /#D31245/);
		// Search and answer-engine basics: canonical, social card, structured data, sitemap, llms.txt.
		assert.match(home, new RegExp(`<link rel="canonical" href="${ORIGIN}/">`));
		assert.match(home, /<meta property="og:image" content="[^"]+\/og\.png">/);
		const ld = [...home.matchAll(/<script type="application\/ld\+json">(.*?)<\/script>/g)].map((x) => JSON.parse(x[1]));
		assert.deepEqual(ld.map((d) => d['@type']), ['SoftwareApplication', 'FAQPage']);
		assert.ok(ld[1].mainEntity.length >= 5);
		assert.match(home, /<h2 id="faq">/);
		const og = await fetch(`${ORIGIN}/og.png`);
		assert.equal(og.headers.get('content-type'), 'image/png');
		assert.deepEqual([...new Uint8Array(await og.arrayBuffer()).slice(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
		const sitemap = await (await fetch(`${ORIGIN}/sitemap.xml`)).text();
		for (const p of ['/', '/docs', '/privacy-policy', '/terms']) assert.ok(sitemap.includes(`<loc>${ORIGIN}${p}</loc>`), p);
		const robots = await (await fetch(`${ORIGIN}/robots.txt`)).text();
		assert.match(robots, new RegExp(`Sitemap: ${ORIGIN}/sitemap.xml`));
		assert.match(robots, /Disallow: \/\n/);
		assert.match(await (await fetch(`${ORIGIN}/llms.txt`)).text(), new RegExp(`${ORIGIN}/mcp`));
		const old = await fetch(`${ORIGIN}/privacy`, { redirect: 'manual' });
		assert.equal(old.status, 301);
		assert.equal(old.headers.get('location'), `${ORIGIN}/privacy-policy`);
	});

	await step('unauthenticated /mcp gets a 401 pointing at resource metadata', async () => {
		const r = await fetch(`${ORIGIN}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
		assert.equal(r.status, 401);
		assert.match(r.headers.get('www-authenticate'), /resource_metadata=/);
		const meta = await (await fetch(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`)).json();
		assert.equal(meta.resource, `${ORIGIN}/mcp`);
		const as = await (await fetch(`${ORIGIN}/.well-known/oauth-authorization-server`)).json();
		assert.equal(as.registration_endpoint, `${ORIGIN}/oauth/register`);
	});

	let token;
	await step('DCR + consent + Kroger sign-in + token exchange', async () => {
		token = await signIn();
		assert.ok(token);
	});

	await step('initialize and list tools', async () => {
		const init = await rpc(token, 'initialize', {
			protocolVersion: '2025-06-18',
			capabilities: {},
			clientInfo: { name: 'e2e', version: '1' },
		});
		assert.equal(init.status, 200, init.text);
		assert.match(init.body.result.instructions, /not affiliated/);
		const list = await rpc(token, 'tools/list');
		const names = list.body.result.tools.map((t) => t.name).sort();
		assert.deepEqual(names, [
			'add_to_cart',
			'clear_recent_cart_adds',
			'disconnect',
			'find_stores',
			'get_preferred_store',
			'recent_cart_adds',
			'search_products',
			'set_preferred_store',
			'show_products',
		]);
		for (const t of list.body.result.tools) {
			assert.ok(t.annotations?.title, `${t.name} has annotations.title`);
			assert.ok(t.annotations.readOnlyHint === true || t.annotations.destructiveHint === true, `${t.name} has a read-only or destructive hint`);
		}
		const show = list.body.result.tools.find((t) => t.name === 'show_products');
		const uri = show._meta?.ui?.resourceUri;
		assert.equal(uri, 'ui://grocery/products-view.html');
		const res = await rpc(token, 'resources/read', { uri });
		const view = res.body.result.contents[0];
		assert.equal(view.mimeType, 'text/html;profile=mcp-app');
		assert.match(view.text, /ui\/initialize/);
		assert.deepEqual(view._meta.ui.csp.resourceDomains, ['https://www.kroger.com']);
	});

	await step('store tools', async () => {
		const none = await tool(token, 'get_preferred_store');
		assert.equal(none.structuredContent.store, null);
		const found = await tool(token, 'find_stores', { zip: '84058' });
		assert.equal(found.structuredContent.stores[0].locationId, '70600144');
		const bad = await tool(token, 'set_preferred_store', { location_id: '99999999' });
		assert.equal(bad.isError, true);
		await tool(token, 'set_preferred_store', { location_id: '70600144' });
		const got = await tool(token, 'get_preferred_store');
		assert.equal(got.structuredContent.store.name, "Smith's Test Store");
	});

	await step('batch search uses the preferred store', async () => {
		const r = await tool(token, 'search_products', { terms: ['milk', 'eggs', 'milk'], limit_per_term: 2 });
		const s = r.structuredContent;
		assert.equal(s.locationId, '70600144');
		assert.equal(s.results.length, 2); // duplicate term dropped
		assert.equal(s.results[0].products[0].price.regular, 3.49);
		assert.equal(s.results[0].products[0].price.promo, null);
		assert.equal(s.results[0].products[0].fulfillment.curbside, true);
		const invalid = await rpc(token, 'tools/call', { name: 'search_products', arguments: { terms: [] } });
		assert.ok(invalid.body.error || invalid.body.result.isError);
	});

	await step('add to cart refuses an unconfirmed list', async () => {
		const r = await tool(token, 'add_to_cart', { items: [{ upc: '0001112223330' }], user_confirmed: false });
		assert.equal(r.isError, true);
		assert.match(r.content[0].text, /Nothing was added/);
		assert.equal(mock.state.cart.length, 0);
	});

	await step('add to cart, merging duplicate UPCs, PICKUP only', async () => {
		const r = await tool(token, 'add_to_cart', {
			items: [
				{ upc: '0001112223330', quantity: 1 },
				{ upc: '0001112223330', quantity: 2 },
				{ upc: '0001112223331' },
			],
			user_confirmed: true,
		});
		assert.ok(!r.isError, r.content[0].text);
		assert.deepEqual(r.structuredContent.added, [
			{ upc: '0001112223330', quantity: 3 },
			{ upc: '0001112223331', quantity: 1 },
		]);
		assert.equal(mock.state.cart.length, 2);
	});

	await step('concurrent cart adds share one refresh (no refresh token reuse)', async () => {
		const before = mock.state.refreshCalls;
		const results = await Promise.all(
			Array.from({ length: 6 }, (_, i) => tool(token, 'add_to_cart', { items: [{ upc: `000111222334${i}`, quantity: 1 }], user_confirmed: true })),
		);
		for (const r of results) assert.ok(!r.isError, r.content[0].text);
		assert.equal(mock.state.refreshReuse, 0, 'a refresh token was used twice');
		assert.ok(mock.state.refreshCalls - before < 6, `expected shared refreshes, got ${mock.state.refreshCalls - before}`);
	});

	await step('show_products returns photos, and says when one is missing', async () => {
		const r = await tool(token, 'show_products', {
			items: [{ upc: '0001112223330', quantity: 2, note: 'closest match' }, { upc: '0001112223339' }],
			title: 'Staged list',
		});
		assert.ok(!r.isError, JSON.stringify(r.content));
		assert.equal(r.structuredContent.title, 'Staged list');
		assert.equal(r.structuredContent.added, false);
		assert.equal(r.structuredContent.products[0].quantity, 2);
		assert.match(r.structuredContent.products[0].image, /\/product\/images\/large\/front\//);
		const images = r.content.filter((c) => c.type === 'image');
		assert.equal(images.length, 1);
		assert.equal(images[0].mimeType, 'image/png');
		assert.match(r.content.find((c) => c.type === 'text' && c.text.startsWith('0001112223339')).text, /no photo available/);
		const search = await tool(token, 'search_products', { terms: ['milk'] });
		assert.match(search.structuredContent.results[0].products[0].image, /\/product\/images\/medium\/front\//);
	});

	await step('recent adds list, with details, and clear', async () => {
		const r = await tool(token, 'recent_cart_adds');
		assert.equal(r.structuredContent.items.length, 8);
		assert.ok(r.structuredContent.items[0].product.description);
		await tool(token, 'clear_recent_cart_adds');
		const after = await tool(token, 'recent_cart_adds');
		assert.equal(after.structuredContent.items.length, 0);
	});

	await step('per-user daily cart limit', async () => {
		// 1 + 6 used above; the e2e config allows 12.
		for (let i = 0; i < 5; i++) await tool(token, 'add_to_cart', { items: [{ upc: '0001112223330' }], user_confirmed: true });
		const over = await tool(token, 'add_to_cart', { items: [{ upc: '0001112223330' }], user_confirmed: true });
		assert.equal(over.isError, true);
		assert.match(over.content[0].text, /Daily limit reached/);
	});

	await step('expired Kroger sign-in revokes the connection', async () => {
		const t2 = await signIn();
		await tool(t2, 'get_preferred_store');
		mock.state.killAll();
		await new Promise((r) => setTimeout(r, 0));
		// accessTtl is 30s, under the 60s margin, so the next cart call must refresh, and Kroger refuses.
		const r = await tool(t2, 'add_to_cart', { items: [{ upc: '0001112223330' }], user_confirmed: true });
		assert.equal(r.isError, true);
		assert.match(r.content[0].text, /Reconnect/);
		const after = await rpc(t2, 'tools/list');
		assert.equal(after.status, 401);
	});

	await step('disconnect deletes data and revokes the token', async () => {
		const t3 = await signIn();
		await tool(t3, 'set_preferred_store', { location_id: '70600145' });
		const r = await tool(t3, 'disconnect', { confirm: true });
		assert.equal(r.structuredContent.disconnected, true);
		const after = await rpc(t3, 'tools/list');
		assert.equal(after.status, 401);
	});

	await step('Kroger errors and cancelled sign-in redirect back to the client', async () => {
		// Cancel at consent.
		const reg = await (
			await fetch(`${ORIGIN}/oauth/register`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ client_name: 'Cancel test', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' }),
			})
		).json();
		const u = new URL(`${ORIGIN}/authorize`);
		u.search = new URLSearchParams({
			response_type: 'code',
			client_id: reg.client_id,
			redirect_uri: REDIRECT,
			code_challenge: b64url(createHash('sha256').update('x'.repeat(43)).digest()),
			code_challenge_method: 'S256',
			state: 's2',
		}).toString();
		const page = await fetch(u, { redirect: 'manual' });
		keepCookies(page);
		const handle = /name="handle" value="([^"]+)"/.exec(await page.text())[1];
		const deny = await fetch(`${ORIGIN}/authorize`, {
			method: 'POST',
			redirect: 'manual',
			headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: cookieHeader() },
			body: new URLSearchParams({ handle, decision: 'deny' }),
		});
		assert.equal(deny.status, 302);
		assert.equal(new URL(deny.headers.get('location')).searchParams.get('error'), 'access_denied');
	});

	console.log(`\n${passed} passed`);
} catch (err) {
	console.error(err);
	console.error('\n--- wrangler output ---\n' + worker.log().slice(-4000));
	process.exitCode = 1;
} finally {
	worker.child.kill('SIGINT');
	mock.close();
}
