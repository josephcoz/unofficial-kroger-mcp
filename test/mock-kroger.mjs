// A small stand-in for Kroger's public API, for local end-to-end tests. It mimics the parts this
// server uses, including single-use refresh tokens that rotate and kill the old one at once.
import http from 'node:http';

export function startMockKroger({ port = 9911, accessTtl = 1800 } = {}) {
	const state = {
		clientId: 'test-client',
		clientSecret: 'test-secret',
		codes: new Map(), // code -> redirect_uri
		refresh: new Set(), // live refresh tokens
		access: new Set(),
		refreshCalls: 0,
		refreshReuse: 0,
		cart: [],
		accessTtl,
		killAll() {
			this.refresh.clear();
			this.access.clear();
		},
	};
	let n = 0;
	const tok = (p) => `${p}-${++n}-${Math.random().toString(36).slice(2, 8)}`;

	const send = (res, status, body, headers = {}) => {
		res.writeHead(status, { 'content-type': 'application/json', ...headers });
		res.end(body === undefined ? '' : JSON.stringify(body));
	};

	const stores = [
		{ locationId: '70600144', chain: 'SMITHS', name: "Smith's Test Store", address: { addressLine1: '1 Main St', city: 'Orem', state: 'UT', zipCode: '84058' }, phone: '8015550100' },
		{ locationId: '70600145', chain: 'SMITHS', name: "Smith's Other", address: { addressLine1: '2 Main St', city: 'Provo', state: 'UT', zipCode: '84604' }, phone: '8015550101' },
	];
	const product = (upc, description, withLoc) => ({
		productId: upc,
		upc,
		brand: 'Test Brand',
		description,
		aisleLocations: withLoc ? [{ description: 'Aisle 7' }] : [],
		images: [
			{
				perspective: 'front',
				featured: true,
				sizes: ['large', 'medium', 'small', 'thumbnail'].map((size) => ({ size, url: `http://localhost:${port}/product/images/${size}/front/${upc}` })),
			},
		],
		items: [
			{
				size: '1 gal',
				soldBy: 'UNIT',
				...(withLoc
					? { price: { regular: 3.49, promo: 0 }, inventory: { stockLevel: 'HIGH' }, fulfillment: { curbside: true, delivery: true, instore: true, shiptohome: false } }
					: {}),
			},
		],
	});

	const server = http.createServer(async (req, res) => {
		const url = new URL(req.url, `http://localhost:${port}`);
		let raw = '';
		for await (const c of req) raw += c;
		const p = url.pathname;

		if (p === '/v1/connect/oauth2/authorize') {
			if (url.searchParams.get('client_id') !== state.clientId) return send(res, 400, { error: 'invalid_client' });
			if (url.searchParams.get('scope') !== 'product.compact cart.basic:write') return send(res, 400, { error: 'invalid_scope' });
			const code = tok('code');
			const redirect = url.searchParams.get('redirect_uri');
			state.codes.set(code, redirect);
			const to = new URL(redirect);
			to.searchParams.set('code', code);
			to.searchParams.set('state', url.searchParams.get('state'));
			res.writeHead(302, { location: to.href });
			return res.end();
		}

		if (p === '/v1/connect/oauth2/token' && req.method === 'POST') {
			const basic = Buffer.from(`${state.clientId}:${state.clientSecret}`).toString('base64');
			if (req.headers.authorization !== `Basic ${basic}`) return send(res, 401, { error: 'invalid_client' });
			const f = new URLSearchParams(raw);
			const grant = f.get('grant_type');
			if (grant === 'client_credentials') return send(res, 200, { access_token: tok('app'), expires_in: 1800, token_type: 'bearer' });
			if (grant === 'authorization_code') {
				const code = f.get('code');
				if (!state.codes.has(code) || state.codes.get(code) !== f.get('redirect_uri')) return send(res, 400, { error: 'invalid_grant' });
				state.codes.delete(code);
				const access = tok('acc');
				const refresh = tok('ref');
				state.access.add(access);
				state.refresh.add(refresh);
				return send(res, 200, { access_token: access, refresh_token: refresh, expires_in: state.accessTtl, scope: 'cart.basic:write product.compact', token_type: 'bearer' });
			}
			if (grant === 'refresh_token') {
				state.refreshCalls++;
				const old = f.get('refresh_token');
				if (!state.refresh.has(old)) {
					state.refreshReuse++;
					return send(res, 400, { error: 'invalid_grant' });
				}
				state.refresh.delete(old);
				await new Promise((r) => setTimeout(r, 150)); // make races likely
				const access = tok('acc');
				const refresh = tok('ref');
				state.access.add(access);
				state.refresh.add(refresh);
				return send(res, 200, { access_token: access, refresh_token: refresh, expires_in: state.accessTtl, token_type: 'bearer' });
			}
			return send(res, 400, { error: 'unsupported_grant_type' });
		}

		const bearer = (req.headers.authorization || '').replace(/^Bearer /, '');
		if (p === '/v1/locations') {
			if (!url.searchParams.get('filter.zipCode.near')) return send(res, 400, { errors: { reason: 'zip required' } });
			return send(res, 200, { data: stores.slice(0, Number(url.searchParams.get('filter.limit') || 10)) });
		}
		if (p.startsWith('/v1/locations/')) {
			const s = stores.find((x) => x.locationId === p.split('/').pop());
			return s ? send(res, 200, { data: s }) : send(res, 404, { errors: { reason: 'not found' } });
		}
		if (p === '/v1/products') {
			const loc = url.searchParams.get('filter.locationId');
			const ids = url.searchParams.get('filter.productId');
			if (ids) return send(res, 200, { data: ids.split(',').map((u) => product(u, `Product ${u}`, Boolean(loc))) });
			const term = url.searchParams.get('filter.term') || '';
			const limit = Number(url.searchParams.get('filter.limit') || 10);
			const data = Array.from({ length: Math.min(limit, 3) }, (_, i) => product(`000111222333${i}`, `${term} option ${i + 1}`, Boolean(loc)));
			return send(res, 200, { data });
		}
		if (p.startsWith('/product/images/')) {
			// A 1x1 PNG stands in for the product photo.
			const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
			res.writeHead(p.endsWith('0001112223339') ? 404 : 200, { 'content-type': 'image/png' });
			return res.end(png);
		}
		if (p === '/v1/cart/add' && req.method === 'PUT') {
			if (!state.access.has(bearer)) return send(res, 401, { error: 'invalid_token' });
			const body = JSON.parse(raw);
			for (const it of body.items) {
				if (it.modality !== 'PICKUP') return send(res, 400, { errors: { reason: 'bad modality' } });
				state.cart.push(it);
			}
			return send(res, 204);
		}
		send(res, 404, { error: 'not_found' });
	});
	return new Promise((resolve) => server.listen(port, () => resolve({ state, close: () => server.close() })));
}
