// Kroger public API: OAuth endpoints, Products, Locations and Cart.
// Docs: https://developer.kroger.com (Public APIs). The cart can only be added to, never read.

export const USER_SCOPES = 'product.compact cart.basic:write';
export const APP_SCOPE = 'product.compact';

export interface KrogerEnv {
	KROGER_API_BASE: string;
	KROGER_CLIENT_ID: string;
	KROGER_CLIENT_SECRET: string;
	PUBLIC_ORIGIN: string;
}

/** An error whose message is safe to show the user (and the AI). */
export class UserFacingError extends Error {}

export class KrogerError extends UserFacingError {
	readonly status: number;
	constructor(message: string, status: number) {
		super(message);
		this.status = status;
	}
}

export interface TokenResponse {
	access_token: string;
	refresh_token?: string;
	expires_in: number;
	scope?: string;
	token_type?: string;
}

export function callbackUrl(env: KrogerEnv): string {
	return `${env.PUBLIC_ORIGIN}/callback`;
}

export function authorizeUrl(env: KrogerEnv, state: string): string {
	const url = new URL(`${env.KROGER_API_BASE}/connect/oauth2/authorize`);
	url.search = new URLSearchParams({
		scope: USER_SCOPES,
		response_type: 'code',
		client_id: env.KROGER_CLIENT_ID,
		redirect_uri: callbackUrl(env),
		state,
	}).toString();
	return url.href;
}

/** POST /connect/oauth2/token. Returns the parsed body and status; never throws on HTTP errors. */
export async function tokenRequest(
	env: KrogerEnv,
	form: Record<string, string>,
): Promise<{ ok: boolean; status: number; body: Partial<TokenResponse> & { error?: string; error_description?: string } }> {
	const basic = btoa(`${env.KROGER_CLIENT_ID}:${env.KROGER_CLIENT_SECRET}`);
	const res = await fetch(`${env.KROGER_API_BASE}/connect/oauth2/token`, {
		method: 'POST',
		headers: { authorization: `Basic ${basic}`, 'content-type': 'application/x-www-form-urlencoded' },
		body: new URLSearchParams(form),
	});
	const body = await res.json<any>().catch(() => ({}));
	return { ok: res.ok, status: res.status, body: body ?? {} };
}

export async function exchangeCode(env: KrogerEnv, code: string): Promise<TokenResponse> {
	const r = await tokenRequest(env, { grant_type: 'authorization_code', code, redirect_uri: callbackUrl(env) });
	if (!r.ok || !r.body.access_token) {
		throw new KrogerError(`Kroger sign-in could not be completed (${r.status} ${r.body.error ?? ''})`.trim(), r.status);
	}
	return r.body as TokenResponse;
}

// App (client-credentials) token for product and location lookups, cached per isolate.
let appToken: { token: string; exp: number; client: string } | null = null;

export async function getAppToken(env: KrogerEnv): Promise<string> {
	if (appToken && appToken.client === env.KROGER_CLIENT_ID && appToken.exp > Date.now() + 60_000) return appToken.token;
	const r = await tokenRequest(env, { grant_type: 'client_credentials', scope: APP_SCOPE });
	if (!r.ok || !r.body.access_token) throw new KrogerError(`Kroger app sign-in failed (${r.status})`, 502);
	appToken = { token: r.body.access_token, exp: Date.now() + (r.body.expires_in ?? 1800) * 1000, client: env.KROGER_CLIENT_ID };
	return appToken.token;
}

async function call(
	env: KrogerEnv,
	method: string,
	path: string,
	token: string,
	opts: { query?: Record<string, string>; body?: unknown } = {},
): Promise<{ status: number; data: any }> {
	const url = new URL(`${env.KROGER_API_BASE}${path}`);
	for (const [k, v] of Object.entries(opts.query ?? {})) url.searchParams.set(k, v);
	const res = await fetch(url, {
		method,
		headers: {
			authorization: `Bearer ${token}`,
			accept: 'application/json',
			...(opts.body ? { 'content-type': 'application/json' } : {}),
		},
		body: opts.body ? JSON.stringify(opts.body) : undefined,
	});
	const text = await res.text();
	let data: any = null;
	try {
		data = text ? JSON.parse(text) : null;
	} catch {
		data = null;
	}
	return { status: res.status, data };
}

function upstreamError(what: string, r: { status: number; data: any }): KrogerError {
	if (r.status === 429) {
		return new KrogerError(`Kroger's daily limit for ${what} has been reached for this server. Try again tomorrow.`, 429);
	}
	const reason = r.data?.errors?.reason ?? r.data?.error_description ?? r.data?.message ?? '';
	return new KrogerError(`Kroger ${what} failed (HTTP ${r.status})${reason ? `: ${String(reason).slice(0, 200)}` : ''}`, r.status);
}

// ---- Locations -------------------------------------------------------------------------------

export interface Store {
	locationId: string;
	chain: string | null;
	name: string | null;
	address: {
		addressLine1: string | null;
		city: string | null;
		state: string | null;
		zipCode: string | null;
	};
	phone: string | null;
}

function toStore(l: any): Store {
	return {
		locationId: String(l.locationId),
		chain: l.chain ?? null,
		name: l.name ?? null,
		address: {
			addressLine1: l.address?.addressLine1 ?? null,
			city: l.address?.city ?? null,
			state: l.address?.state ?? null,
			zipCode: l.address?.zipCode ?? null,
		},
		phone: l.phone ?? null,
	};
}

