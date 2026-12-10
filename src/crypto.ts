// AES-GCM for each user's stored Kroger tokens. The key is generated at sign-in and kept only
// in that user's OAuth grant props, which workers-oauth-provider encrypts with a key derived
// from the user's own access token. So the ciphertext in the Durable Object is useless to
// anyone (including whoever runs this server) without a live token from that user's AI client.

const b64url = (bytes: Uint8Array): string =>
	btoa(String.fromCharCode(...bytes))
		.replace(/\+/g, '-')
		.replace(/\//g, '_')
		.replace(/=+$/, '');

const fromB64url = (s: string): Uint8Array => {
	const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
	return Uint8Array.from(bin, (c) => c.charCodeAt(0));
};

export function randomId(bytes = 16): string {
	return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

export function newKey(): string {
	return randomId(32);
}

async function importKey(key: string): Promise<CryptoKey> {
	const raw = fromB64url(key);
	if (raw.length !== 32) throw new Error('bad key');
	return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export interface Sealed {
	iv: string;
	ct: string;
}

export async function seal(key: string, value: unknown, aad: string): Promise<Sealed> {
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const ct = await crypto.subtle.encrypt(
		{ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(aad) },
		await importKey(key),
		new TextEncoder().encode(JSON.stringify(value)),
	);
	return { iv: b64url(iv), ct: b64url(new Uint8Array(ct)) };
}

export async function open<T>(key: string, sealed: Sealed, aad: string): Promise<T> {
	const pt = await crypto.subtle.decrypt(
		{ name: 'AES-GCM', iv: fromB64url(sealed.iv), additionalData: new TextEncoder().encode(aad) },
		await importKey(key),
		fromB64url(sealed.ct),
	);
	return JSON.parse(new TextDecoder().decode(pt)) as T;
}
