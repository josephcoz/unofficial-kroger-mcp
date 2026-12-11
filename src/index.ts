// unofficial-kroger-mcp: a remote MCP server (Streamable HTTP at /mcp) that lets any MCP client
// search Kroger-family store catalogs and add items to the signed-in user's pickup cart.
//
// This Worker is its own OAuth 2.1 authorization server (workers-oauth-provider), with dynamic
// client registration and Client ID Metadata Documents, so Claude, ChatGPT and other clients can
// connect from a pasted URL. Its sign-in step is the user's own Kroger account:
//
//   AI client ──/authorize──▶ consent page ──▶ Kroger sign-in ──/callback──▶ back to the client
//
// Kroger tokens never leave the Worker. They live in a per-user Durable Object, encrypted with a
// key that exists only in that user's grant props.

import {
	OAuthProvider,
	AuthorizationError,
	CimdFetchError,
	authorizationErrorRedirect,
	type OAuthHelpers,
} from '@cloudflare/workers-oauth-provider';
import { createMcpHandler } from 'agents/mcp/server';
import { newKey, randomId } from './crypto';
import { AppBudget, KrogerUser, type Env } from './durable';
import * as kroger from './kroger';
import { buildServer, type Props } from './mcp';
import LOGO_SVG from '../assets/logo.svg';
import OG_PNG from '../assets/og.png';
import { consentPage, docsPage, htmlResponse, landingPage, llmsTxt, messagePage, privacyPolicyPage, robotsTxt, sitemapXml, termsPage, type Site } from './pages';

export { AppBudget, KrogerUser };

const SCOPE = 'grocery';

type EnvWithHelpers = Env & { OAUTH_PROVIDER: OAuthHelpers };

function site(env: Env): Site {
	return { name: env.SERVICE_NAME, origin: env.PUBLIC_ORIGIN, source: env.SOURCE_URL };
}

function log(entry: Record<string, unknown>) {
	console.log(JSON.stringify(entry));
}

function authFailure(env: Env, err: unknown): Response {
	if (err instanceof AuthorizationError && err.redirectTo) return Response.redirect(err.redirectTo, 302);
	if (err instanceof AuthorizationError || err instanceof CimdFetchError) {
		const message =
			err instanceof AuthorizationError
				? err.description || 'This sign-in link is invalid or has expired.'
				: 'The app asking to connect could not be verified.';
		return htmlResponse(messagePage(site(env), 'Could not connect', `${message} Start again from your AI app.`), 400);
	}
	throw err;
}

// GET /authorize: an MCP client sent the browser here. Show who is asking before anything else.
async function showConsent(request: Request, env: EnvWithHelpers): Promise<Response> {
	const oauth = env.OAUTH_PROVIDER;
	try {
		const authRequest = await oauth.parseAuthRequest(request);
		const details = await oauth.describeConsent(authRequest);
		const consent = await oauth.beginConsent(authRequest);
		return htmlResponse(consentPage(site(env), details, consent.handle), 200, consent.headers);
	} catch (err) {
		return authFailure(env, err);
	}
}

// POST /authorize: the user approved (or cancelled). Only now start Kroger's sign-in.
async function decideConsent(request: Request, env: EnvWithHelpers): Promise<Response> {
	const oauth = env.OAUTH_PROVIDER;
	try {
		const form = await request.formData();
		const handle = String(form.get('handle') ?? '');
		if (form.get('decision') !== 'approve') {
			const denied = await oauth.denyConsent(request, handle);
			return new Response(null, { status: 302, headers: denied.headers });
		}
		const approved = await oauth.approveConsent(request, handle);
		const { state, headers } = await oauth.beginUpstream(approved.request, { headers: approved.headers });
		headers.set('Location', kroger.authorizeUrl(env, state));
		return new Response(null, { status: 302, headers });
	} catch (err) {
		return authFailure(env, err);
	}
}

// GET /callback: Kroger sent the browser back with a code.
async function krogerCallback(request: Request, env: EnvWithHelpers): Promise<Response> {
	const oauth = env.OAUTH_PROVIDER;
	let resumed;
	try {
		resumed = await oauth.finishUpstream(request);
	} catch (err) {
		return authFailure(env, err);
	}
	const { request: original, headers } = resumed;
	const url = new URL(request.url);
	const code = url.searchParams.get('code');
	if (url.searchParams.get('error') || !code) {
		headers.set('Location', authorizationErrorRedirect(original, 'access_denied', 'Kroger sign-in was cancelled'));
		return new Response(null, { status: 302, headers });
	}

	let tokens: kroger.TokenResponse;
	try {
		tokens = await kroger.exchangeCode(env, code);
	} catch (err) {
		log({ event: 'kroger_exchange_failed', status: (err as kroger.KrogerError).status });
		return htmlResponse(
			messagePage(site(env), 'Sign-in failed', 'Kroger sign-in could not be completed. Start again from your AI app.'),
			502,
			headers,
		);
	}
	const granted = (tokens.scope ?? kroger.USER_SCOPES).split(/\s+/);
	if (!granted.includes('cart.basic:write') || !tokens.refresh_token) {
		log({ event: 'kroger_scope_missing', scope: tokens.scope ?? null, refresh: Boolean(tokens.refresh_token) });
		return htmlResponse(
			messagePage(site(env), 'Not connected', 'Cart access was not granted. Start again from your AI app and allow cart access.'),
			403,
			headers,
		);
	}

	const uid = randomId();
	const key = newKey();
	await env.USERS.get(env.USERS.idFromName(uid)).link(uid, key, {
		refresh: tokens.refresh_token,
		access: tokens.access_token,
		expiresIn: tokens.expires_in,
	});
	const { redirectTo } = await oauth.completeAuthorization({
		request: original,
		userId: uid,
		metadata: {},
		scope: [SCOPE],
		props: { uid, key } satisfies Props,
	});
	log({ event: 'connected', client: original.clientId });
	headers.set('Location', redirectTo);
	return new Response(null, { status: 302, headers });
}

