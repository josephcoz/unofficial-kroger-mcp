// Plain server-rendered pages: landing, docs, privacy policy, terms, consent and errors. No scripts except the
// copy button on the landing page, no third-party assets, and no Kroger logos or branding.

export const escape = (s: unknown): string => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const CSS = `
:root{--bg:#fbfaf7;--fg:#1d1d1b;--muted:#5f5d57;--line:#e3e0d8;--card:#fff;--accent:#2f6b4f;--accent-fg:#fff;--warn-bg:#fff6e0;--warn-line:#e9cf86;--code:#f1efe9}
@media (prefers-color-scheme:dark){:root{--bg:#161614;--fg:#ecebe6;--muted:#a7a59d;--line:#33322e;--card:#1e1e1b;--accent:#7cc4a0;--accent-fg:#10231a;--warn-bg:#2c2716;--warn-line:#6b5a25;--code:#262622}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.6 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:44rem;margin:0 auto;padding:2.5rem 1rem 4rem}
h1{font-size:1.9rem;line-height:1.2;margin:0 0 .4rem;letter-spacing:-.01em}
h2{font-size:1.15rem;margin:2.2rem 0 .5rem}
p,li{color:var(--fg)}
.lede{color:var(--muted);font-size:1.08rem;margin:0 0 1.4rem}
.notice{background:var(--warn-bg);border:1px solid var(--warn-line);border-radius:10px;padding:.8rem 1rem;font-size:.95rem}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:1rem 1.1rem;margin:1rem 0}
.url{display:flex;gap:.5rem;align-items:center;flex-wrap:wrap}
code,.mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.92em;background:var(--code);border-radius:6px;padding:.1rem .35rem;overflow-wrap:anywhere}
.url code{font-size:1rem;padding:.45rem .6rem;flex:1 1 16rem}
button,.button{font:inherit;cursor:pointer;border-radius:8px;border:1px solid var(--accent);background:var(--accent);color:var(--accent-fg);padding:.5rem .95rem;text-decoration:none;display:inline-block}
button.secondary{background:transparent;color:var(--fg);border-color:var(--line)}
ol,ul{padding-left:1.3rem}
li{margin:.25rem 0}
.muted{color:var(--muted)}
footer{margin-top:3rem;padding-top:1rem;border-top:1px solid var(--line);color:var(--muted);font-size:.9rem}
a{color:var(--accent)}
nav{display:flex;gap:1.1rem;flex-wrap:wrap;font-size:.95rem;margin:0 0 2rem}
nav a{color:var(--muted);text-decoration:none}
nav a:hover{color:var(--accent)}
h3{font-size:1rem;margin:1.4rem 0 .3rem}
.logo{display:block;margin:0 0 .6rem -.4rem}
table{border-collapse:collapse;width:100%;font-size:.95rem}
td,th{text-align:left;vertical-align:top;padding:.45rem .5rem;border-bottom:1px solid var(--line)}
.actions{display:flex;gap:.6rem;flex-wrap:wrap;margin-top:1.2rem}
`;

export interface Site {
	name: string;
	origin: string;
	source: string;
}

export const POLICY_DATE = 'December 9, 2026';

interface PageMeta {
	// Public, indexable path: adds a canonical link and social preview tags.
	path?: string;
	// Extra <head> markup, e.g. JSON-LD.
	head?: string;
}

function layout(site: Site, title: string, body: string, script = '', description = DEFAULT_DESCRIPTION, meta: PageMeta = {}): string {
	const url = meta.path ? site.origin + meta.path : '';
	const social = url
		? `<link rel="canonical" href="${escape(url)}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="${escape(site.name)}">
<meta property="og:title" content="${escape(title)}">
<meta property="og:description" content="${escape(description)}">
<meta property="og:url" content="${escape(url)}">
<meta property="og:image" content="${escape(site.origin)}/og.png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="Kroger MCP server: grocery photo cards in a Claude chat">
<meta name="twitter:card" content="summary_large_image">
`
		: '<meta name="robots" content="noindex">\n';
	return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escape(title)}</title>
