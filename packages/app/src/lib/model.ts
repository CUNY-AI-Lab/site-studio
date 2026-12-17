import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { LanguageModel } from "ai";
import {
  createCailClient,
  createTopModelPicker,
  type CailCatalogReader,
} from "@cuny-ai-lab/cail-client";
import { z } from "zod";

/** Stable spend-attribution slug for this tool. */
export const CAIL_APP_SLUG = "site-studio";

/**
 * Built-in model id, used only when the Gateway's catalog has not been read
 * yet. Gateway model IDs are prefix-free: the complete model variant remains in
 * the ID while provider/vendor namespaces stay inside Gateway routing.
 */
export const DEFAULT_CAIL_MODEL = "deepseek-v4.1-flash-1214";

export interface CailModelEnv {
  CAIL_API_BASE?: string;
  CAIL_MODEL?: string;
  /**
   * Private service binding to the Gateway's `GatewayInternal` entrypoint.
   * Every model request crosses this binding; none uses the public internet.
   */
  GATEWAY?: Fetcher;
}

const SETUP_ERROR = "Site Studio isn't set up correctly right now. Email ailab@gc.cuny.edu.";

export interface CailModelOptions {
  /** Enable provider JSON-schema output only for a proven model path. */
  supportsStructuredOutputs?: boolean;
  /** Stable project identifier used for Gateway session affinity. */
  sessionId?: string;
}

/**
 * Canonical Gateway IDs are trimmed, prefix-free model variants. In
 * particular, `/` rejects provider-native IDs (`@cf/...`, `openai/...`, and
 * similar) as well as `auto/<group>` aliases. The Gateway remains the
 * authority for whether a syntactically valid ID is currently available.
 */
const CANONICAL_MODEL_ID_RE = /^[a-z0-9][a-z0-9._-]*$/i;
const jwtPayloadSchema = z.object({ exp: z.number().optional() });

export function resolveCanonicalModelId(
  configured: string | undefined,
  fallback: string,
  variableName: string
): string {
  const value = configured ?? fallback;
  if (
    value.trim() !== value
    || value.toLowerCase() === "auto"
    || !CANONICAL_MODEL_ID_RE.test(value)
  ) {
    throw new Error(`${variableName} must be a canonical prefix-free CAIL model id`);
  }
  return value;
}

export function assertCailJwtFresh(token: string, nowMs = Date.now(), minimumTtlSeconds = 15): void {
  const payload = token.split(".")[1];
  if (!payload) return;
  try {
    const normalized = payload.replace(/-/g, "+").replace(/_/g, "/");
    const parsed = jwtPayloadSchema.safeParse(JSON.parse(
      atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "="))
    ));
    if (parsed.success && parsed.data.exp !== undefined && parsed.data.exp * 1000 <= nowMs + minimumTtlSeconds * 1000) {
      throw new Error("CAIL identity expired during this turn.");
    }
  } catch (error) {
    if (error instanceof Error && error.message.includes("identity expired")) throw error;
    // The request boundary owns JWT verification. This check only enforces the
    // expiry on that already-verified token before each outbound model POST.
  }
}

/**
 * Validate the public gateway base before a provider can construct a request.
 * The only plaintext exception is the exact loopback opt-in used by local
 * Worker development; deployment values must be HTTPS and cannot carry
 * credentials, query parameters, fragments, whitespace, or controls.
 */
export function canonicalCailApiBase(apiBase: string): string {
  if (apiBase.trim() !== apiBase || /[\p{Cc}\s\\]/u.test(apiBase)) {
    throw new Error("CAIL_API_BASE must be a trimmed absolute HTTPS URL.");
  }

  let parsed: URL;
  try {
    parsed = new URL(apiBase);
  } catch {
    throw new Error("CAIL_API_BASE must be a trimmed absolute HTTPS URL.");
  }

  if (
    parsed.username !== "" ||
    parsed.password !== "" ||
    apiBase.includes("?") ||
    apiBase.includes("#")
  ) {
    throw new Error("CAIL_API_BASE must not contain credentials, a query, or a fragment.");
  }

  const loopback =
    parsed.protocol === "http:" &&
    (parsed.hostname === "localhost" ||
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "[::1]");
  if (parsed.protocol !== "https:" && !loopback) {
    throw new Error(
      "CAIL_API_BASE must use HTTPS; HTTP is allowed only for an exact loopback host.",
    );
  }

  return apiBase.replace(/\/+$/, "");
}

/**
 * Transport for Gateway requests: the `GATEWAY` service binding. The request
 * URL keeps the canonical `CAIL_API_BASE` origin and `/v1` path, but the
 * binding, not DNS, chooses the destination Worker.
 */
export function gatewayBindingFetch(env: Pick<CailModelEnv, "GATEWAY">): typeof fetch {
  const gateway = env.GATEWAY;
  if (!gateway) {
    throw new Error(SETUP_ERROR);
  }
  const bindingFetch: typeof fetch = (input, init) => gateway.fetch(input, init);
  return bindingFetch;
}

