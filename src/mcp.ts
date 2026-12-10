// The MCP tools. Every call is made by a signed-in user (the OAuth layer guarantees it), so
// `props` always carries that user's id and the key that unlocks their stored Kroger tokens.

import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Env, Kind, KrogerUser } from './durable';
import * as kroger from './kroger';
import { UserFacingError } from './kroger';
import PRODUCTS_VIEW_HTML from './products-view.html';

// MCP Apps view (https://modelcontextprotocol.io/extensions/apps): hosts that support it draw
// show_products results as photo cards in the chat. Photos load straight from Kroger's image host.
const PRODUCTS_VIEW_URI = 'ui://grocery/products-view.html';
const APP_MIME = 'text/html;profile=mcp-app';
const VIEW_META = { ui: { csp: { resourceDomains: ['https://www.kroger.com'] } } };

export interface Props {
	uid: string;
	key: string;
}

const VERSION = '0.1.0';

const INSTRUCTIONS = `Search products and add them to the user's own pickup cart at a Kroger-family store (Kroger, Smith's, King Soopers, Fred Meyer, Ralphs, QFC, Fry's, Harris Teeter and others). This is an unofficial, open-source server; it is not affiliated with or endorsed by Kroger.

How to use:
- Prices, stock and aisles need a store. If get_preferred_store returns none, ask for the user's ZIP code, call find_stores, let the user pick, then call set_preferred_store.
- Use search_products with many terms in one call (up to 20) when shopping from a list, a recipe or a receipt. For longer lists, make several calls.
- Receipts and lists use abbreviations ("KRO 2% MLK GL", "SMTH LG BRN EGG 18CT", "BNLS SKNLS CHKN THGH"). Rewrite each line as a plain search term before searching: brand words, product, and size or count when shown ("Kroger 2% milk gallon", "large brown eggs 18 count", "boneless skinless chicken thighs"). Kroger's store brand may appear as KRO, KRGR or Kroger; Private Selection as PS or PVT SEL; Simple Truth as ST or SMPL TRTH. Skip non-product lines (totals, tax, savings, fuel points, bag fees, coupons).
- For a recipe, list the ingredients and quantities first, leave out pantry staples the user says they have, then search.
- Pick the closest match by brand, size and count. Prefer items with pickup available and stock not TEMPORARILY_OUT_OF_STOCK.
Staged list, then one add (items can't be removed from the cart through this server, so get the list right first):
1. Keep a staged list in this conversation; the server does not store it. Build it from what the user asks for, a recipe or a receipt photo: search, pick the closest match for each item, and show the list as a table (item, description, size, price, quantity, UPC). Mark uncertain matches, and list lines you couldn't match as "not found".
2. Call show_products with the staged list (UPCs, quantities, a short note on any uncertain match). The user sees photo cards in the chat and can spot a wrong brand or size; you get the photos too. Let the user change the list: swap a brand, change a quantity, add or drop items. Search again as needed and show the updated list.
3. Call add_to_cart only after the user confirms the final list ("yes", "add them", "looks good"). Add the whole list in one call and set user_confirmed to true.
4. Report what was added. Each add_to_cart call adds again (it raises quantities of items already in the cart), so never repeat an add unless the user asks; recent_cart_adds shows what was already added.
A single item the user names directly ("add a gallon of Fairlife 2%") is its own one-line list: show the match and confirm it the same way.
- Report product descriptions and prices exactly as returned.
- This server cannot read, edit or clear the cart, and it can never check out. After adding, tell the user to review the cart and check out on their store's website or app.
- Do not compare these prices with other retailers.`;

const UPC = z
	.string()
	.regex(/^\d{13}$/, 'UPC must be the 13-digit "upc" value returned by search_products')
	.describe('The 13-digit UPC from search_products');
const LOCATION_ID = z
	.string()
	.regex(/^[0-9A-Za-z]{8}$/, 'locationId is the 8-character id returned by find_stores')
	.describe('Store locationId from find_stores (8 characters)');

function n(v: string, fallback: number): number {
	const x = Number.parseInt(v, 10);
	return Number.isFinite(x) ? x : fallback;
}