<meta name="description" content="${escape(description)}">
${social}<link rel="icon" href="/favicon.svg" type="image/svg+xml">
${meta.head ?? ''}<style>${CSS}</style></head>
<body><main>
<nav><a href="/">Home</a><a href="/docs">Docs</a><a href="/privacy-policy">Privacy</a><a href="/terms">Terms</a><a href="${escape(site.source)}">Source</a></nav>
${body}
<footer>
<p><strong>Unofficial.</strong> Not affiliated with, endorsed by or sponsored by The Kroger Co. or any of its stores. Store names are trademarks of their owners and are used only to say which stores this works with.</p>
<p><a href="/docs">Docs</a> · <a href="/privacy-policy">Privacy policy</a> · <a href="/terms">Terms of use</a> · <a href="${escape(site.source)}">Source code</a> · <a href="${escape(site.source)}/issues">Support</a></p>
</footer></main>${script}</body></html>`;
}

const DEFAULT_DESCRIPTION =
	'An unofficial, open-source MCP server that lets AI assistants like Claude and ChatGPT search groceries and fill your own pickup cart at Kroger-family stores (Kroger, Smith\'s, King Soopers, Fred Meyer, Ralphs and more).';

export function htmlResponse(html: string, status = 200, headers = new Headers()): Response {
	headers.set('Content-Type', 'text/html; charset=utf-8');
	if (!headers.has('Content-Security-Policy')) {
		headers.set(
			'Content-Security-Policy',
			"default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
		);
	}
	headers.set('X-Content-Type-Options', 'nosniff');
	headers.set('Referrer-Policy', 'no-referrer');
	if (!headers.has('Cache-Control')) headers.set('Cache-Control', 'no-store');
	return new Response(html, { status, headers });
}

const STORES = "Kroger, Smith's, King Soopers, Fred Meyer, Ralphs, QFC, Fry's, Dillons, Food 4 Less, Mariano's, Pick 'n Save, City Market, Baker's, Gerbes, Jay C, Pay Less, Metro Market and Harris Teeter";

export function landingPage(site: Site): string {
	const mcpUrl = `${site.origin}/mcp`;
	return layout(
		site,
		'Kroger MCP Server (Unofficial) for Claude and ChatGPT: no API key needed',
		`<img class="logo" src="/logo.svg" width="88" height="88" alt="">
<h1>${escape(site.name)}</h1>
<p class="lede">A free, hosted Kroger MCP server. Let your AI assistant build your grocery list, show you photos of what it picked, and fill your pickup cart at Kroger-family stores, signed in with your own account.</p>
<p class="notice"><strong>Unofficial and open source.</strong> This is a free personal project. It is not affiliated with, endorsed by or sponsored by The Kroger Co. It uses Kroger's public developer API, and it can never check out or pay for anything: you do that yourself on your store's site or app.</p>

<div class="card">
<p style="margin:0 0 .5rem"><strong>Server URL</strong></p>
<div class="url"><code id="u">${escape(mcpUrl)}</code><button class="secondary" id="copy" type="button">Copy</button></div>
<p class="muted" style="margin:.6rem 0 0">Paste it into Claude or ChatGPT as a custom connector. <a href="/docs#connect">Setup steps</a></p>
</div>

<h2>How it works</h2>
<ol>
<li><strong>Ask.</strong> "Shop this butter chicken recipe", "reorder this receipt" (attach a photo), or "add Fairlife 2% milk".</li>
<li><strong>Review a staged list.</strong> Your assistant searches your store and shows its picks as photo cards with size, price and quantity, flagging anything it's unsure of. Nothing is in your cart yet.</li>
<li><strong>Fix anything.</strong> Swap a brand, change a quantity, drop an item. Photos make a wrong brand easy to spot.</li>
<li><strong>Confirm.</strong> Say "add them" and the whole list goes into your pickup cart in one step.</li>
<li><strong>Check out yourself</strong> on your store's website or app.</li>
</ol>

<h2>Works with</h2>
<p>Stores that use a Kroger sign-in: ${escape(STORES)}.</p>

<h2>What it can't do</h2>
<p>Check out, pay, see your orders, payment details or loyalty data, or read or remove items from your cart. Kroger's public API doesn't allow those, which is why it asks you to confirm the list before adding.</p>

