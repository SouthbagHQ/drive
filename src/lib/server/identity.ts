// The account-level freeze lives in Southbag Identity. Drive only enforces the central answer,
// checked FRESH on every request (no cache: a cached 'active' answer is an authorization window
// a just-frozen user could keep using).
//
// Availability policy:
// - Secret NOT CONFIGURED: 'off', the central check is skipped. Development only - production
//   deploys must fail without it (scripts/check-deploy.mjs runs before wrangler deploy).
// - Configured but Identity UNREACHABLE (or rejecting our secret): 'unknown'. EVERYTHING
//   private is refused (503), reads included - fail closed. Everything in Drive is private
//   account data. The unfreeze flow at Identity stays reachable.
// - Known FROZEN: the account is blocked entirely, reads included (423).

export type CentralAnswer = 'off' | 'unknown' | { frozen: boolean };

type Env = App.Platform['env'];

export async function centralStatus(
	env: Env,
	userId: string,
	fetcher: typeof fetch = fetch
): Promise<CentralAnswer> {
	const secret = (env as Record<string, unknown>).IDENTITY_INTERNAL_SECRET as string | undefined;
	if (!secret) return 'off';
	try {
		const origin = env.IDENTITY_ISSUER || 'https://identity.southbag.cc';
		const response = await fetcher(`${origin}/api/internal/freeze?userId=${encodeURIComponent(userId)}`, {
			headers: { authorization: `Bearer ${secret}` }
		});
		if (response.status === 401 || response.status === 403) {
			// Loud and distinct: the secret is wrong or rotated, which a presence-only deploy
			// guard cannot catch. Still fails closed, but this is the log line to page on.
			console.error(`identity status REJECTED the configured secret (HTTP ${response.status}) - check IDENTITY_INTERNAL_SECRET`);
			return 'unknown';
		}
		if (!response.ok) throw new Error(`identity status ${response.status}`);
		return { frozen: !!((await response.json()) as { frozen?: boolean }).frozen };
	} catch (error) {
		console.error('identity status failed', error);
		return 'unknown';
	}
}

export const FROZEN_TEXT =
	'Your account is frozen pending review. Unfreeze at https://identity.southbag.cc/unfreeze';
export const STATUS_UNKNOWN_TEXT =
	'Southbag Identity is unavailable, so your account status cannot be checked. Try again shortly.';

/** Plain-text response for API/WebDAV clients, HTML for browsers. */
export function frozenResponse(pathname: string, text: string, status: number): Response {
	if (isWebdav(pathname) || pathname.startsWith('/api/'))
		return new Response(text, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } });
	return new Response(
		`<!doctype html><title>Account frozen</title><p style="font-family:system-ui;max-width:32rem;margin:4rem auto">${text}</p>`,
		{ status, headers: { 'content-type': 'text/html; charset=utf-8' } }
	);
}

function isWebdav(pathname: string): boolean {
	return pathname === '/webdav' || pathname.startsWith('/webdav/');
}

// A service binding is a capability. Check the account again here on every
// operation, including reads, even when the caller also enforces the freeze.
export async function guardStorageUser(env: Env, sub: string): Promise<void> {
	if (typeof sub !== 'string' || !sub.trim() || sub.length > 160) throw new Error('Invalid Identity user');
	const status = await centralStatus(env, sub);
	if (status === 'unknown') throw new Error(STATUS_UNKNOWN_TEXT);
	if (status !== 'off' && status.frozen) throw new Error(FROZEN_TEXT);
}