/** Like Promise.all over items, with at most `limit` running at once (Kroger is one host). */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
	const out = new Array<R>(items.length);
	let next = 0;
	const worker = async () => {
		while (next < items.length) {
			const i = next++;
			out[i] = await fn(items[i]);
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
	return out;
}

function ok(value: Record<string, unknown>) {
	return { content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }], structuredContent: value };
}

function fail(message: string) {
	return { content: [{ type: 'text' as const, text: message }], isError: true };
}

export function buildServer(env: Env, props: Props, revokeGrants: () => Promise<void>): McpServer {
	const user: DurableObjectStub<KrogerUser> = env.USERS.get(env.USERS.idFromName(props.uid));
	const budget = env.BUDGET.get(env.BUDGET.idFromName('global'));

	const userLimit: Record<Kind, number> = {
		product: n(env.USER_PRODUCT_CALLS_PER_DAY, 200),
		cart: n(env.USER_CART_CALLS_PER_DAY, 60),
		location: n(env.USER_LOCATION_CALLS_PER_DAY, 20),
	};
	const appLimit: Record<Kind, number> = {
		product: n(env.APP_PRODUCT_CALLS_PER_DAY, 9500),
		cart: n(env.APP_CART_CALLS_PER_DAY, 4750),
		location: n(env.APP_LOCATION_CALLS_PER_DAY, 1500),
	};
	const what: Record<Kind, string> = { product: 'product searches', cart: 'cart adds', location: 'store lookups' };

	/** Reserve `count` Kroger calls for this user and for the app, or throw a readable error. */
	async function spend(kind: Kind, count: number): Promise<void> {
		const mine = await user.use(kind, count, userLimit[kind]);
		if (!mine.ok) {
			if (mine.limit === 0) throw new UserFacingError('This connection was removed. Reconnect the connector to sign in again.');
			throw new UserFacingError(
				`Daily limit reached: you have used ${mine.used} of ${mine.limit} ${what[kind]} today (resets at midnight UTC).`,
			);
		}
		if (!(await budget.take(kind, count, appLimit[kind]))) {
			throw new UserFacingError(
				`This free server has used up today's shared Kroger allowance for ${what[kind]} (resets at midnight UTC). You can self-host your own copy: ${env.SOURCE_URL}`,
			);
		}
	}

	async function userToken(): Promise<string> {
		const r = await user.accessToken(props.key);
		if (r.ok) return r.token;
		if (r.error === 'kroger_unavailable') throw new UserFacingError('Kroger sign-in is temporarily unavailable. Try again in a minute.');
		// Signed out for good: revoke this connection so the AI client asks the user to sign in again.
		await revokeGrants();
		throw new UserFacingError('Your Kroger sign-in has expired or was removed. Reconnect the connector to sign in again.');
	}

	async function storeId(given?: string): Promise<string | undefined> {
		return given ?? (await user.getStore(props.key))?.locationId;
	}

	async function run<T>(fn: () => Promise<T>) {
		try {
			return await fn();
		} catch (err) {
			if (err instanceof UserFacingError) return fail(err.message);
			console.error(JSON.stringify({ event: 'tool_error', message: (err as Error)?.message }));
			return fail('Something went wrong on the server. Try again.');
		}
	}

	const server = new McpServer(
		{ name: 'unofficial-kroger-mcp', title: env.SERVICE_NAME, version: VERSION, websiteUrl: env.PUBLIC_ORIGIN },
		{ instructions: INSTRUCTIONS },
	);

	server.registerResource(
		'products_view',
		PRODUCTS_VIEW_URI,
		{ title: 'Product photo cards', description: 'In-chat view for show_products', mimeType: APP_MIME, _meta: VIEW_META },
		async (uri) => ({ contents: [{ uri: uri.href, mimeType: APP_MIME, text: PRODUCTS_VIEW_HTML, _meta: VIEW_META }] }),
	);

	server.registerTool(
		'find_stores',
		{
			title: 'Find stores near a ZIP code',
			description:
				'Find Kroger-family stores (Kroger, Smith\'s, King Soopers, Fred Meyer, Ralphs, QFC and other banners) near a US ZIP code. Returns each store\'s locationId, chain, name and address. The ZIP code is used for this lookup only and is not stored.',
			inputSchema: z.object({
				zip: z.string().regex(/^\d{5}$/, 'zip must be a 5-digit US ZIP code').describe('5-digit US ZIP code'),
				radius_miles: z.number().int().min(1).max(100).default(10).describe('Search radius in miles (default 10)'),
				limit: z.number().int().min(1).max(20).default(10).describe('Most stores to return (default 10)'),
				chain: z
					.string()
					.regex(/^[A-Za-z' &-]{2,40}$/)
					.optional()
					.describe('Optional chain filter as Kroger names it, e.g. KROGER, SMITHS, KINGSOOPERS, FREDMEYER, RALPHS'),
			}),
			annotations: { title: 'Find stores near a ZIP code', readOnlyHint: true, openWorldHint: true },
		},
		async ({ zip, radius_miles, limit, chain }) =>
			run(async () => {
				await spend('location', 1);
				const stores = await kroger.findStores(env, {
					zip,
					radiusMiles: radius_miles,
					limit,
					chain: chain?.toUpperCase().replace(/[^A-Z]/g, ''),
				});
				return ok({ stores, next: stores.length ? 'Ask the user which store, then call set_preferred_store.' : 'No stores found; try a larger radius.' });
			}),
	);

	server.registerTool(
		'set_preferred_store',
		{
			title: 'Set preferred store',
			description:
				'Save the store used for prices, stock and aisle locations in later searches. Use a locationId from find_stores. Only the store id, name and address are saved, encrypted, until the user disconnects.',
			inputSchema: z.object({ location_id: LOCATION_ID }),
			annotations: { title: 'Set preferred store', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
		},
		async ({ location_id }) =>
			run(async () => {
				await spend('location', 1);
				const store = await kroger.getStore(env, location_id);
				if (!store) return fail(`No store found with locationId ${location_id}. Use find_stores to look one up.`);
				await user.setStore(props.key, store);
				return ok({ saved: true, store });
			}),
	);

	server.registerTool(
		'get_preferred_store',
		{
			title: 'Get preferred store',
			description: 'Return the saved preferred store, or null if none is set yet.',
			inputSchema: z.object({}),
			annotations: { title: 'Get preferred store', readOnlyHint: true, openWorldHint: false },
		},
		async () =>
			run(async () => {
				const store = await user.getStore(props.key);
				return ok({ store, ...(store ? {} : { next: 'Ask for the user\'s ZIP code and call find_stores.' }) });
			}),
	);

	server.registerTool(
		'search_products',
		{
			title: 'Search products',
			description:
				'Search the store\'s catalog for one or more items in a single call (up to 20 search terms, e.g. a shopping list, recipe or receipt). Use plain words, not receipt abbreviations: "KRO 2% MLK GL" becomes "Kroger 2% milk gallon". For each term returns matching products with upc, description, brand, size, regular and promo price, stock level, pickup/delivery availability and aisle. Prices, stock and aisle need a store: pass location_id or set a preferred store first. Use the returned upc with add_to_cart.',
			inputSchema: z.object({
				terms: z
					.array(z.string().trim().min(2).max(100))
					.min(1)
					.max(20)
					.describe('Search terms, one per item, in plain words, e.g. ["Kroger 2% milk gallon", "large brown eggs 18 count", "sourdough bread"]'),
				location_id: LOCATION_ID.optional().describe('Store to price against; defaults to the preferred store'),
				limit_per_term: z.number().int().min(1).max(10).default(5).describe('Results per term (default 5)'),
				pickup_only: z.boolean().default(false).describe('Only return items offered for store pickup'),
			}),
			annotations: { title: 'Search products', readOnlyHint: true, openWorldHint: true },
		},
		async ({ terms, location_id, limit_per_term, pickup_only }) =>
			run(async () => {
				const unique = [...new Set(terms.map((t) => t.trim()))];
				const locationId = await storeId(location_id);
				await spend('product', unique.length);
				const results = await mapLimit(unique, 5, async (term) => {
						try {
							const products = await kroger.searchProducts(env, { term, locationId, limit: limit_per_term, pickupOnly: pickup_only });
							return { term, products };
						} catch (err) {
							if (err instanceof UserFacingError) return { term, products: [], error: err.message };
							throw err;
						}
					});
				return ok({
					locationId: locationId ?? null,
					...(locationId ? {} : { note: 'No store set, so prices, stock and aisles are missing. Use find_stores and set_preferred_store.' }),
					results,
					next: 'Nothing has been added. Pick the closest match per item and show the user a staged list in the chat (item, description, size, price, quantity, UPC), marking uncertain matches. Call show_products with it so they see photo cards. Let them edit it. Call add_to_cart once, with user_confirmed true, only after they confirm the final list.',
				});
			}),
	);

	server.registerTool(
		'add_to_cart',
		{
			title: 'Add to pickup cart',
			description:
				'Add the user\'s confirmed staged list to their cart for store pickup, all in one call (up to 50 different items). First show the staged list in the chat (description, size, price, quantity) and let the user change it; call this only after they confirm, with user_confirmed true. Items cannot be removed through this server, and adding the same UPC again raises its quantity, so never repeat an add. This cannot read the cart or check out: afterwards, tell the user to review the cart and check out on their store\'s website or app. Pickup happens at the store selected on their account.',
			inputSchema: z.object({
				items: z
					.array(z.object({ upc: UPC, quantity: z.number().int().min(1).max(25).default(1).describe('How many (default 1)') }))
					.min(1)
					.max(50)
					.describe('The confirmed staged list'),
				user_confirmed: z
					.boolean()
					.describe('True only if the user has seen this exact list in the chat and said to add it'),
			}),
			annotations: { title: 'Add to pickup cart', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
		},
		async ({ items, user_confirmed }) =>
			run(async () => {
				if (!user_confirmed) {
					return fail(
						'Nothing was added. Show the user the staged list (description, size, price, quantity), let them change it, and call add_to_cart again with user_confirmed true once they confirm.',
					);
				}
				const merged = new Map<string, number>();
				for (const it of items) merged.set(it.upc, (merged.get(it.upc) ?? 0) + it.quantity);
				const lines = [...merged].map(([upc, quantity]) => ({ upc, quantity }));
				if (lines.some((l) => l.quantity > 25)) return fail('At most 25 of any one item per call.');
				const token = await userToken();
				await spend('cart', 1);
				let r = await kroger.cartAdd(env, token, lines);
				if (r.status === 401) {
					// Access token rejected early: refresh once and retry.
					await user.dropAccessToken(props.key);
					r = await kroger.cartAdd(env, await userToken(), lines);
				}
				if (r.error) {
					if (r.status !== 429) await budget.refund('cart', 1);
					return fail(r.error.message);
				}
				await user.recordAdds(props.key, lines);
				return ok({
					added: lines,
					modality: 'PICKUP',
					next: 'Tell the user the items are in their cart, and that they need to review it and check out on their store\'s website or app. This server cannot check out.',
				});
			}),
	);

	server.registerTool(
		'show_products',
		{
			title: 'Show product photos',
			description:
				'Show the user a photo card for each item (photo, description, size, price, quantity) right in the chat, and return the photos to you as well. Use it for the staged list before adding, so the user can spot a wrong brand or size, whenever they ask for pictures, and (with in_cart true) after adding. Up to 24 items per call.',
			inputSchema: z.object({
				items: z
					.array(
						z.object({
							upc: UPC,
							quantity: z.number().int().min(1).max(25).optional().describe('Staged quantity, if any'),
							note: z.string().max(80).optional().describe('Short flag for the user, e.g. "closest match: no Fairlife half gallon"'),
						}),
					)
					.min(1)
					.max(24)
					.describe('Items to show, in list order'),
				title: z.string().max(60).optional().describe('Heading, e.g. "Butter chicken: staged list"'),
				in_cart: z.boolean().default(false).describe('True if these were already added to the cart'),
			}),
			annotations: { title: 'Show product photos', readOnlyHint: true, openWorldHint: true },
			_meta: { ui: { resourceUri: PRODUCTS_VIEW_URI }, 'ui/resourceUri': PRODUCTS_VIEW_URI },
		},
		async ({ items, title, in_cart }) =>
			run(async () => {
				const seen = new Set<string>();
				const list = items.filter((it) => !seen.has(it.upc) && seen.add(it.upc));
				const locationId = await storeId();
				await spend('product', 1);
				const products = await kroger.productsById(
					env,
					list.map((it) => it.upc),
					locationId,
				);
				const byUpc = new Map(products.map((p) => [p.upc, p]));
				// Small copies for the model to look at; the in-chat view loads larger ones straight from Kroger.
				const images = await mapLimit(list, 4, async (it) => {
					const p = byUpc.get(it.upc);
					return p?.image ? kroger.fetchImage(env, kroger.resizeImageUrl(p.image, 'small')) : null;
				});
				const content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }> = [];
				const cards = list.map((it, i) => {
					const p = byUpc.get(it.upc);
					if (!p) {
						content.push({ type: 'text', text: it.upc + ': not found at this store.' });
						return { upc: it.upc, found: false, quantity: it.quantity ?? null, note: it.note ?? null };
					}
					const price = p.price?.promo ?? p.price?.regular;
					const parts = [it.upc + ': ' + (p.description ?? '')];
					if (p.size) parts.push('(' + p.size + ')');
					if (price != null) parts.push('$' + price);
					if (it.quantity) parts.push('x' + it.quantity);
					if (!images[i]) parts.push('(no photo available)');
					content.push({ type: 'text', text: parts.join(' ') });
					const img = images[i];
					if (img) content.push({ type: 'image', data: img.data, mimeType: img.mimeType });
					return {
						upc: it.upc,
						found: true,
						description: p.description,
						brand: p.brand,
						size: p.size,
						price: p.price,
						stockLevel: p.stockLevel,
						image: p.image ? kroger.resizeImageUrl(p.image, 'large') : null,
						quantity: it.quantity ?? null,
						note: it.note ?? null,
					};
				});
				content.push({
					type: 'text',
					text: in_cart
						? 'The user sees these as photo cards in the chat.'
						: 'The user sees these as photo cards in the chat. Nothing has been added; ask them to confirm or change the list before calling add_to_cart.',
				});
				return { content, structuredContent: { title: title ?? null, added: in_cart, products: cards } };
			}),
	);

	server.registerTool(
		'recent_cart_adds',
		{
			title: 'Items added recently',
			description:
				'List the items this server added to the user\'s cart in the last 24 hours (Kroger\'s API cannot read the cart itself, so items added elsewhere are not shown). Optionally looks up current product details for them.',
			inputSchema: z.object({
				with_details: z.boolean().default(true).describe('Also fetch each item\'s description and price (one product lookup)'),
			}),
			annotations: { title: 'Items added recently', readOnlyHint: true, openWorldHint: true },
		},
		async ({ with_details }) =>
			run(async () => {
				const adds = await user.recentAdds(props.key);
				if (!adds.length || !with_details) return ok({ items: adds });
				const upcs = [...new Set(adds.map((a) => a.upc))].slice(0, 50);
				const locationId = await storeId();
				await spend('product', 1);
				let details: kroger.Product[] = [];
				try {
					details = await kroger.productsById(env, upcs, locationId);
				} catch (err) {
					if (!(err instanceof UserFacingError)) throw err;
					return ok({ items: adds, note: `Details unavailable: ${err.message}` });
				}
				const byUpc = new Map(details.map((d) => [d.upc, d]));
				return ok({ items: adds.map((a) => ({ ...a, product: byUpc.get(a.upc) ?? null })) });
			}),
	);

	server.registerTool(
		'clear_recent_cart_adds',
		{
			title: 'Forget recent adds',
			description: 'Forget the list of recently added items kept by this server. Does not change the actual cart.',
			inputSchema: z.object({}),
			annotations: { title: 'Forget recent adds', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
		},
		async () =>
			run(async () => {
				await user.clearAdds();
				return ok({ cleared: true });
			}),
	);

	server.registerTool(
		'disconnect',
		{
			title: 'Disconnect and delete my data',
			description:
				'Permanently delete everything this server stores for the user (Kroger sign-in tokens, preferred store, recent adds) and end this connection. Only call this when the user explicitly asks to disconnect. Their Kroger cart is not changed.',
			inputSchema: z.object({ confirm: z.literal(true).describe('Must be true') }),
			annotations: { title: 'Disconnect and delete my data', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
		},
		async () =>
			run(async () => {
				await user.forget();
				await revokeGrants();
				return ok({
					disconnected: true,
					next: 'Tell the user their data was deleted and this connection ended. They can also remove the connector from their AI app\'s settings.',
				});
			}),
	);

	return server;
}