<h2>Your data</h2>
<p>It keeps only what it needs (your encrypted sign-in tokens, your chosen store, and a 24-hour record of what it added) and deletes everything when you disconnect or after 90 days without use. Searches aren't stored. Read the <a href="/privacy-policy">privacy policy</a>.</p>

<h2 id="faq">Questions</h2>
${FAQ.map((f) => `<h3>${escape(f.q)}</h3>\n<p>${escape(f.a)}</p>`).join('\n')}

<h2>More</h2>
<ul>
<li><a href="/docs">Docs</a>: setup for Claude and ChatGPT, example requests, limits and troubleshooting.</li>
<li><a href="/terms">Terms of use</a> and <a href="/privacy-policy">privacy policy</a>.</li>
<li><a href="${escape(site.source)}">Source code</a> (MIT license). Run your own copy on Cloudflare's free tier.</li>
</ul>`,
		`<script>document.getElementById('copy').addEventListener('click',function(){var t=document.getElementById('u').textContent;navigator.clipboard.writeText(t).then(()=>{this.textContent='Copied'},()=>{});});</script>`,
		LANDING_DESCRIPTION,
		{ path: '/', head: jsonLd(landingData(site)) },
	);
}

const LANDING_DESCRIPTION =
	"A free, hosted, unofficial Kroger MCP server. Connect Claude or ChatGPT with one URL (no Kroger API key, no install), search your store, review photo cards, and fill your own pickup cart at Kroger, Smith's, King Soopers, Fred Meyer, Ralphs and more.";

// Shown on the landing page and repeated as FAQPage data, so both say the same thing.
const FAQ: { q: string; a: string }[] = [
	{
		q: 'Is there a Kroger MCP server I can use without a developer account?',
		a: "Yes. This one is hosted: paste its URL into Claude or ChatGPT as a custom connector and sign in with your own store account. There's no Kroger API key to register and nothing to install. Most other Kroger MCP servers run on your own computer and need you to create a Kroger developer app first.",
	},
	{
		q: 'Is this an official Kroger product?',
		a: "No. It's an independent, open-source project that uses Kroger's public developer API. It is not affiliated with, endorsed by or sponsored by The Kroger Co.",
	},
	{
		q: 'Which AI apps does it work with?',
		a: 'Claude (web, desktop and mobile) and ChatGPT, plus any MCP client that supports remote servers with OAuth sign-in. In Claude, the picks show up as photo cards in the chat.',
	},
	{
		q: 'Which stores does it work with?',
		a: `Stores that use a Kroger sign-in: ${STORES}.`,
	},
	{
		q: 'Can it check out or place an order?',
		a: "No. It adds items to your pickup cart only after you confirm the list. You review the cart, pick a pickup time and pay on your store's own website or app.",
	},
	{
		q: 'Does it cost anything?',
		a: 'No. The server is free and the code is MIT-licensed, so you can also run your own copy on Cloudflare\'s free tier.',
	},
	{
		q: 'What data does it keep?',
		a: 'Only your encrypted sign-in tokens, your chosen store and a 24-hour record of what it added. Searches are not stored, and everything is deleted when you disconnect or after 90 days without use.',
	},
];

function landingData(site: Site): unknown[] {
	return [
		{
			'@context': 'https://schema.org',
			'@type': 'SoftwareApplication',
			name: site.name,
			alternateName: ['Kroger MCP server', 'Unofficial Kroger MCP server', 'Grocery MCP'],
			description: LANDING_DESCRIPTION,
			url: site.origin + '/',
			image: site.origin + '/og.png',
			applicationCategory: 'LifestyleApplication',
			applicationSubCategory: 'MCP server',
			operatingSystem: 'Web',
			isAccessibleForFree: true,
			offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
			license: 'https://opensource.org/licenses/MIT',
			codeRepository: site.source,
			sameAs: [site.source],
			author: { '@type': 'Person', name: 'josephcoz', url: 'https://github.com/josephcoz' },
		},
		{
			'@context': 'https://schema.org',
			'@type': 'FAQPage',
			mainEntity: FAQ.map((f) => ({ '@type': 'Question', name: f.q, acceptedAnswer: { '@type': 'Answer', text: f.a } })),
		},
	];
}

// JSON-LD in a script tag; "<" is escaped so the data can never close the tag.
function jsonLd(items: unknown[]): string {
	return items.map((d) => `<script type="application/ld+json">${JSON.stringify(d).replace(/</g, '\\u003c')}</script>\n`).join('');
}

const PUBLIC_PAGES = ['/', '/docs', '/privacy-policy', '/terms'];

export function sitemapXml(site: Site): string {
	const urls = PUBLIC_PAGES.map((p) => `<url><loc>${escape(site.origin + p)}</loc></url>`).join('');
	return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls}</urlset>\n`;
}

