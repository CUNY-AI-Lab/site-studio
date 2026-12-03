/**
 * CAIL gateway identity (CUNYLogin SSO) for the site-studio-app worker.
 *
 * CAIL Doorway authenticates the browser and injects identity JWT headers on
 * each request it forwards over its service binding. Doorway builds every
 * forwarded request on its canonical origin (`CAIL_CANONICAL_ORIGIN`). This
 * worker is also directly reachable on its workers.dev URL, where anyone can
 * set any header, so identity headers count only on a request whose URL origin
 * is exactly the canonical origin. On any other origin they are ignored as if
 * absent. Bare `X-CAIL-*` headers prove nothing; identity is accepted only
 * from the verified JWT.
 *
 * JWT verification is delegated to the shared `@cuny-ai-lab/cail-identity`
 * primitive. Site Studio accepts one contract: RS256, a public key selected
 * from `CAIL_IDENTITY_JWKS`, and the service-specific `cail:site-studio`
 * audience. The deployment issuer must match CAIL's one canonical standalone
 * Doorway issuer and cannot define a new trust root.
 * The stable pseudonymous CAIL subject (`sub`) is the only durable key for workspace
 * ownership. Never key anything by email.
 */

import {
  CAIL_CANONICAL_ISSUER,
  CAIL_GATEWAY_AUDIENCE,
  createCailAuthError,
  readIdentityKeyring,
  serializeCailAuthError,
  verifyKeyringGatewayJwt,
  type CailIdentity,
  type IdentityVerifierConfig,
  loadIdentityVerifierConfig,
  verifyIdentityJwt,
} from "@cuny-ai-lab/cail-identity";

export type { CailIdentity };

export interface IdentityVerificationEnv {
  CAIL_IDENTITY_JWKS?: string;
  CAIL_IDENTITY_ISSUER?: string;
  CAIL_CANONICAL_ORIGIN?: string;
}

export type RequestIdentityResolution =
  | { status: "verified"; identity: CailIdentity }
  | { status: "absent" }
  | { status: "invalid" };

/** The header the SSO gate injects. Bare `X-CAIL-*` headers are never trusted. */
export const CAIL_IDENTITY_HEADER = "X-CAIL-Identity-JWT";
export const CAIL_IDENTITY_AUDIENCE = "cail:site-studio";
export const SITE_STUDIO_LAUNCH_PATH = "/launch/site-studio" as const;

/**
 * cail-identity 5.2.5 validates the canonical issuer, audience, and every JWKS key
 * once and returns a frozen snapshot. The snapshot is cached per (jwks, issuer)
 * so a request does not re-import keys; a configuration failure yields `null`
 * here and an "invalid" resolution, never a silently anonymous request.
 */
// Bounded: each entry strongly retains imported CryptoKeys for a whole JWKS,
// and an isolate can survive repeated key rotations, so an unbounded map would
// accumulate every historical key set. Two entries cover the rotation overlap
// (old and new) that the identity contract's kid-overlap procedure requires.
const VERIFIER_CACHE_MAX = 2;
const verifierCache = new Map<string, IdentityVerifierConfig>();

async function loadVerifier(
  env: IdentityVerificationEnv,
  audience: string = CAIL_IDENTITY_AUDIENCE
): Promise<IdentityVerifierConfig | null> {
  const jwks = env.CAIL_IDENTITY_JWKS;
  if (!jwks || env.CAIL_IDENTITY_ISSUER !== CAIL_CANONICAL_ISSUER) return null;
  const issuer = CAIL_CANONICAL_ISSUER;
  const key = `${audience}\u0000${issuer}\u0000${jwks}`;
  const cached = verifierCache.get(key);
  if (cached) return cached;
  const loaded = await loadIdentityVerifierConfig({
    jwks,
    issuer,
    expectedAudience: audience,
  });
  if (!loaded.ok) return null;
  if (verifierCache.size >= VERIFIER_CACHE_MAX) {
    const oldest = verifierCache.keys().next().value;
    if (oldest !== undefined) verifierCache.delete(oldest);
  }
  verifierCache.set(key, loaded.config);
  return loaded.config;
}

