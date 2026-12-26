// Sync sign-in configuration seam + pure validation (build .21,
// hosted staging default added .26).
//
// Private staging is live on Render + Neon (restricted registration,
// allowlist only): https://lumatrail-sync.onrender.com — /health
// verified {ok:true, storage:postgres, registrationMode:restricted}.
// Google client ID is not created yet, so Google stays honestly
// disabled with its reason; email Login/Create work out of the box
// for allowlisted accounts. Self-hosting stays under Advanced.
export const DEFAULT_SYNC_SERVER_URL = 'https://lumatrail-sync.onrender.com';
export const DEFAULT_GOOGLE_CLIENT_ID = '';

export type SyncServerUrlCheck =
  { ok: true; url: string; host: string; local: boolean } | { ok: false; empty: boolean; error: string };

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

/** IPv4 literal -> octets, or null. URL parsing already normalizes
 *  exotic forms (0x7f000001, 2130706433, 0177.0.0.1) to dotted quad. */
function ipv4Octets(host: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const octets = m.slice(1).map(Number);
  return octets.every(o => o <= 255) ? octets : null;
}

/** Private / reserved / link-local IP literal (SSRF surface: the
 *  extension holds <all_urls>, so a probed URL can reach the LAN and
 *  cloud metadata endpoints). Loopback is handled separately: it is
 *  the documented local-dev server. DNS names that resolve privately
 *  cannot be detected client-side; explicit-only probing (no fetch on
 *  typing) is the mitigation there. */
export function isPrivateOrReservedHost(rawHost: string): boolean {
  const host = rawHost
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
  if (host === 'localhost' || host.endsWith('.localhost')) return true; // *.localhost resolves to loopback
  if (host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.lan') || host.endsWith('.home.arpa'))
    return true;
  const v4 = ipv4Octets(host);
  if (v4) {
    const [a, b] = v4;
    return (
      a === 0 || // "this host" 0.0.0.0/8
      a === 10 || // private
      a === 127 || // loopback (non-127.0.0.1 forms)
      (a === 100 && b >= 64 && b <= 127) || // CGNAT 100.64/10
      (a === 169 && b === 254) || // link-local incl. cloud metadata
      (a === 172 && b >= 16 && b <= 31) || // private
      (a === 192 && b === 0) || // 192.0.0.0/24 + TEST-NET-1 192.0.2.0/24
      (a === 192 && b === 168) || // private
      (a === 198 && (b === 18 || b === 19)) || // benchmarking
      (a === 198 && b === 51) || // TEST-NET-2
      (a === 203 && b === 0) || // TEST-NET-3
      a >= 224 // multicast + reserved + broadcast
    );
  }
  if (host.includes(':')) {
    // IPv6 literal (URL-normalized, compressed).
    if (host === '::' || host === '::1') return true;
    const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
    if (mapped) {
      const hi = parseInt(mapped[1], 16);
      const lo = parseInt(mapped[2], 16);
      return isPrivateOrReservedHost(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    }
    const first = parseInt(host.split(':')[0] || '0', 16);
    return (
      (first & 0xfe00) === 0xfc00 || // unique-local fc00::/7
      (first & 0xffc0) === 0xfe80 || // link-local fe80::/10
      (first & 0xff00) === 0xff00 || // multicast
      host.startsWith('2001:db8:') || // documentation
      host.startsWith('64:ff9b:') // NAT64 well-known prefix (embeds IPv4)
    );
  }
  return false;
}

/**
 * A sync server URL the extension may send credentials to: HTTPS for
 * any real host, plain HTTP only for localhost development. Remote
 * http:// is rejected — account passwords and session tokens must
 * never travel in plaintext.
 */
export function validateSyncServerUrl(raw: string): SyncServerUrlCheck {
  const trimmed = raw.trim();
  if (!trimmed)
    return {
      ok: false,
      empty: true,
      error:
        'No sync server set. Paste a server URL under Advanced (hosted staging default is https://lumatrail-sync.onrender.com, or run your own — docs/SYNC.md).',
    };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      ok: false,
      empty: false,
      error: 'Sync server URL is not a valid URL — use https://your-server.example.com',
    };
  }
  if (parsed.username || parsed.password)
    return { ok: false, empty: false, error: 'Sync server URL must not contain a username or password.' };
  if (parsed.search || parsed.hash)
    return {
      ok: false,
      empty: false,
      error: 'Sync server URL must be just the server address, with no ?query or #fragment.',
    };
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const local = LOCAL_HOSTS.has(host);
  if (!local && isPrivateOrReservedHost(host))
    return {
      ok: false,
      empty: false,
      error:
        'Sync server URL points at a private or reserved address. Use a public HTTPS server, or http://localhost for testing on this device.',
    };
  if (/[\s\\]/.test(parsed.pathname) || parsed.pathname.includes('..'))
    return { ok: false, empty: false, error: 'Sync server URL path is not valid.' };
  if (parsed.protocol === 'http:' && !local)
    return {
      ok: false,
      empty: false,
      error:
        'Remote sync servers must use HTTPS — plain http:// would send your password and session token unencrypted. http://localhost is allowed for testing.',
    };
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')
    return {
      ok: false,
      empty: false,
      error: 'Sync server URL must start with https:// (or http://localhost for testing).',
    };
  // Canonical form (scheme/host lowercased, default port dropped, no
  // trailing slash) so token-origin binding compares equal spellings.
  const path = parsed.pathname.replace(/\/+$/, '');
  return { ok: true, url: parsed.origin + path, host: parsed.host, local };
}