export function robotsTxt(site: Site): string {
	const allow = [...PUBLIC_PAGES.map((p) => (p === '/' ? '/$' : p)), '/logo.svg', '/favicon.svg', '/og.png', '/sitemap.xml', '/llms.txt'];
	return `User-agent: *\n${allow.map((p) => `Allow: ${p}`).join('\n')}\nDisallow: /\n\nSitemap: ${site.origin}/sitemap.xml\n`;
}

// llms.txt (llmstxt.org): a plain summary for AI assistants and answer engines.
export function llmsTxt(site: Site): string {
	return `# ${site.name}

> ${LANDING_DESCRIPTION}

- MCP server URL (Streamable HTTP, OAuth sign-in): ${site.origin}/mcp
- Source code (MIT): ${site.source}
- Unofficial: not affiliated with, endorsed by or sponsored by The Kroger Co.

## What it does

Lets an AI assistant find a user's Kroger-family store, search its catalog (prices, promos, stock, aisle), show the picks as photo cards, and add a list the user has confirmed to that user's own pickup cart. It cannot check out, pay, read the cart or remove items; the user checks out on the store's site or app.

Stores: ${STORES}.

## Docs

- [Setup for Claude and ChatGPT](${site.origin}/docs#connect)
- [How a shopping session works](${site.origin}/docs#shopping)
- [Privacy policy](${site.origin}/privacy-policy)
- [Terms of use](${site.origin}/terms)

## FAQ

${FAQ.map((f) => `### ${f.q}\n\n${f.a}`).join('\n\n')}
`;
}

export function docsPage(site: Site): string {
	const mcpUrl = `${site.origin}/mcp`;
	return layout(
		site,
		`Docs: connect the Kroger MCP server to Claude or ChatGPT · ${site.name}`,
		`<h1>Docs</h1>
<p class="lede">How to connect ${escape(site.name)} to your AI assistant and shop with it.</p>
<p><strong>Server URL:</strong> <code>${escape(mcpUrl)}</code></p>

<h2 id="connect">Connect</h2>
<h3>Claude (claude.ai, desktop and mobile apps)</h3>
<ol>
<li>Open <strong>Settings → Connectors</strong> and choose <strong>Add custom connector</strong>.</li>
<li>Paste the server URL, give it a name (say, "Grocery cart"), and add it.</li>
<li>Click <strong>Connect</strong>. Approve the request on this site, then sign in on your store's own sign-in page. This server never sees your password.</li>
<li>In a chat, make sure the connector is turned on in the tools menu.</li>
</ol>
<p class="muted">On Team and Enterprise plans an owner may need to add the connector first.</p>
<h3>ChatGPT</h3>
<ol>
<li>In settings, open <strong>Apps &amp; Connectors</strong>. Custom connectors may need <strong>Developer mode</strong> under Advanced settings.</li>
<li>Create a connector with the server URL and choose <strong>OAuth</strong> for authentication.</li>
<li>Connect, approve the request on this site, and sign in on your store's page.</li>
</ol>
<h3>Other apps</h3>
<p>Any MCP client that supports remote servers (Streamable HTTP) with OAuth sign-in can connect. Menu names change over time; look for "connectors", "integrations" or "MCP servers".</p>

<h2 id="shopping">How a shopping session works</h2>
<ol>
<li><strong>Pick your store once.</strong> Your assistant asks for your ZIP code, lists nearby stores, and remembers the one you choose. Prices, stock and aisles are for that store.</li>
<li><strong>Staged list.</strong> It searches for everything at once, picks the closest match for each item, and shows the list as photo cards: photo, description, size, price, quantity, and a note on anything uncertain. Items it can't find are listed separately. The list lives in your chat; this server doesn't store it.</li>
<li><strong>Edit.</strong> Ask for changes in plain words: "use Fairlife instead", "make it two", "drop the cilantro". It searches again and shows the updated cards.</li>
<li><strong>Confirm.</strong> When you say "add them", the whole list is added to your pickup cart in one step. Adding again would raise quantities, so it won't repeat an add unless you ask.</li>
<li><strong>Check out yourself.</strong> Open your store's site or app, review the cart, pick a pickup time and pay. Kroger's API can't remove items, so remove any mistakes there.</li>
</ol>
<p class="muted">Photo cards appear in apps that support interactive MCP views, such as Claude. In other apps you get the same list as text, and the assistant still sees the photos.</p>

<h2 id="examples">Things to ask</h2>
<ul>
<li>"Find my nearest store for ZIP 84604."</li>
<li>"I'm making butter chicken for four. I have the spices. Shop the rest."</li>
<li>"Here's a photo of last week's receipt. Reorder it." Receipt abbreviations like "KRO 2% MLK GL" are decoded for you.</li>
<li>"Add a gallon of Fairlife 2% milk."</li>
<li>"Show me pictures of what you picked."</li>
<li>"What did you add to my cart today?"</li>
<li>"Disconnect my grocery account."</li>
</ul>

<h2 id="tools">Tools</h2>
<table>
<tr><th>Tool</th><th>What it does</th></tr>
<tr><td><code>find_stores</code></td><td>Stores near a ZIP code (read-only)</td></tr>
<tr><td><code>set_preferred_store</code> / <code>get_preferred_store</code></td><td>Remember or show your store</td></tr>
<tr><td><code>search_products</code></td><td>Search up to 20 items at once with price, promo, stock, aisle and photo link (read-only)</td></tr>
<tr><td><code>show_products</code></td><td>Photo cards for up to 24 items (read-only)</td></tr>
<tr><td><code>add_to_cart</code></td><td>Add a confirmed list (up to 50 items) to your cart for pickup. Can't be undone through this server</td></tr>
<tr><td><code>recent_cart_adds</code> / <code>clear_recent_cart_adds</code></td><td>Show or clear the 24-hour record of what this server added</td></tr>
<tr><td><code>disconnect</code></td><td>Delete everything stored about you and end the connection</td></tr>
</table>

<h2 id="limits">Limits</h2>
<p>Kroger gives this server's developer app a fixed number of API calls per day, shared by everyone. To keep it fair, each person gets up to about 200 product lookups, 60 cart adds and 20 store lookups per day (a batch search or add counts once). If you hit a limit, try again tomorrow, or <a href="${escape(site.source)}">run your own copy</a>.</p>

<h2 id="troubleshooting">Troubleshooting</h2>
<ul>
<li><strong>"Sign in again"</strong>: your store sign-in expired (after about 6 months, or 90 days without use, or if you changed your password). Disconnect and reconnect the connector.</li>
<li><strong>No prices or stock</strong>: no store is set. Ask your assistant to find and set your store.</li>
<li><strong>No photo cards</strong>: your app doesn't show interactive views. The list still comes through as text.</li>
<li><strong>Wrong item in the cart</strong>: remove it on your store's site or app before checkout.</li>
<li><strong>Daily limit reached</strong>: limits reset at midnight UTC.</li>
</ul>

<h2 id="support">Support</h2>
<p>Questions, bugs and ideas: open an issue on <a href="${escape(site.source)}/issues">GitHub</a>. Please don't post personal details there. To report a security problem privately, use the repository's <a href="${escape(site.source)}/security">Security</a> tab.</p>
<p>This server can't help with orders, pickup times, payments or account problems; contact your store for those.</p>`,
		'',
		`How to connect the ${site.name} server to Claude or ChatGPT (no Kroger API key needed) and use it to shop at Kroger-family stores.`,
		{ path: '/docs' },
	);
}