export async function findStores(
	env: KrogerEnv,
	q: { zip: string; radiusMiles: number; limit: number; chain?: string },
): Promise<Store[]> {
	const query: Record<string, string> = {
		'filter.zipCode.near': q.zip,
		'filter.radiusInMiles': String(q.radiusMiles),
		'filter.limit': String(q.limit),
	};
	if (q.chain) query['filter.chain'] = q.chain;
	const r = await call(env, 'GET', '/locations', await getAppToken(env), { query });
	if (r.status !== 200) throw upstreamError('store search', r);
	return (r.data?.data ?? []).map(toStore);
}

export async function getStore(env: KrogerEnv, locationId: string): Promise<Store | null> {
	const r = await call(env, 'GET', `/locations/${encodeURIComponent(locationId)}`, await getAppToken(env));
	if (r.status === 404 || (r.status === 400 && !r.data?.data)) return null;
	if (r.status !== 200) throw upstreamError('store lookup', r);
	return r.data?.data ? toStore(r.data.data) : null;
}

// ---- Products --------------------------------------------------------------------------------

export interface Product {
	upc: string;
	description: string | null;
	brand: string | null;
	size: string | null;
	soldBy: string | null;
	price: { regular: number | null; promo: number | null } | null;
	stockLevel: string | null;
	fulfillment: { curbside: boolean | null; delivery: boolean | null; inStore: boolean | null } | null;
	aisle: string | null;
	image: string | null; // front (featured) photo, medium size, as Kroger returns it
}

// Product data is passed through exactly as Kroger returns it (their acceptable-use rules
// forbid shortening or altering descriptions and prices); fields we don't need are dropped.
function toProduct(p: any): Product {
	const it = p.items?.[0] ?? {};
	return {
		upc: String(p.upc ?? p.productId),
		description: p.description ?? null,
		brand: p.brand ?? null,
		size: it.size ?? null,
		soldBy: it.soldBy ?? null,
		price: it.price ? { regular: it.price.regular ?? null, promo: it.price.promo ? it.price.promo : null } : null,
		stockLevel: it.inventory?.stockLevel ?? null,
		fulfillment: it.fulfillment
			? {
					curbside: it.fulfillment.curbside ?? null,
					delivery: it.fulfillment.delivery ?? null,
					inStore: it.fulfillment.instore ?? null,
				}
			: null,
		aisle: p.aisleLocations?.[0]?.description ?? null,
		image: imageUrl(p, 'medium'),
	};
}

export type ImageSize = 'thumbnail' | 'small' | 'medium' | 'large';

function imageUrl(p: any, size: ImageSize): string | null {
	const imgs: any[] = p.images ?? [];
	const pick = imgs.find((i) => i.featured) ?? imgs.find((i) => i.perspective === 'front') ?? imgs[0];
	return pick?.sizes?.find((s: any) => s.size === size)?.url ?? null;
}

/** Same image at another size. Kroger's image URLs are /product/images/{size}/{perspective}/{upc}. */
export function resizeImageUrl(url: string, size: ImageSize): string {
	return url.replace(/\/product\/images\/(?:xlarge|large|medium|small|thumbnail)\//, `/product/images/${size}/`);
}

/** Fetch a product photo for display. Only Kroger's image host (or the API host, for tests). */
export async function fetchImage(env: KrogerEnv, url: string): Promise<{ data: string; mimeType: string } | null> {
	let u: URL;
	try {
		u = new URL(url);
	} catch {
		return null;
	}
	const allowed = new Set(['www.kroger.com', new URL(env.KROGER_API_BASE).host]);
	if (!allowed.has(u.host)) return null;
	try {
		const res = await fetch(u, { headers: { accept: 'image/*' }, signal: AbortSignal.timeout(8000) });
		const type = (res.headers.get('content-type') ?? '').split(';')[0].trim();
		if (!res.ok || !/^image\/(jpeg|png|webp|gif)$/.test(type)) return null;
		const buf = new Uint8Array(await res.arrayBuffer());
		if (buf.byteLength === 0 || buf.byteLength > 500_000) return null;
		let bin = '';
		for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
		return { data: btoa(bin), mimeType: type };
	} catch {
		return null;
	}
}

export async function searchProducts(
	env: KrogerEnv,
	q: { term: string; locationId?: string; limit: number; pickupOnly?: boolean },
): Promise<Product[]> {
	const query: Record<string, string> = { 'filter.term': q.term, 'filter.limit': String(q.limit) };
	if (q.locationId) query['filter.locationId'] = q.locationId;
	if (q.locationId && q.pickupOnly) query['filter.fulfillment'] = 'csp';
	const r = await call(env, 'GET', '/products', await getAppToken(env), { query });
	if (r.status !== 200) throw upstreamError('product search', r);
	return (r.data?.data ?? []).map(toProduct);
}

export async function productsById(env: KrogerEnv, upcs: string[], locationId?: string): Promise<Product[]> {
	const query: Record<string, string> = { 'filter.productId': upcs.join(','), 'filter.limit': String(Math.min(50, upcs.length)) };
	if (locationId) query['filter.locationId'] = locationId;
	const r = await call(env, 'GET', '/products', await getAppToken(env), { query });
	if (r.status !== 200) throw upstreamError('product lookup', r);
	return (r.data?.data ?? []).map(toProduct);
}

// ---- Cart ------------------------------------------------------------------------------------

export interface CartLine {
	upc: string;
	quantity: number;
}

/** PUT /cart/add with PICKUP modality. Returns the HTTP status so the caller can react to 401. */
export async function cartAdd(env: KrogerEnv, userToken: string, lines: CartLine[]): Promise<{ status: number; error?: KrogerError }> {
	const r = await call(env, 'PUT', '/cart/add', userToken, {
		body: { items: lines.map((l) => ({ upc: l.upc, quantity: l.quantity, modality: 'PICKUP' })) },
	});
	if (r.status >= 200 && r.status < 300) return { status: r.status };
	return { status: r.status, error: upstreamError('add to cart', r) };
}
