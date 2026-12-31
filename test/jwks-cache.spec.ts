import { exportJWK, generateKeyPair, type JWK, jwtVerify, SignJWT } from 'jose';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { __seedJwks, cachedJwks } from '../src/utils/jwks-cache';

const URL_A = 'https://sso-a.test/certs';
const URL_B = 'https://sso-b.test/certs';
const SECOND = 1000;
const MINUTE = 60 * SECOND;

interface Signer {
	privateKey: CryptoKey;
	jwk: JWK;
}

async function signer(kid: string): Promise<Signer> {
	const { publicKey, privateKey } = await generateKeyPair('RS256');
	return { privateKey, jwk: { ...(await exportJWK(publicKey)), kid, alg: 'RS256', use: 'sig' } };
}

let oldKey: Signer;
let newKey: Signer;
let otherRealmKey: Signer;
let published: Record<string, JWK[] | 'down'>;
let fetchStub: ReturnType<typeof vi.fn>;

/** Whether a token signed by `by` verifies against the JWKS at `url`; `kid` null leaves it out of the header. */
async function accepts(by: Signer, { url = URL_A, kid = by.jwk.kid }: { url?: string; kid?: string | null } = {}): Promise<boolean> {
	const token = await new SignJWT({}).setProtectedHeader({ alg: 'RS256', ...(kid ? { kid } : {}) }).sign(by.privateKey);
	return jwtVerify(token, cachedJwks(url), { algorithms: ['RS256'] }).then(
		() => true,
		() => false
	);
}

beforeAll(async () => {
	[oldKey, newKey, otherRealmKey] = await Promise.all([signer('1'), signer('2'), signer('1')]);
});

beforeEach(() => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.spyOn(console, 'error').mockImplementation(() => {});
	__seedJwks(URL_A);
	__seedJwks(URL_B);
	published = { [URL_A]: [oldKey.jwk], [URL_B]: [otherRealmKey.jwk] };
	fetchStub = vi.fn(async (url: string) => {
		const keys = published[url];
		return keys === 'down' ? new Response('unavailable', { status: 503 }) : Response.json({ keys });
	});
	vi.stubGlobal('fetch', fetchStub);
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe('cachedJwks', () => {
	it('fetches once, then answers from the cache for 5 minutes', async () => {
		expect(await accepts(oldKey)).toBe(true);
		vi.advanceTimersByTime(5 * MINUTE - SECOND);
		expect(await accepts(oldKey)).toBe(true);
		expect(fetchStub).toHaveBeenCalledTimes(1);

		vi.advanceTimersByTime(SECOND);
		expect(await accepts(oldKey)).toBe(true);
		expect(fetchStub).toHaveBeenCalledTimes(2);
	});

	it('accepts a newly published key before the cache expires', async () => {
		await accepts(oldKey);
		published[URL_A] = [oldKey.jwk, newKey.jwk];
		vi.advanceTimersByTime(31 * SECOND);
		expect(await accepts(newKey)).toBe(true);
		expect(await accepts(oldKey)).toBe(true);
	});

	it('refuses a removed key once the cache expires', async () => {
		await accepts(oldKey);
		published[URL_A] = [newKey.jwk];
		vi.advanceTimersByTime(5 * MINUTE);
		expect(await accepts(oldKey)).toBe(false);
	});

	it('refetches for an unknown kid at most once per 30 seconds', async () => {
		await accepts(oldKey);
		for (let i = 0; i < 5; i++) expect(await accepts(newKey)).toBe(false);
		expect(fetchStub).toHaveBeenCalledTimes(1);

		vi.advanceTimersByTime(30 * SECOND);
		for (let i = 0; i < 5; i++) expect(await accepts(newKey)).toBe(false);
		expect(fetchStub).toHaveBeenCalledTimes(2);
	});

	it('keeps the last good keys for 1 hour while the JWKS is down, retrying every 30 seconds', async () => {
		await accepts(oldKey);
		published[URL_A] = 'down';
		vi.advanceTimersByTime(5 * MINUTE);
		for (let i = 0; i < 5; i++) expect(await accepts(oldKey)).toBe(true);
		expect(fetchStub).toHaveBeenCalledTimes(2);

		vi.advanceTimersByTime(30 * SECOND);
		expect(await accepts(oldKey)).toBe(true);
		expect(fetchStub).toHaveBeenCalledTimes(3);

		vi.advanceTimersByTime(55 * MINUTE);
		expect(await accepts(oldKey)).toBe(false);
	});

	it('refuses every token while it has never read the JWKS, and recovers at once', async () => {
		published[URL_A] = 'down';
		expect(await accepts(oldKey)).toBe(false);
		published[URL_A] = [oldKey.jwk];
		expect(await accepts(oldKey)).toBe(true);
	});

	it.each([
		['no keys', { keys: [] }],
		['no key list', { error: 'oops' }],
	])('keeps the last good keys when the JWKS answers with %s', async (_label, body) => {
		await accepts(oldKey);
		fetchStub.mockImplementation(async () => Response.json(body));
		vi.advanceTimersByTime(5 * MINUTE);
		expect(await accepts(oldKey)).toBe(true);
	});

	it('refuses a token with no kid without fetching, even when the JWKS holds one key', async () => {
		expect(await accepts(oldKey, { kid: null })).toBe(false);
		expect(fetchStub).not.toHaveBeenCalled();
	});

	it('refuses a token signed by another key under a published kid', async () => {
		expect(await accepts(newKey, { kid: '1' })).toBe(false);
	});

	it('keeps two issuers apart when both use the same kid', async () => {
		expect(await accepts(oldKey, { url: URL_A })).toBe(true);
		expect(await accepts(otherRealmKey, { url: URL_B })).toBe(true);
		expect(await accepts(otherRealmKey, { url: URL_A })).toBe(false);
		expect(await accepts(oldKey, { url: URL_B })).toBe(false);
	});
});