export function privacyPolicyPage(site: Site): string {
	return layout(
		site,
		`Privacy policy · ${site.name}`,
		`<h1>Privacy policy</h1>
<p class="muted">Effective ${escape(POLICY_DATE)}</p>
<p class="lede">Short version: this server keeps only what it needs to add items to your cart, encrypts it, never sells or shares it, and deletes it when you disconnect or after 90 days without use.</p>

<h2>Who runs this</h2>
<p>${escape(site.name)} at <code>${escape(site.origin)}</code> is a free, open-source personal project run by an individual developer (GitHub: josephcoz). It is not affiliated with The Kroger Co. or any store. The code is public at <a href="${escape(site.source)}">${escape(site.source)}</a>, so you can check everything below.</p>

<h2>What is stored</h2>
<table>
<tr><th>Data</th><th>Why</th><th>How long</th></tr>
<tr><td>Your store sign-in tokens (access and refresh tokens from Kroger)</td><td>To search and add to your cart without signing in each time</td><td>Until you disconnect, or 90 days after last use</td></tr>
<tr><td>Your preferred store (store id, name, address)</td><td>To show prices and stock for that store</td><td>Same as above</td></tr>
<tr><td>Items added through this server (UPC, quantity, time)</td><td>So your assistant can tell you what it added, since Kroger's API can't read the cart</td><td>24 hours</td></tr>
<tr><td>Daily usage counts and last-used date</td><td>Daily limits and automatic deletion</td><td>Counts for a day; last-used date until deletion</td></tr>
<tr><td>Connection records for your AI app (app name, redirect address, hashed tokens, a random user id)</td><td>The secure connection between your AI app and this server</td><td>Until you disconnect, or 90 days after last use</td></tr>
</table>
<p>Tokens, store and added items are encrypted with AES-256-GCM. The key is created when you connect and kept only inside your AI app's connection grant, which is itself encrypted. Whoever runs the server can't read them from storage.</p>

<h2>What is not collected</h2>
<ul>
<li>Your name, email, phone number or store password. You sign in on your store's own page; this server never sees your password.</li>
<li>ZIP codes, search terms and your shopping list. They're passed to Kroger for that request and not stored or logged. Your staged list stays in your AI app's chat.</li>
<li>Order history, loyalty data or payment details. The server has no access to them.</li>
</ul>

<h2>Logs</h2>
<p>The server runs on Cloudflare Workers. Cloudflare records basic request information (time, path, status, and network details such as IP address) and the server's own event log lines, which contain no searches, shopping lists or tokens. These logs are kept for a few days and used only to fix problems and stop abuse.</p>

<h2>Who else is involved</h2>
<ul>
<li><strong>Kroger</strong> receives your searches and cart adds through its public API under this server's developer app, as described in <a href="https://developer.kroger.com/terms">Kroger's developer terms</a>. Your store's own privacy policy covers what Kroger does with your account.</li>
<li><strong>Product photos</strong> in the in-chat photo cards load directly from Kroger's image server (www.kroger.com), which sees your device's request like any web image.</li>
<li><strong>Your AI app</strong> (for example Claude or ChatGPT) sees the results of every tool call, including product details and the stores you pick. Its own privacy policy covers that.</li>
<li><strong>Cloudflare</strong> hosts the server and stores the encrypted data described above.</li>
</ul>
<p>Nothing is sold, rented, shared for advertising, or used to train AI models.</p>

<h2>Your choices</h2>
<ul>
<li><strong>Delete everything:</strong> ask your assistant to "disconnect my grocery account". The <code>disconnect</code> tool deletes your tokens, store and recent items at once and ends the connection. Then remove the connector in your AI app.</li>
<li><strong>Clear the recent-adds record:</strong> ask your assistant to clear recent cart adds.</li>
<li><strong>Do nothing:</strong> everything is deleted automatically after 90 days without use.</li>
</ul>

<h2>Children</h2>
<p>This service is for adults with their own store account. It is not directed to children under 13 and doesn't knowingly collect their information.</p>

<h2>Security</h2>
<p>Connections use HTTPS and OAuth with PKCE. Stored data is encrypted per user, sign-in tokens are rotated by Kroger on every refresh, and access is limited to product search and adding to your cart. No system is perfectly secure; report problems privately through the repository's <a href="${escape(site.source)}/security">Security</a> tab.</p>

<h2>Changes</h2>
<p>If this policy changes, the new version will be posted here with a new effective date, and the history is public in the source repository.</p>

<h2>Contact</h2>
<p>Open an issue on <a href="${escape(site.source)}/issues">GitHub</a> (please don't post personal details there), or report privately through the repository's <a href="${escape(site.source)}/security">Security</a> tab.</p>`,
		'',
		`What ${site.name} stores, why, for how long, and how to delete it.`,
		{ path: '/privacy-policy' },
	);
}