/**
 * The configured Doorway origin, or null when the value is missing or is not
 * exactly an origin. HTTPS is required; plain HTTP is accepted only for a
 * loopback host so the local browser harness can stand in for Doorway.
 */
export function canonicalIdentityOrigin(value: string | undefined): string | null {
  if (!value) return null;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  const loopback =
    parsed.hostname === "localhost"
    || parsed.hostname === "127.0.0.1"
    || parsed.hostname === "[::1]";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) return null;
  // Exact origin form only: no path, query, fragment, credentials, trailing
  // slash, or case and whitespace variants.
  return parsed.origin === value ? parsed.origin : null;
}

/**
 * Where a request's identity headers may be trusted from:
 * - `doorway`: the URL origin is exactly the canonical Doorway origin;
 * - `untrusted`: any other origin (workers.dev or anything else), where the
 *   headers are ignored as if absent;
 * - `misconfigured`: `CAIL_CANONICAL_ORIGIN` is missing or malformed, so no
 *   request can carry identity and authentication fails closed.
 */
export function identityIngress(
  request: Request,
  env: Pick<IdentityVerificationEnv, "CAIL_CANONICAL_ORIGIN">,
): "doorway" | "untrusted" | "misconfigured" {
  const canonical = canonicalIdentityOrigin(env.CAIL_CANONICAL_ORIGIN);
  if (canonical === null) return "misconfigured";
  return new URL(request.url).origin === canonical ? "doorway" : "untrusted";
}

/**
 * Verify the canonical request identity. Only the verified identity is
 * returned; model calls forward the separately verified gateway leg.
 * Identity headers on a non-canonical origin resolve as absent.
 */
export async function resolveRequestIdentity(
  request: Request,
  env: IdentityVerificationEnv
): Promise<RequestIdentityResolution> {
  if (!request.headers.has(CAIL_IDENTITY_HEADER)) return { status: "absent" };
  const ingress = identityIngress(request, env);
  if (ingress === "misconfigured") return { status: "invalid" };
  if (ingress === "untrusted") return { status: "absent" };

  const token = request.headers.get(CAIL_IDENTITY_HEADER)?.trim() ?? "";
  if (!token) return { status: "invalid" };
  const config = await loadVerifier(env);
  if (!config) return { status: "invalid" };

  const identity = await verifyIdentityJwt(token, config);
  return identity
    ? { status: "verified", identity }
    : { status: "invalid" };
}

/**
 * The CAIL `authentication_required` envelope (docs/security-and-recovery.md,
 * identity and ownership), returned verbatim so the frontend treats worker-issued
 * and gate-issued 401s alike and redirects to the protected Doorway Site Studio
 * path.
 */
export function cailAuthRequiredResponse(): Response {
  const body = createCailAuthError(
    "authentication_required",
    "Please sign in to continue.",
    SITE_STUDIO_LAUNCH_PATH,
  );
  return new Response(
    serializeCailAuthError(body),
    {
      status: 401,
      headers: {
        "Content-Type": "application/json",
        "WWW-Authenticate": 'Bearer realm="CAIL"',
        "Cache-Control": "no-store",
      },
    }
  );
}


/**
 * Resolve the keyring gateway leg (identity-keyring-v1) for a request whose
 * app leg already verified: full verification against the cail:gateway
 * audience plus subject agreement. Returns the token to forward, null when
 * absent or sent to a non-canonical origin, or "invalid" (callers fail closed).
 */
export async function resolveKeyringGatewayJwt(
  request: Request,
  env: IdentityVerificationEnv,
  verifiedSubject: string,
): Promise<string | null | "invalid"> {
  const ingress = identityIngress(request, env);
  if (ingress === "misconfigured") return "invalid";
  if (ingress === "untrusted") return null;
  const keyring = readIdentityKeyring(request.headers);
  if (keyring === null) return "invalid";
  if (keyring.gatewayJwt === undefined) return null;
  const loaded = await loadVerifier(env, CAIL_GATEWAY_AUDIENCE);
  if (loaded === null) return "invalid";
  const identity = await verifyKeyringGatewayJwt(keyring, loaded, verifiedSubject);
  return identity === null ? "invalid" : keyring.gatewayJwt;
}