const SAFE_GATEWAY_HEADERS = [
  "accept",
  "user-agent",
  "traceparent",
  "tracestate",
] as const;

/**
 * Keep provider and caller authority out of the final model request. The AI
 * SDK merges per-call headers after provider defaults, so this is the last
 * trust boundary before a billed request leaves the Worker.
 */
export function createCailAuthorityFetch(
  identityJwt: string,
  fetchImpl: typeof fetch,
  sessionId?: string,
): typeof fetch {
  const authorityFetch: typeof fetch = (input, init) => {
    assertCailJwtFresh(identityJwt);

    // AI SDK normally passes a URL plus init, but the Web Fetch contract also
    // permits a Request carrying its own hostile headers. Normalize both
    // sources before the allowlist so the final seam has one view of caller
    // input and does not accidentally forward Request-owned authority.
    const sourceRequest = input instanceof Request ? new Request(input, init) : undefined;
    const sdkHeaders = sourceRequest
      ? new Headers(sourceRequest.headers)
      : new Headers(init?.headers);
    const safeHeaders = new Headers();
    for (const name of SAFE_GATEWAY_HEADERS) {
      const value = sdkHeaders.get(name);
      if (value !== null) safeHeaders.set(name, value);
    }

    // Every billed CAIL chat request is JSON. Do not let a per-call header
    // change the body interpretation at the gateway boundary.
    safeHeaders.set("content-type", "application/json");
    safeHeaders.set("authorization", `Bearer ${identityJwt}`);
    safeHeaders.set("x-cail-app", CAIL_APP_SLUG);
    if (sessionId) safeHeaders.set("x-cail-session-id", sessionId);

    return fetchImpl(sourceRequest ?? input, {
      ...init,
      headers: safeHeaders,
      credentials: "omit",
      // Service bindings support manual redirect handling. A 3xx response is
      // returned without following it with the bearer attached, and the
      // provider treats it as one failed upstream response.
      redirect: "manual",
    });
  };
  return authorityFetch;
}

/**
 * Resolve the configured model id.
 */
export function resolveModelId(env: CailModelEnv): string {
  return resolveCanonicalModelId(env.CAIL_MODEL, DEFAULT_CAIL_MODEL, "CAIL_MODEL");
}

/** Reads the Gateway's public model catalog over the `GATEWAY` binding. */
export function gatewayCatalog(env: CailModelEnv): CailCatalogReader {
  if (!env.CAIL_API_BASE) throw new Error(SETUP_ERROR);
  return createCailClient({
    app: CAIL_APP_SLUG,
    baseUrl: canonicalCailApiBase(env.CAIL_API_BASE),
    fetchImpl: gatewayBindingFetch(env),
    allowInsecureLoopback: true,
  });
}

const topCodingModel = createTopModelPicker(["function-calling"]);

/**
 * The model for this turn: the CAIL_MODEL pin, or else the first tool-calling
 * model the Gateway recommends. Undefined when the catalog has not been read.
 */
export async function currentModelId(env: CailModelEnv): Promise<string | undefined> {
  if (env.CAIL_MODEL !== undefined) return resolveModelId(env);
  return (await topCodingModel(gatewayCatalog(env)))?.id;
}

/**
 * Build an AI-SDK language model bound to the CAIL gateway for the given
 * caller. The verified Doorway JWT is the ordinary bearer credential used by
 * the OpenAI-compatible provider. The final fetch seam strips any per-call
 * authority/routing headers and stamps the server-owned bearer and app slug.
 *
 * Throws when `CAIL_API_BASE` or the `GATEWAY` service binding is absent. The
 * checked-in values are not a live deployment attestation, and there is no
 * public-internet or provider-key fallback. Throws when the caller
 * has no identity JWT: the client library requires a credential, and a
 * JWT-less request could only ever earn the gateway's
 * `authentication_required` envelope.
 *
 * `fetchImpl` replaces the default `GATEWAY` binding transport. The agent
 * passes the binding wrapped with request correlation headers.
 */
export function createCailModel(
  env: CailModelEnv,
  identityJwt: string | null,
  fetchImpl?: typeof fetch,
  options: CailModelOptions = {},
): LanguageModel {
  if (!env.CAIL_API_BASE || !env.GATEWAY) {
    throw new Error(SETUP_ERROR);
  }
  if (!identityJwt) {
    throw new Error("Sign in to continue.");
  }

  const baseUrl = canonicalCailApiBase(env.CAIL_API_BASE);
  const gatewayFetch = createCailAuthorityFetch(
    identityJwt,
    fetchImpl ?? gatewayBindingFetch(env),
    options.sessionId,
  );

  const provider = createOpenAICompatible({
    name: "cail",
    baseURL: `${baseUrl}/v1`,
    apiKey: identityJwt,
    supportsStructuredOutputs: options.supportsStructuredOutputs ?? false,
    fetch: gatewayFetch,
  });

  return provider(resolveModelId(env));
}