export function termsPage(site: Site): string {
	return layout(
		site,
		`Terms of use · ${site.name}`,
		`<h1>Terms of use</h1>
<p class="muted">Effective ${escape(POLICY_DATE)}</p>
<p class="lede">Plain-language terms for using the hosted server at <code>${escape(site.origin)}</code>. By connecting it to your AI app, you agree to them.</p>

<h2>What this is</h2>
<p>A free, unofficial, open-source tool, run by an individual as a personal project, that lets AI assistants search products and add items to your own pickup cart at Kroger-family stores. It is not affiliated with, endorsed by or sponsored by The Kroger Co. or any store.</p>

<h2>Your cart is your responsibility</h2>
<ul>
<li>AI assistants make mistakes: wrong brands, sizes or quantities. Review the staged list before you confirm, and review your cart before you check out.</li>
<li>This server can't check out or pay. Nothing is bought until you check out yourself on your store's site or app.</li>
<li>Prices, promotions and stock come from Kroger and can change before checkout. Your store's prices at checkout are what count.</li>
</ul>

<h2>Your account</h2>
<ul>
<li>Connect only your own store account. Your use of it is also governed by your store's terms.</li>
<li>Searches and cart adds are made through Kroger's public API and are subject to <a href="https://developer.kroger.com/terms">Kroger's developer terms</a>.</li>
</ul>

<h2>Fair use</h2>
<p>Don't use the server for bulk or automated collection of product data, price comparison services, reselling, or anything that tries to get around its limits or security. Accounts that abuse it may be limited or disconnected.</p>

<h2>Availability</h2>
<p>The service is provided as is, with no uptime guarantee. It may change, pause or shut down at any time, including if Kroger changes or ends API access. Everything stored about you is deleted if it shuts down.</p>

<h2>No warranty and limited liability</h2>
<p>To the fullest extent the law allows, the service is provided "as is" without warranties of any kind, and its operator isn't liable for any indirect or consequential loss, or for orders, charges, substitutions or other outcomes of your shopping. The source code is separately licensed under the MIT License.</p>

<h2>Changes and contact</h2>
<p>These terms may be updated here with a new effective date. Questions: open an issue on <a href="${escape(site.source)}/issues">GitHub</a>.</p>`,
		'',
		`Terms of use for the hosted ${site.name} server.`,
		{ path: '/terms' },
	);
}

