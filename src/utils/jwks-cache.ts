import { createLocalJWKSet, errors, type FlattenedJWSInput, type JSONWebKeySet, type JWSHeaderParameters } from 'jose';

const FRESH_MS = 5 * 60 * 1000;
/** A caller picks the `kid`, so an unknown one causes no refetch of a key set younger than this. */
const UNKNOWN_KID_REFETCH_MS = 30 * 1000;
const FAILED_FETCH_RETRY_MS = 30 * 1000;
/** Bounded, because a key the issuer removed stays accepted for this long while its JWKS is unreachable. */
const MAX_STALE_MS = 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 5 * 1000;

type KeyGetter = (header?: JWSHeaderParameters, token?: FlattenedJWSInput) => Promise<CryptoKey>;

interface CachedKeySet {
	getKey: KeyGetter;
	kids: Set<string | undefined>;
	fetchedAt: number;
	failedAt?: number;
}

/** One cache per isolate, by JWKS URL: two issuers can use the same `kid` for different keys. */
const cache = new Map<string, CachedKeySet>();

/**
 * The key lookup jose's verify functions take, reading the JWKS at `jwksUrl` through the cache.
 *
 * Not jose's `createRemoteJWKSet`: that one throws when a refetch fails, even while it holds good keys.
 */
export function cachedJwks(jwksUrl: string): KeyGetter {
	return async (header, token) => {
		// jose matches a token with no `kid` to a set's only key, so that case has to be refused here.
		if (typeof header?.kid !== 'string') {
			throw new errors.JWKSNoMatchingKey('the token does not name its signing key (kid)');
		}
		const { getKey, kids } = await loadKeySet(jwksUrl, header.kid);
		// Checked before `getKey`: jose's own refusal shows up in workerd as an unhandled rejection too.
		if (!kids.has(header.kid)) throw new errors.JWKSNoMatchingKey();
		return getKey(header, token);
	};
}

async function loadKeySet(jwksUrl: string, kid: string): Promise<CachedKeySet> {
	const cached = cache.get(jwksUrl);
	if (cached && !isFetchDue(cached, kid)) return cached;

	// Concurrent requests each fetch: in workerd, waiters on a shared fetch hang if the request that started it ends first.
	try {
		const fetched = toKeySet(await fetchJwks(jwksUrl));
		cache.set(jwksUrl, fetched);
		return fetched;
	} catch (error) {
		// Read again: a concurrent request may have stored newer keys during this fetch.
		const latest = cache.get(jwksUrl);
		const lastGood = latest && isUsable(latest) ? latest : null;
		console.error('[Auth] JWKS fetch failed:', {
			jwksUrl,
			usingCachedKeys: lastGood !== null,
			error: error instanceof Error ? error.message : String(error),
		});
		if (!lastGood) throw new Error('No signing key available: the JWKS could not be fetched');
		lastGood.failedAt = Date.now();
		return lastGood;
	}
}

function isUsable(cached: CachedKeySet): boolean {
	return Date.now() - cached.fetchedAt < MAX_STALE_MS;
}

function isFetchDue(cached: CachedKeySet, kid: string): boolean {
	const now = Date.now();
	if (now - cached.fetchedAt < (cached.kids.has(kid) ? FRESH_MS : UNKNOWN_KID_REFETCH_MS)) return false;
	const failedRecently = cached.failedAt !== undefined && now - cached.failedAt < FAILED_FETCH_RETRY_MS;
	return !(failedRecently && isUsable(cached));
}

async function fetchJwks(jwksUrl: string): Promise<JSONWebKeySet> {
	const response = await fetch(jwksUrl, {
		headers: { Accept: 'application/json' },
		signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
	});
	if (!response.ok) throw new Error(`HTTP ${response.status}`);
	return response.json();
}

function toKeySet(jwks: JSONWebKeySet): CachedKeySet {
	const getKey = createLocalJWKSet(jwks);
	if (jwks.keys.length === 0) throw new Error('the JWKS holds no keys');
	return { getKey, kids: new Set(jwks.keys.map((key) => key.kid)), fetchedAt: Date.now() };
}

/** Test-only: put a JWKS in the cache as if just fetched, or empty the cache when given none. */
export function __seedJwks(jwksUrl: string, jwks?: JSONWebKeySet): void {
	if (jwks) cache.set(jwksUrl, toKeySet(jwks));
	else cache.delete(jwksUrl);
}