const defaultHandler = {
	async fetch(request: Request, env: EnvWithHelpers): Promise<Response> {
		const { pathname } = new URL(request.url);
		const m = request.method;
		const pages: Record<string, (s: Site) => string> = {
			'/': landingPage,
			'/docs': docsPage,
			'/privacy-policy': privacyPolicyPage,
			'/terms': termsPage,
		};
		if ((m === 'GET' || m === 'HEAD') && pages[pathname]) {
			return htmlResponse(pages[pathname](site(env)), 200, new Headers({ 'Cache-Control': 'public, max-age=300' }));
		}
		if ((m === 'GET' || m === 'HEAD') && (pathname === '/logo.svg' || pathname === '/favicon.svg')) {
			return new Response(LOGO_SVG, {
				headers: { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=86400', 'X-Content-Type-Options': 'nosniff' },
			});
		}
		if (m === 'GET' && pathname === '/favicon.ico') return Response.redirect(env.PUBLIC_ORIGIN + '/favicon.svg', 301);
		const moved: Record<string, string> = { '/privacy': '/privacy-policy', '/docs/': '/docs', '/terms-of-use': '/terms', '/support': '/docs#support' };
		if (m === 'GET' && moved[pathname]) return Response.redirect(env.PUBLIC_ORIGIN + moved[pathname], 301);
		if (m === 'GET' && pathname === '/authorize') return showConsent(request, env);
		if (m === 'POST' && pathname === '/authorize') return decideConsent(request, env);
		if (m === 'GET' && pathname === '/callback') return krogerCallback(request, env);
		const text: Record<string, [string, (s: Site) => string]> = {
			'/robots.txt': ['text/plain; charset=utf-8', robotsTxt],
			'/llms.txt': ['text/plain; charset=utf-8', llmsTxt],
			'/sitemap.xml': ['application/xml; charset=utf-8', sitemapXml],
		};
		if ((m === 'GET' || m === 'HEAD') && text[pathname]) {
			const [type, render] = text[pathname];
			return new Response(render(site(env)), { headers: { 'Content-Type': type, 'Cache-Control': 'public, max-age=3600' } });
		}
		if ((m === 'GET' || m === 'HEAD') && pathname === '/og.png') {
			return new Response(OG_PNG, {
				headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400', 'X-Content-Type-Options': 'nosniff' },
			});
		}
		return new Response('Not found\n', { status: 404, headers: { 'Content-Type': 'text/plain' } });
	},
};

const apiHandler = {
	async fetch(request: Request, env: EnvWithHelpers, ctx: ExecutionContext & { props: Props; auth?: { scope: string[] } }) {
		if (!ctx.auth?.scope?.includes(SCOPE)) return new Response('Forbidden', { status: 403 });
		const props = ctx.props;
		if (env.MCP_RATE) {
			const { success } = await env.MCP_RATE.limit({ key: props.uid });
			if (!success) return new Response('Too many requests', { status: 429, headers: { 'Retry-After': '60' } });
		}
		const revokeGrants = async () => {
			const { items } = await env.OAUTH_PROVIDER.listUserGrants(props.uid);
			await Promise.all(items.map((g) => env.OAUTH_PROVIDER.revokeGrant(g.id, props.uid)));
			log({ event: 'grants_revoked', count: items.length });
		};
		const handler = createMcpHandler(() => buildServer(env, props, revokeGrants), {
			route: '/mcp',
			allowedHostnames: [new URL(env.PUBLIC_ORIGIN).hostname],
		});
		return handler(request, env, ctx);
	},
};

let cached: { origin: string; provider: OAuthProvider<Env> } | undefined;
function provider(env: Env): OAuthProvider<Env> {
	if (cached?.origin === env.PUBLIC_ORIGIN) return cached.provider;
	const p = new OAuthProvider<Env>({
		apiRoute: '/mcp',
		apiHandler: apiHandler as any,
		defaultHandler: defaultHandler as any,
		authorizeEndpoint: '/authorize',
		tokenEndpoint: '/oauth/token',
		clientRegistrationEndpoint: '/oauth/register',
		clientIdMetadataDocumentEnabled: true,
		scopesSupported: [SCOPE],
		requiredScopes: [SCOPE],
		resourceMetadata: {
			resource: `${env.PUBLIC_ORIGIN}/mcp`,
			authorization_servers: [env.PUBLIC_ORIGIN],
			resource_name: env.SERVICE_NAME,
		},
		// Long-ish access tokens keep KV writes (1,000 a day on the free tier) low; revoking the
		// grant still cuts access at once. The grant lives while it's used, like the Kroger token.
		accessTokenTTL: 12 * 3600,
		refreshTokenTTL: 90 * 86400,
		refreshTokenIdleTTL: 90 * 86400,
	});
	cached = { origin: env.PUBLIC_ORIGIN, provider: p };
	return p;
}

const LIMITED = new Set(['/authorize', '/callback', '/oauth/register', '/oauth/token']);

export default {
	async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		const { pathname } = new URL(request.url);
		// Sign-in and registration endpoints write to KV, so cap them per client IP.
		if (env.AUTH_RATE && LIMITED.has(pathname)) {
			const ip = request.headers.get('cf-connecting-ip') ?? 'unknown';
			const { success } = await env.AUTH_RATE.limit({ key: ip });
			if (!success) return new Response('Too many requests', { status: 429, headers: { 'Retry-After': '60' } });
		}
		return provider(env).fetch(request, env, ctx);
	},
} satisfies ExportedHandler<Env>;
