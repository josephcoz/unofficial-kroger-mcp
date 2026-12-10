// Durable Objects.
//
// KrogerUser: one per connected user (named by a random id made at sign-in). It keeps that user's
// Kroger tokens, preferred store and a 24-hour list of items added through this server, each
// sealed with AES-GCM under a key that only the user's OAuth grant holds. Kroger refresh tokens
// are single-use and rotate on every refresh, so refreshes run one at a time here and the new
// refresh token is saved before the access token is handed out.
//
// AppBudget: a single object that counts calls per UTC day so the whole app stays under
// Kroger's per-app limits, which every user shares.

import { DurableObject } from 'cloudflare:workers';
import { open, seal, type Sealed } from './crypto';
import { tokenRequest, type KrogerEnv, type Store, type CartLine } from './kroger';

export type Kind = 'product' | 'cart' | 'location';

const DAY_MS = 86_400_000;
const IDLE_PURGE_MS = 90 * DAY_MS; // forget a user after 90 days without use
const ADDS_TTL_MS = DAY_MS; // Kroger: cart display data must be temporary
const MAX_ADDS = 200;

const utcDay = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);

interface Tokens {
	refresh: string;
	access: string | null;
	accessExp: number;
}

export interface RecentAdd extends CartLine {
	at: string; // ISO time
}

export type TokenResult = { ok: true; token: string } | { ok: false; error: 'not_connected' | 'reauth_required' | 'kroger_unavailable' };

export interface Env extends KrogerEnv {
	OAUTH_KV: KVNamespace;
	USERS: DurableObjectNamespace<KrogerUser>;
	BUDGET: DurableObjectNamespace<AppBudget>;
	MCP_RATE?: RateLimit;
	AUTH_RATE?: RateLimit;
	SERVICE_NAME: string;
	SOURCE_URL: string;
	APP_PRODUCT_CALLS_PER_DAY: string;
	APP_CART_CALLS_PER_DAY: string;
	APP_LOCATION_CALLS_PER_DAY: string;
	USER_PRODUCT_CALLS_PER_DAY: string;
	USER_CART_CALLS_PER_DAY: string;
	USER_LOCATION_CALLS_PER_DAY: string;
}

export class KrogerUser extends DurableObject<Env> {
	private inflight: Promise<TokenResult> | null = null;

	private async uid(): Promise<string | undefined> {
		return this.ctx.storage.get<string>('uid');
	}

	private async read<T>(key: string, name: string): Promise<T | undefined> {
		const sealed = await this.ctx.storage.get<Sealed>(name);
		if (!sealed) return undefined;
		return open<T>(key, sealed, `${await this.uid()}:${name}`);
	}

	private async write(key: string, name: string, value: unknown): Promise<void> {
		await this.ctx.storage.put(name, await seal(key, value, `${await this.uid()}:${name}`));
	}

	/** Called once, from the Kroger sign-in callback. */
	async link(uid: string, key: string, t: { refresh: string; access: string; expiresIn: number }): Promise<void> {
		await this.ctx.storage.deleteAll();
		await this.ctx.storage.put('uid', uid);
		await this.write(key, 'tokens', { refresh: t.refresh, access: t.access, accessExp: Date.now() + t.expiresIn * 1000 } satisfies Tokens);
		await this.touch(true);
	}

	/** Push the idle-purge alarm out, at most one write a day. */
	private async touch(force = false): Promise<void> {
		const today = utcDay();
		if (!force && (await this.ctx.storage.get('seen')) === today) return;
		await this.ctx.storage.put('seen', today);
		await this.ctx.storage.put('lastUsed', Date.now());
		await this.scheduleAlarm();
	}

	private async scheduleAlarm(): Promise<void> {
		const lastUsed = (await this.ctx.storage.get<number>('lastUsed')) ?? Date.now();
		let at = lastUsed + IDLE_PURGE_MS;
		const addsAt = await this.ctx.storage.get<number>('addsExpire');
		if (addsAt && addsAt < at) at = addsAt;
		await this.ctx.storage.setAlarm(at);
	}

	async alarm(): Promise<void> {
		const lastUsed = (await this.ctx.storage.get<number>('lastUsed')) ?? 0;
		if (Date.now() - lastUsed >= IDLE_PURGE_MS) {
			await this.forget();
			return;
		}
		const addsAt = await this.ctx.storage.get<number>('addsExpire');
		if (addsAt && addsAt <= Date.now()) {
			// We can't decrypt without the user's key, and don't need to: the whole list is expired
			// only when its newest entry is, which is what addsExpire tracks.
			await this.ctx.storage.delete(['adds', 'addsExpire']);
		}
		await this.scheduleAlarm();
	}

