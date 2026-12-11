<img src="assets/logo.svg" width="96" alt="">

# unofficial-kroger-mcp

**A free, hosted Kroger MCP server: no Kroger API key, no install.** Connect at `https://grocery-mcp.josephcoz.com/mcp` ([setup for Claude and ChatGPT](https://grocery-mcp.josephcoz.com/docs#connect)).

Clients that only run local (stdio) servers can use a one-line bridge instead: `npx -y unofficial-kroger-mcp` ([npm](packages/npm)) or `uvx unofficial-kroger-mcp` ([PyPI](packages/pypi), no Node needed). Either opens your browser to sign in the first time.

A hosted, multi-user [MCP](https://modelcontextprotocol.io) server that lets an AI assistant search groceries and add them to **your own** pickup cart at Kroger-family stores (Kroger, Smith's, King Soopers, Fred Meyer, Ralphs, QFC, Fry's, Harris Teeter and others).

Paste one URL into Claude, ChatGPT or any MCP client that supports remote servers, sign in with your store account, and ask for what you need. It never checks out; Kroger's public API can't.

> **Unofficial.** This project is not affiliated with, endorsed by or sponsored by The Kroger Co. or any of its stores. Store names are trademarks of their owners. It uses Kroger's public developer API under [Kroger's developer terms](https://developer.kroger.com/terms).

## Try it on Glama

[![josephcoz/unofficial-kroger-mcp MCP server](https://glama.ai/mcp/servers/josephcoz/unofficial-kroger-mcp/badges/card.svg)](https://glama.ai/mcp/servers/josephcoz/unofficial-kroger-mcp)

The [Glama listing](https://glama.ai/mcp/servers/josephcoz/unofficial-kroger-mcp) lets you browse the tools, check the server's quality score and try it in the [MCP Inspector](https://glama.ai/mcp/inspector) before connecting it to your assistant.

## Tools

| Tool | What it does | Kroger calls |
|---|---|---|
| `find_stores` | Stores near a ZIP code (optional radius and chain filter) | 1 location |
| `set_preferred_store` / `get_preferred_store` | Remember the store used for prices, stock and aisles | 1 location / none |
| `search_products` | Up to 20 search terms in one call (a list, recipe or receipt). Each result has UPC, description, brand, size, regular and promo price, stock level, pickup/delivery flags and aisle | 1 product per term |
| `add_to_cart` | Up to 50 UPCs with quantities, added for **PICKUP** | 1 cart |
| `show_products` | Photo cards for up to 24 items (photo, description, size, price, quantity, a short note). Hosts that support [MCP Apps](https://modelcontextprotocol.io/extensions/apps) show them in the chat; the model gets small copies of the photos either way | 1 product |
| `recent_cart_adds` / `clear_recent_cart_adds` | What this server added in the last 24 h (the API can't read the cart) | 0–1 product |
| `disconnect` | Delete everything stored for the user and revoke the connection | none |

**Staged list, then one add.** Kroger's public API can add to a cart but not remove from it, so the server has the model keep a staged list in the conversation (the server stores no list). The model searches, shows the matches as a table the user can edit (swap brands, change quantities, look at photos with `show_products`), and calls `add_to_cart` once, with `user_confirmed: true`, after the user approves. The instructions also cover expanding receipt abbreviations ("KRO 2% MLK GL") into plain search terms, quoting descriptions and prices as returned, and telling the user to check out on the store's own site.

## Architecture

```
 MCP client (Claude, ChatGPT, …)
   │  OAuth 2.1: discovery → dynamic registration (or CIMD) → /authorize → token
   ▼
 Cloudflare Worker ── workers-oauth-provider ── KV (clients, grants, hashed tokens)
   │   /authorize  consent page (client name + redirect host, can't be framed or forged)
   │   ──▶ Kroger sign-in (authorization code, scopes: product.compact cart.basic:write)
   │   /callback   exchange code → new random user id + AES key → KrogerUser DO
   │   /mcp        Streamable HTTP, stateless (agents `createMcpHandler` + MCP SDK v2)
   ▼
 KrogerUser Durable Object (one per user)        AppBudget Durable Object (one)
   Kroger tokens, preferred store, recent adds     per-day counters that keep the whole app
   AES-256-GCM, key only in the user's grant       under Kroger's per-app limits
   refreshes serialized (single-use tokens)
```

Notes on the design:

- **The server is its own OAuth authorization server.** MCP clients register themselves (RFC 7591 DCR, or a Client ID Metadata Document), so a user only pastes a URL. Kroger is the upstream sign-in, through one Kroger developer app.
- **Consent before the Kroger redirect.** With open registration, any app can start a sign-in, so the consent page shows the client's name and where tokens go, and the `state` sent to Kroger is bound to the browser that approved it ([confused deputy](https://modelcontextprotocol.io/docs/2026-07-28/tutorials/security/security_best_practices#confused-deputy-problem)).
- **Kroger tokens are encrypted with a key the server doesn't keep.** At sign-in the Worker makes a random user id and a 256-bit key. The key goes only into the OAuth grant's `props`, which workers-oauth-provider encrypts with a key derived from the client's own token. The Durable Object stores only ciphertext.
- **Single-use refresh tokens.** Kroger rotates the refresh token on every use and rejects the old one immediately. All of a user's refreshes go through their Durable Object, concurrent callers share one in-flight refresh, and the new refresh token is saved before the access token is used. If Kroger rejects it for good, the server revokes the MCP grant so the client prompts the user to sign in again.
- **Minimal data.** No name, email, password, ZIP codes or search terms are stored or logged. Recent adds expire after 24 hours, and a user idle for 90 days is deleted by a Durable Object alarm.
- **No anonymous use.** Every tool needs a signed-in user, so the server is a consumer app rather than an open proxy for Kroger's API.

## Limits

- **Kroger, per developer app per day** (from Kroger's FAQ, shared by every user): Products 10,000 · Cart 5,000 · Locations 1,600 per endpoint. The defaults in `wrangler.jsonc` stop slightly below these and give each user a daily share (200 product, 60 cart, 20 location calls). Going beyond Kroger's limits needs Kroger's approval.
- **Cloudflare free tier:** KV allows 1,000 writes a day, and each sign-in or token refresh writes a few records. Access tokens last 12 hours to keep refreshes rare, but a free deployment comfortably serves tens of daily users, not thousands. Workers Paid lifts this.
- **Kroger's API itself:** the cart can't be read, cleared or checked out; adds go to the cart of the signed-in account, and pickup happens at the store chosen on that account. Prices, stock and aisles appear only when a store is given.

## Kroger's rules, and how this server follows them

From the [terms](https://developer.kroger.com/terms), [acceptable use](https://developer.kroger.com/documentation/public/getting-started/acceptable-use) and [branding guidelines](https://developer.kroger.com/documentation/public/getting-started/branding):

- Items are added only when the user asks; tool descriptions tell the model to confirm ambiguous matches.
- Product and store data are shown as returned (no shortened descriptions or changed prices), not cached, and not compared with other retailers.
- Cart display data is temporary (24 h). Customer location data (ZIP codes) isn't stored.
- No Kroger logos; the Kroger app name must not contain "Kroger"; no claim of partnership or endorsement.
- Developer credentials aren't in this repository; they're Worker secrets.
- The hosted site serves a landing page at `/`, docs at `/docs`, a privacy policy at `/privacy-policy` and terms of use at `/terms` (all in `src/pages.ts`). If you run your own copy, edit the privacy policy and terms: they name the operator of the hosted server.

## Self-hosting

You need a Cloudflare account (free) with a domain, Node 22+, and a Kroger developer account (free).

1. **Register a Kroger app** at [developer.kroger.com](https://developer.kroger.com): create an app on the **Production** environment with the **Products**, **Cart** and **Locations** public APIs. Don't put "Kroger" in its name. Add redirect URIs `https://YOUR-HOST/callback` and, for local testing, `http://localhost:8787/callback`. Note the client id and secret.
2. **Install:** `npm install`
3. **Configure** `wrangler.jsonc`: set `routes` and `PUBLIC_ORIGIN` to your host, and `SOURCE_URL` to your fork. Create the KV namespace and paste its id:
   ```sh
   npx wrangler kv namespace create OAUTH_KV
   ```
4. **Secrets:**
   ```sh
   npx wrangler secret put KROGER_CLIENT_ID
   npx wrangler secret put KROGER_CLIENT_SECRET
   ```
5. **Deploy:** `npx wrangler deploy`, then open `https://YOUR-HOST/`.

### Local development

```sh
cp .dev.vars.example .dev.vars   # fill in your Kroger client id and secret
npm run dev                      # http://localhost:8787
npx @modelcontextprotocol/inspector   # connect to http://localhost:8787/mcp (Streamable HTTP)
```

On macOS you can keep the credentials in the keychain instead of `.dev.vars`: `scripts/dev-keychain.sh` reads them into the environment and starts `wrangler dev` (port 8000 by default; see the script for item names).

Claude's "Add custom connector" connects from Anthropic's cloud, so it can't reach `localhost`. To try a local server in Claude Desktop, bridge it over stdio with [`mcp-remote`](https://www.npmjs.com/package/mcp-remote) in `claude_desktop_config.json`:

```json
"mcpServers": {
  "grocery-cart-local": { "command": "npx", "args": ["-y", "mcp-remote", "http://localhost:8000/mcp"] }
}
```

`npm test` runs an end-to-end test against a mock Kroger API (`test/mock-kroger.mjs`): discovery, registration, consent, Kroger sign-in, every tool, concurrent refreshes, daily limits, expired sign-ins and disconnect. It needs no Kroger account.

## Prior art

[CupOfOwls/kroger-mcp](https://github.com/CupOfOwls/kroger-mcp) is a local, single-user Python server where each user brings their own Kroger developer keys. This project is a separate implementation aimed at hosted, multi-user use with ordinary OAuth sign-in.

## License

MIT