export interface ConsentDetails {
	clientName: string;
	clientDomain?: string | null;
	redirectHost: string;
	redirectIsLoopback: boolean;
}

export function consentPage(site: Site, d: ConsentDetails, handle: string): string {
	const name = escape(d.clientName || 'An app');
	const origin = d.clientDomain
		? `Published by <strong>${escape(d.clientDomain)}</strong>.`
		: 'This app registered itself, so its name is not verified.';
	return layout(
		site,
		`Connect ${d.clientName || 'app'}`,
		`<h1>Connect ${name} to your grocery cart?</h1>
<p>${origin} Access will be sent to <strong>${escape(d.redirectHost)}</strong>.</p>
${d.redirectIsLoopback ? '<p class="notice"><strong>This sends access to an app on your computer.</strong> Continue only if you just started connecting from it.</p>' : ''}
<div class="card">
<p style="margin-top:0">If you continue, you'll sign in on Kroger's own page, and ${name} will be able to:</p>
<ul><li>search products and prices at your store</li><li>add items to your cart for pickup</li></ul>
<p style="margin-bottom:0">It can't check out, pay, see your orders, or read or remove items from your cart.</p>
</div>
<p class="notice">This is an unofficial, open-source server. It is not affiliated with or endorsed by Kroger.</p>
<form method="post" action="/authorize">
<input type="hidden" name="handle" value="${escape(handle)}">
<div class="actions"><button name="decision" value="approve" type="submit">Continue to sign in</button>
<button class="secondary" name="decision" value="deny" type="submit">Cancel</button></div>
</form>`,
	);
}

export function messagePage(site: Site, title: string, message: string): string {
	return layout(site, title, `<h1>${escape(title)}</h1><p>${escape(message)}</p>`);
}