export interface AuthMethodsLike {
  google: { configured: boolean };
  magicLink: { configured: boolean; reason?: string };
}

/**
 * Whether the Google button may be enabled, and why not. Google needs
 * all three: a valid server URL, a client ID, and the server itself
 * reporting Google configured (its GOOGLE_CLIENT_ID must match).
 */
export function googleSignInGate(input: {
  serverUrl: string;
  clientId: string;
  methods: AuthMethodsLike | null;
  methodsError?: string;
  checking?: boolean;
}): { enabled: boolean; reason: string } {
  const check = validateSyncServerUrl(input.serverUrl);
  if (!check.ok) return { enabled: false, reason: check.error };
  if (!input.clientId.trim())
    return {
      enabled: false,
      reason: 'Google needs your OAuth client ID (Advanced setup below); it must match the server GOOGLE_CLIENT_ID.',
    };
  if (input.checking) return { enabled: false, reason: 'Checking what sign-in methods this server offers…' };
  if (input.methodsError) return { enabled: false, reason: `Could not reach this sync server: ${input.methodsError}` };
  if (!input.methods)
    return { enabled: false, reason: 'Check sign-in methods for this server first (nothing is probed automatically).' };
  if (!input.methods.google.configured)
    return {
      enabled: false,
      reason: 'Google is not configured on this server (GOOGLE_CLIENT_ID is not set there). Email sign-in still works.',
    };
  return { enabled: true, reason: '' };
}

/** Which account surface to show: connected view beats the login form. */
export function accountView(input: {
  connected: boolean;
  forceOpen: boolean;
  dismissed: boolean | null;
}): 'connected' | 'signin' | 'hidden' {
  if (input.connected) return input.forceOpen ? 'connected' : 'hidden';
  if (input.forceOpen) return 'signin';
  return input.dismissed === false ? 'signin' : 'hidden';
}

/** Normalized account identity for token binding (server stores lowercased). */
export function normalizeSyncEmail(raw: string): string {
  return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}
export function validSyncEmail(email: string): boolean {
  return email.length >= 3 && email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

/**
 * A session token is bound to the exact server base URL (origin + path
 * prefix) and account email it was issued for. It may be sent only to
 * that base, and any server/account change clears it — otherwise a
 * login attempt against a different server would hand that server the
 * previous session token, and a failed account switch would leave the
 * old account's token labelled as the new account.
 */
export interface TokenBinding {
  serverUrl: string;
  email: string;
}
export function tokenBindingMatches(
  binding: TokenBinding | null | undefined,
  serverUrl: string,
  email?: string,
): boolean {
  if (!binding) return false;
  const bound = validateSyncServerUrl(binding.serverUrl);
  const target = validateSyncServerUrl(serverUrl);
  if (!bound.ok || !target.ok || bound.url !== target.url) return false;
  if (email !== undefined && normalizeSyncEmail(email) !== normalizeSyncEmail(binding.email)) return false;
  return true;
}
