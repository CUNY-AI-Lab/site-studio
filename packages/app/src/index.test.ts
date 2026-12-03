import { beforeAll, describe, expect, it, vi } from "vitest";
import { CAIL_CANONICAL_ISSUER } from "@cuny-ai-lab/cail-identity";
import {
  canonicalTestSubject,
  createTestIdentityIssuer,
  type TestIdentityIssuer,
} from "@cuny-ai-lab/cail-identity/testing";
import type { Env } from "./types";

import worker from "./worker";

const BASE = "https://site-studio.example";
function createExecutionContext(): ExecutionContext {
  const fixture = {
    passThroughOnException() {},
    waitUntil(_promise: Promise<unknown>) {},
    exports: {},
    props: {},
    // SAFETY: Fetch dispatch never opens tracing spans in these tests.
    tracing: {} as Tracing,
    abort() {},
  };
  // SAFETY: Worker tests exercise only fetch dispatch; lifecycle methods and
  // runtime tracing are inert test doubles.
  return fixture as ExecutionContext;
}

function createTestBucket(): R2Bucket {
  const fixture = {
    head: vi.fn(async () => null),
    get: vi.fn(async () => null),
    put: vi.fn(async () => { throw new Error("R2 writes are not part of this fixture"); }),
    delete: vi.fn(async () => undefined),
    list: vi.fn(async () => ({ objects: [], truncated: false, delimitedPrefixes: [] })),
    createMultipartUpload: vi.fn(async () => { throw new Error("multipart upload is not part of this fixture"); }),
    resumeMultipartUpload: vi.fn(() => { throw new Error("multipart upload is not part of this fixture"); }),
  };
  // SAFETY: Worker tests reach only the null metadata lookup and asset paths.
  return fixture as R2Bucket;
}

function asTestFetcher(fetch: Fetcher["fetch"]): Fetcher {
  const fixture = { fetch };
  // SAFETY: Worker asset dispatch only invokes the binding's fetch method.
  return fixture as Fetcher;
}

function createEnv(assetFetch?: Fetcher): Env {
  // SAFETY: Worker tests exercise only the listed health/asset bindings.
  return {
    CAIL_LOG_ENV: "test",
    CSRF_COOKIE_PATH: "/site-studio",
    SITE_STUDIO_BUCKET: createTestBucket(),
    ASSETS: assetFetch,
  } as Env;
}

describe("mounted Worker dispatch", () => {
  it("normalizes a mounted API path before route matching", async () => {
    const response = await worker.fetch(
      new Request(`${BASE}/site-studio/api/health`),
      createEnv(),
      createExecutionContext(),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ status: "ok" });

    const rootResponse = await worker.fetch(
      new Request(`${BASE}/api/health`),
      createEnv(),
      createExecutionContext(),
    );
    expect(rootResponse.status).toBe(200);
  });

  it.each([
    ["preview", "/site-studio/preview/project-id/index.html", 401],
    ["published", "/site-studio/u/unknown/site/", 404],
  ])("keeps a mounted %s path out of the SPA fallback", async (_label, path, status) => {
    const assetFetch = vi.fn(async () => new Response("SPA", { status: 200 }));
    const response = await worker.fetch(
      new Request(`${BASE}${path}`),
      createEnv(asTestFetcher(assetFetch)),
      createExecutionContext(),
    );

    expect(response.status).toBe(status);
    expect(assetFetch).not.toHaveBeenCalled();
  });

  it("keeps the mounted retired /sites path out of the SPA fallback", async () => {
    const assetFetch = vi.fn(async () => new Response("SPA", { status: 200 }));
    const response = await worker.fetch(
      new Request(`${BASE}/site-studio/sites/legacy-owner/site/`),
      createEnv(asTestFetcher(assetFetch)),
      createExecutionContext(),
    );

    expect(response.status).toBe(404);
    expect(assetFetch).not.toHaveBeenCalled();
  });

  it("forwards a mounted root to the asset binding as the root path", async () => {
    const assetFetch = vi.fn(async (request: Request) => {
      expect(new URL(request.url).pathname).toBe("/");
      return new Response("<html>Site Studio</html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    });
    const response = await worker.fetch(
      new Request(`${BASE}/site-studio/`),
      createEnv(asTestFetcher(assetFetch)),
      createExecutionContext(),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(assetFetch).toHaveBeenCalledOnce();
  });
});

/**
 * The production release probes read health, the root page, and the anonymous
 * 401 envelope from workers.dev. They must keep passing, and a token presented
 * there must not authenticate.
 */
describe("workers.dev release probes", () => {
  const WORKERS_DEV = "https://site-studio-app.ailab-452.workers.dev";
  const VERSION_ID = "0b1c2d3e-4f50-4a61-8b72-93a4b5c6d7e8";
  let issuer: TestIdentityIssuer;

  beforeAll(async () => {
    issuer = await createTestIdentityIssuer({ kid: "probe", issuer: CAIL_CANONICAL_ISSUER });
  });

  function productionEnv(assetFetch?: Fetcher): Env {
    return {
      ...createEnv(assetFetch),
      CAIL_IDENTITY_JWKS: issuer.jwksJson,
      CAIL_IDENTITY_ISSUER: CAIL_CANONICAL_ISSUER,
      CAIL_CANONICAL_ORIGIN: "https://tools.ailab.gc.cuny.edu",
      CF_VERSION_METADATA: { id: VERSION_ID, tag: "", timestamp: "" },
    };
  }

  async function expectAuthenticationRequired(response: Response): Promise<void> {
    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "authentication_required",
        message: "Please sign in to continue.",
        launch: "/launch/site-studio",
      },
    });
  }

  it("serves health with the deployed version id", async () => {
    const response = await worker.fetch(
      new Request(`${WORKERS_DEV}/site-studio/api/health`),
      productionEnv(),
      createExecutionContext(),
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      status: "ok",
      product_id: "site-studio",
      version_id: VERSION_ID,
    });
  });

  it("serves the root page", async () => {
    const assetFetch = vi.fn(async () => new Response("<html>Site Studio</html>", {
      status: 200,
      headers: { "content-type": "text/html" },
    }));
    const response = await worker.fetch(
      new Request(`${WORKERS_DEV}/site-studio/`),
      productionEnv(asTestFetcher(assetFetch)),
      createExecutionContext(),
    );
    expect(response.status).toBe(200);
  });

  it("returns the anonymous 401 envelope with or without a presented token", async () => {
    await expectAuthenticationRequired(await worker.fetch(
      new Request(`${WORKERS_DEV}/site-studio/api/csrf`),
      productionEnv(),
      createExecutionContext(),
    ));

    const token = await issuer.mintIdentityJwt({
      audience: "cail:site-studio",
      subject: canonicalTestSubject("workers-dev-probe"),
    });
    await expectAuthenticationRequired(await worker.fetch(
      new Request(`${WORKERS_DEV}/site-studio/api/csrf`, {
        headers: { "X-CAIL-Identity-JWT": token },
      }),
      productionEnv(),
      createExecutionContext(),
    ));
  });
});