	/** Count one call against this user's daily allowance. */
	async use(kind: Kind, n: number, limit: number): Promise<{ ok: boolean; used: number; limit: number }> {
		if (!(await this.uid())) return { ok: false, used: 0, limit: 0 };
		await this.touch();
		const k = `q:${utcDay()}`;
		const q = (await this.ctx.storage.get<Record<Kind, number>>(k)) ?? { product: 0, cart: 0, location: 0 };
		if (q[kind] + n > limit) return { ok: false, used: q[kind], limit };
		q[kind] += n;
		await this.ctx.storage.put(k, q);
		// Yesterday's counter is no longer needed.
		await this.ctx.storage.delete(`q:${utcDay(Date.now() - DAY_MS)}`);
		return { ok: true, used: q[kind], limit };
	}

	/** A valid Kroger access token for this user, refreshing (one at a time) when needed. */
	async accessToken(key: string): Promise<TokenResult> {
		if (!(await this.uid())) return { ok: false, error: 'not_connected' };
		if (await this.ctx.storage.get('dead')) return { ok: false, error: 'reauth_required' };
		let t: Tokens | undefined;
		try {
			t = await this.read<Tokens>(key, 'tokens');
		} catch {
			return { ok: false, error: 'reauth_required' }; // wrong key: not this grant's data
		}
		if (!t) return { ok: false, error: 'not_connected' };
		if (t.access && t.accessExp > Date.now() + 60_000) return { ok: true, token: t.access };
		this.inflight ??= this.refresh(key).finally(() => {
			this.inflight = null;
		});
		return this.inflight;
	}

	private async refresh(key: string): Promise<TokenResult> {
		const t = await this.read<Tokens>(key, 'tokens');
		if (!t) return { ok: false, error: 'not_connected' };
		let r: Awaited<ReturnType<typeof tokenRequest>>;
		try {
			r = await tokenRequest(this.env, { grant_type: 'refresh_token', refresh_token: t.refresh });
		} catch {
			return { ok: false, error: 'kroger_unavailable' };
		}
		if (!r.ok || !r.body.access_token) {
			if (r.status === 400 || r.status === 401) {
				// The refresh token was rejected for good (expired, revoked, or already used).
				await this.ctx.storage.put('dead', r.body.error ?? `http_${r.status}`);
				return { ok: false, error: 'reauth_required' };
			}
			return { ok: false, error: 'kroger_unavailable' };
		}
		// Save the rotated refresh token before anything uses the new access token.
		const next: Tokens = {
			refresh: r.body.refresh_token ?? t.refresh,
			access: r.body.access_token,
			accessExp: Date.now() + (r.body.expires_in ?? 1800) * 1000,
		};
		await this.write(key, 'tokens', next);
		return { ok: true, token: next.access! };
	}

	/** Kroger rejected the access token early: drop it so the next call refreshes. */
	async dropAccessToken(key: string): Promise<void> {
		const t = await this.read<Tokens>(key, 'tokens').catch(() => undefined);
		if (t) await this.write(key, 'tokens', { ...t, access: null, accessExp: 0 });
	}

	async getStore(key: string): Promise<Store | null> {
		return (await this.read<Store>(key, 'store').catch(() => undefined)) ?? null;
	}

	async setStore(key: string, store: Store): Promise<void> {
		await this.write(key, 'store', store);
	}

	async recentAdds(key: string): Promise<RecentAdd[]> {
		const adds = (await this.read<RecentAdd[]>(key, 'adds').catch(() => undefined)) ?? [];
		const cutoff = Date.now() - ADDS_TTL_MS;
		return adds.filter((a) => Date.parse(a.at) > cutoff);
	}

	async recordAdds(key: string, lines: CartLine[]): Promise<void> {
		const at = new Date().toISOString();
		const adds = [...(await this.recentAdds(key)), ...lines.map((l) => ({ ...l, at }))].slice(-MAX_ADDS);
		await this.write(key, 'adds', adds);
		await this.ctx.storage.put('addsExpire', Date.now() + ADDS_TTL_MS);
		await this.scheduleAlarm();
	}

	async clearAdds(): Promise<void> {
		await this.ctx.storage.delete(['adds', 'addsExpire']);
		await this.scheduleAlarm();
	}

	/** Delete everything this object holds. */
	async forget(): Promise<void> {
		await this.ctx.storage.deleteAlarm();
		await this.ctx.storage.deleteAll();
	}
}

export class AppBudget extends DurableObject<Env> {
	/** Reserve n calls of one kind for today; false if that would pass the app-wide daily cap. */
	async take(kind: Kind, n: number, limit: number): Promise<boolean> {
		const today = utcDay();
		const k = `${today}:${kind}`;
		const used = (await this.ctx.storage.get<number>(k)) ?? 0;
		if (used + n > limit) return false;
		await this.ctx.storage.put(k, used + n);
		if (used === 0) {
			// First call of the day for this kind: drop earlier days' counters.
			const old = await this.ctx.storage.list({ end: today, limit: 50 });
			if (old.size) await this.ctx.storage.delete([...old.keys()]);
		}
		return true;
	}

	/** Give back calls that never reached Kroger. */
	async refund(kind: Kind, n: number): Promise<void> {
		const k = `${utcDay()}:${kind}`;
		const used = (await this.ctx.storage.get<number>(k)) ?? 0;
		await this.ctx.storage.put(k, Math.max(0, used - n));
	}
}
