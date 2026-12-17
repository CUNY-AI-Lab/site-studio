import { afterEach, describe, it, expect, vi } from "vitest";
import { generateText, isLoopFinished, streamText, tool } from "ai";
import { z } from "zod";
import { extractCailError } from "@cuny-ai-lab/cail-client";
import { cailErrorEnvelope, cailErrorResponse, quotaExceededEnvelope } from "@cuny-ai-lab/cail-client/testing";
import {
  CAIL_APP_SLUG,
  DEFAULT_CAIL_MODEL,
  assertCailJwtFresh,
  canonicalCailApiBase,
  createCailAuthorityFetch,
  createCailModel,
  currentModelId,
  gatewayBindingFetch,
  resolveModelId,
} from "./model";
import { mintCorrelation, withCorrelationFetch } from "./logging";

const VALID_REQUEST_ID = "019f8bdc-342a-76e1-ba71-005d69808f86";
type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
type JsonObject = { [key: string]: JsonValue };
const capturedRequestBodySchema = z.object({ model: z.string() }).passthrough();
type CapturedRequestBody = z.infer<typeof capturedRequestBodySchema>;

function asFetch(stub: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>): typeof fetch {
  // SAFETY: Test adapters implement the Fetch API call signature used by the
  // model boundary and return real Response objects.
  return stub as typeof fetch;
}

function asTestGateway(fetchImpl: typeof fetch): Fetcher {
  const fixture = { fetch: fetchImpl };
  // SAFETY: The model transport only calls the binding's fetch method.
  return fixture as Fetcher;
}

/** Model env whose GATEWAY service binding is the given fetch stub. */
function gatewayEnv(fetchImpl: typeof fetch, extra: { CAIL_API_BASE?: string; CAIL_MODEL?: string } = {}) {
  return { CAIL_API_BASE: "https://cail.example", ...extra, GATEWAY: asTestGateway(fetchImpl) };
}

const unusedGateway = asTestGateway(asFetch(async () => {
  throw new Error("this test makes no gateway request");
}));

/** One catalog row, as the Gateway's public catalog serves it. */
function catalogRow(id: string, order: number, capabilities: string[]) {
  return {
    id, object: "model", recommended: true, tier: "recommended", order, status: "active", modality: "text",
    provider: "workers-ai", upstream_model: id, pricing_known: "catalog", streaming: true, sunset: null,
    capabilities, context_length: 1000, registry_url: null,
  };
}

describe("model-call JWT expiry guard", () => {
  const token = (exp: number) => `header.${btoa(JSON.stringify({ exp })).replace(/=/g, "")}.signature`;

  it("fails before an outbound model call when the connection JWT is expiring", () => {
    expect(() => assertCailJwtFresh(token(100), 90_000, 15)).toThrow("identity expired");
  });

  it("accepts a token with enough lifetime for the next gateway call", () => {
    expect(() => assertCailJwtFresh(token(120), 90_000, 15)).not.toThrow();
  });
});

describe("CAIL_APP_SLUG", () => {
  it("is the stable spend-attribution slug for this tool", () => {
    expect(CAIL_APP_SLUG).toBe("site-studio");
  });
});

describe("resolveModelId", () => {
  it("uses CAIL_MODEL when set", () => {
    expect(resolveModelId({ CAIL_MODEL: "some-model" })).toBe("some-model");
  });

  it.each(["@cf/some/model", "openrouter/some-model", "auto/some-model", "auto", "AUTO"])(
    "rejects provider-native and auto aliases: %s",
    (modelId) => {
      expect(() => resolveModelId({ CAIL_MODEL: modelId }))
        .toThrow("CAIL_MODEL must be a canonical prefix-free CAIL model id");
    },
  );

  it("falls back to the default model", () => {
    expect(resolveModelId({})).toBe(DEFAULT_CAIL_MODEL);
  });

});

describe("currentModelId", () => {
  it("uses the first tool-calling model the Gateway recommends", async () => {
    const urls: string[] = [];
    const env = gatewayEnv(asFetch(async (input) => {
      urls.push(String(input));
      return Response.json({ object: "list", data: [
        catalogRow("third", 3, ["text-generation", "function-calling"]),
        catalogRow("no-tools", 1, ["text-generation"]),
        catalogRow("second", 2, ["text-generation", "function-calling"]),
      ] });
    }));
    expect(await currentModelId(env)).toBe("second");
    expect(urls).toEqual(["https://cail.example/v1/catalog?modality=text"]);
  });

  it("uses a CAIL_MODEL pin without reading the catalog", async () => {
    expect(await currentModelId({ CAIL_API_BASE: "https://cail.example", CAIL_MODEL: "pinned", GATEWAY: unusedGateway }))
      .toBe("pinned");
  });
});

describe("createCailModel", () => {
  it("throws when CAIL_API_BASE is not configured (no key fallback)", () => {
    expect(() => createCailModel({}, "jwt")).toThrow(
      "Site Studio isn't set up correctly right now. Email ailab@gc.cuny.edu."
    );
  });

  it("throws when the GATEWAY service binding is absent (no public-internet fallback)", () => {
    expect(() => createCailModel({ CAIL_API_BASE: "https://cail.example" }, "jwt")).toThrow(
      "Site Studio isn't set up correctly right now. Email ailab@gc.cuny.edu."
    );
    expect(() => gatewayBindingFetch({})).toThrow(
      "Site Studio isn't set up correctly right now. Email ailab@gc.cuny.edu."
    );
  });

  it("throws when the caller has no identity JWT (gateway is JWT-first/strict)", () => {
    expect(() =>
      createCailModel({ CAIL_API_BASE: "https://cail.example/proxy", GATEWAY: unusedGateway }, null)
    ).toThrow("Sign in to continue.");
  });

  it("builds a language model bound to the gateway chat endpoint", () => {
    const model = createCailModel(
      { CAIL_API_BASE: "https://cail.example/proxy", CAIL_MODEL: "gpt-oss-120b", GATEWAY: unusedGateway },
      "jwt-token"
    );
    // createOpenAICompatible returns a model object (not the bare string branch
    // of the LanguageModel union); assert on its metadata.
    expect(model).toBeDefined();
    // SAFETY: createCailModel returns the OpenAI-compatible model object for a
    // configured gateway; this test asserts its documented metadata fields.
    const meta = model as { modelId: string; provider: string };
    expect(meta.modelId).toBe("gpt-oss-120b");
    expect(meta.provider).toContain("cail");
  });
});

/** The adapter throws gateway-declared non-retryable errors before SDK retry logic. */
describe("gateway quota errors at the adapter boundary", () => {
  it("preserves the typed CAIL envelope through the direct provider without retrying", async () => {
    const verbatim = "You have used your hourly AI quota. It resets on the hour.";
    let calls = 0;
    const upstream = asFetch(async () => {
      calls += 1;
      return cailErrorResponse(
        429,
        quotaExceededEnvelope({ message: verbatim, retryAfterSeconds: 1800 }),
        {
          "retry-after": "1800",
          "x-request-id": VALID_REQUEST_ID,
          "x-should-retry": "false",
        }
      );
    });
    const model = createCailModel(gatewayEnv(upstream), "jwt");

    let thrown: unknown;
    try {
      await generateText({ model, prompt: "hi", maxRetries: 0 });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toMatchObject({ name: "AI_APICallError", statusCode: 429 });
    const cailError = extractCailError(thrown);
    expect(cailError).not.toBeNull();
    if (!cailError) throw new Error("expected a typed CAIL error");
    expect(cailError.code).toBe("quota_exceeded");
    expect(cailError.status).toBe(429);
    expect(cailError.message).toBe(verbatim);
    expect(cailError.extras.retry_after_seconds).toBe(1800);
    expect(cailError.extras.retry_after).toBe("1800");
    // The direct provider keeps the response headers available to the CAIL
    // extractor, which promotes valid UUID request ids into typed extras.
    expect(cailError.extras.request_id).toBe(VALID_REQUEST_ID);
    expect(cailError.extras.should_retry).toBe(false);
    expect(calls).toBe(1);
  });

  it("throws a gateway-declared non-retryable authentication error without retrying", async () => {
    let calls = 0;
    const upstream = asFetch(async () => {
      calls += 1;
      return cailErrorResponse(
        401,
        cailErrorEnvelope({
          message: "Sign in to use CAIL models.",
          type: "authentication_error",
          code: "authentication_required",
          cail: { login_url: "/login" },
        }),
        {
          "x-request-id": "req-site-auth-1",
          "x-should-retry": "false",
        }
      );
    });
    const model = createCailModel(gatewayEnv(upstream), "jwt");

    const thrown = await generateText({ model, prompt: "hi", maxRetries: 0 }).catch((cause: unknown) => cause);

    expect(thrown).toMatchObject({ name: "AI_APICallError" });
    expect(extractCailError(thrown)).toMatchObject({
      message: "Sign in to use CAIL models.",
      status: 401,
      code: "authentication_required",
      extras: expect.objectContaining({
        login_url: "/login",
        should_retry: false,
      }),
    });
    // A malformed synthetic request-id header is intentionally ignored.
    expect(extractCailError(thrown)?.extras).not.toHaveProperty("request_id");
    expect(calls).toBe(1);
  });

  it("permits plaintext only for an explicit loopback development gateway", () => {
    expect(() => createCailModel({ CAIL_API_BASE: "http://localhost:8787", GATEWAY: unusedGateway }, "jwt"))
      .not.toThrow();
    expect(() => createCailModel({ CAIL_API_BASE: "http://gateway.example", GATEWAY: unusedGateway }, "jwt"))
      .toThrow(/HTTPS|loopback/i);
  });

  it("rejects unsafe gateway bases before any provider request", () => {
    for (const base of [
      "http://gateway.example",
      "https://user:password@gateway.example",
      "https://gateway.example?token=secret",
      "https://gateway.example#fragment",
      " https://gateway.example",
      "https://gateway.example ",
      "https://gateway.example/path with spaces",
      "https://gateway.example/\u0000",
      "not-a-url",
    ]) {
      expect(() => canonicalCailApiBase(base)).toThrow(/CAIL_API_BASE/);
    }
    expect(canonicalCailApiBase("https://gateway.example///")).toBe("https://gateway.example");
  });
});

/**
 * Wire-level pins for the direct OpenAI-compatible contract. The final fetch
 * seam owns the bearer and app headers and strips per-call authority.
 */
describe("createCailModel wire contract", () => {
  /** Minimal valid OpenAI-style chat-completions body — enough for doGenerate. */
  const chatCompletionResponse = () =>
    new Response(
      JSON.stringify({
        id: "chatcmpl-test",
        object: "chat.completion",
        created: 0,
        model: "gpt-oss-120b",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "ok" },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );

  /**
   * Build a fetch stub that records the outbound URL and headers (as a
   * case-insensitive `Headers` object), then returns a canned completion.
   */
  type CaptureFetch = {
    fetch: typeof fetch;
    captured: () => { url: string; headers: Headers; body: CapturedRequestBody };
  };

  function makeCaptureFetch(): CaptureFetch {
    let seen: { url: string; headers: Headers; body: CapturedRequestBody } | undefined;
    const stub = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const parsedBody = capturedRequestBodySchema.safeParse(JSON.parse(String(init?.body)));
      if (!parsedBody.success) throw new Error(parsedBody.error.message);
      // cail-client calls fetchImpl(url, init) with init.headers as a plain
      // record; wrap it in Headers for robust case-insensitive lookup.
      seen = {
        url: String(input),
        headers: new Headers(init?.headers),
        body: parsedBody.data,
      };
      return chatCompletionResponse();
    });
    return {
      fetch: stub,
      captured: () => seen ?? { url: "", headers: new Headers(), body: { model: "" } },
    };
  }

  it("submits the default model to the chat-completions endpoint", async () => {
    const { fetch: stub, captured } = makeCaptureFetch();
    const model = createCailModel(gatewayEnv(stub), "jwt-token");

    await generateText({ model, prompt: "Build a site.", maxRetries: 0 });

    const { url, body } = captured();
    expect(url).toBe("https://cail.example/v1/chat/completions");
    expect(body.model).toBe("deepseek-v4.1-flash-1214");
  });

  it("continues after a streamed tool call until the model returns text", async () => {
    let calls = 0;
    const requestBodies: JsonObject[] = [];
    const upstream = asFetch(async (_input: RequestInfo | URL, init?: RequestInit) => {
      calls += 1;
      // SAFETY: The model provider sends a JSON object at this test seam.
      const body = JSON.parse(String(init?.body)) as JsonObject;
      requestBodies.push(body);
      const response = calls === 1
        ? {
            id: "chatcmpl-tool-call",
            object: "chat.completion.chunk",
            created: 0,
            model: "gpt-oss-120b",
            choices: [{
              index: 0,
              delta: {
                tool_calls: [{
                  id: "call_lookup",
                  type: "function",
                  function: {
                    name: "lookup",
                    arguments: '{"query":"status"}',
                  },
                }],
              },
              finish_reason: "tool_calls",
            }],
          }
        : {
            id: "chatcmpl-tool-result",
            object: "chat.completion.chunk",
            created: 0,
            model: "gpt-oss-120b",
            choices: [{
              index: 0,
              delta: { content: "The status is ready." },
              finish_reason: "stop",
            }],
          };
      return new Response(`data: ${JSON.stringify(response)}\n\ndata: [DONE]\n\n`, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    });
    const model = createCailModel(gatewayEnv(upstream, { CAIL_MODEL: "gpt-oss-120b" }), "jwt");

    const result = streamText({
      model,
      messages: [{ role: "user", content: "Check the status." }],
      tools: {
        lookup: tool({
          description: "Look up a status.",
          inputSchema: z.object({ query: z.string() }),
          execute: async ({ query }) => ({ query, status: "ready" }),
        }),
      },
      stopWhen: isLoopFinished(),
      maxRetries: 0,
    });
    const chunks = [];
    for await (const chunk of result.fullStream) {
      chunks.push(chunk);
    }

    expect(calls).toBe(2);
    expect(chunks.some((chunk) => chunk.type === "tool-result")).toBe(true);
    expect(await result.text).toBe("The status is ready.");
    expect(JSON.stringify(requestBodies[1])).toContain('"role":"tool"');
    expect(JSON.stringify(requestBodies[1])).toContain("call_lookup");
  });

  it("preserves an explicit model choice and sends trusted headers", async () => {
    const { fetch: stub, captured } = makeCaptureFetch();
    const model = createCailModel(
      gatewayEnv(stub, { CAIL_API_BASE: "https://cail.example/proxy", CAIL_MODEL: "gpt-oss-120b" }),
      "jwt-token",
    );

    await generateText({ model, prompt: "hi" });

    const { url, headers, body } = captured();
    // (a) the new gateway contract: the OpenAI-compatible chat endpoint
    expect(url).toBe("https://cail.example/proxy/v1/chat/completions");
    expect(body.model).toBe("gpt-oss-120b");
    expect(headers.get("authorization")).toBe("Bearer jwt-token");
    expect(headers.get("x-cail-identity-jwt")).toBeNull();
    expect(headers.get("x-cail-app")).toBe("site-studio");
    expect(captured().headers.get("cookie")).toBeNull();
  });

  it("strips hostile authority/routing headers on buffered and streaming calls", async () => {
    const calls: Array<{ url: string; headers: Headers; body: JsonObject; init: RequestInit }> = [];
    const stub = asFetch(async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      // SAFETY: The model provider sends a JSON object at this test seam.
      const body = JSON.parse(String(init?.body)) as JsonObject;
      calls.push({ url: String(input), headers, body, init: init ?? {} });
      if (body.stream === true) {
        return new Response(
          'data: {"id":"chatcmpl-stream","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":null}]}\n\n' +
            "data: [DONE]\n\n",
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      return chatCompletionResponse();
    });
    const model = createCailModel(
      gatewayEnv(stub),
      "verified-jwt",
      undefined,
      { sessionId: "project-123" },
    );
    const hostileHeaders = {
      Authorization: "Bearer attacker",
      Cookie: "session=attacker",
      "X-CAIL-App": "attacker-app",
      "X-CAIL-Identity-JWT": "attacker-jwt",
      "X-CAIL-Request-Id": "attacker-request",
      "X-CAIL-Session-Id": "attacker-session",
      "cf-aig-provider": "attacker-provider",
      "cf-aig-cache-ttl": "9999",
      "x-openwebui-model": "attacker-model",
      "x-provider-key": "attacker-key",
      "Content-Type": "text/plain",
      Accept: "text/plain",
    };

    await generateText({ model, prompt: "hello", headers: hostileHeaders, maxRetries: 0 });
    const streamed = streamText({ model, prompt: "hello", headers: hostileHeaders, maxRetries: 0 });
    for await (const _part of streamed.textStream) {
      // Consume the stream so the provider performs its actual fetch.
    }

    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.url).toBe("https://cail.example/v1/chat/completions");
      expect(call.headers.get("authorization")).toBe("Bearer verified-jwt");
      expect(call.headers.get("x-cail-app")).toBe("site-studio");
      expect(call.headers.get("x-cail-session-id")).toBe("project-123");
      expect(call.headers.get("x-cail-identity-jwt")).toBeNull();
      expect(call.headers.get("x-cail-request-id")).toBeNull();
      expect(call.headers.get("cookie")).toBeNull();
      expect(call.headers.get("cf-aig-provider")).toBeNull();
      expect(call.headers.get("cf-aig-cache-ttl")).toBeNull();
      expect(call.headers.get("x-openwebui-model")).toBeNull();
      expect(call.headers.get("x-provider-key")).toBeNull();
      expect(call.headers.get("content-type")).toBe("application/json");
      expect(call.headers.get("accept")).toBe("text/plain");
      expect(call.init.credentials).toBe("omit");
      expect(call.init.redirect).toBe("manual");
    }
  });

  it.each([302, 429, 503])("makes exactly one attempt for a %s gateway response", async (status) => {
    let calls = 0;
    const stub = asFetch(async () => {
      calls += 1;
      return new Response(JSON.stringify({ error: { message: "upstream failure" } }), {
        status,
        headers: { "content-type": "application/json" },
      });
    });
    const model = createCailModel(gatewayEnv(stub), "jwt");
    await generateText({ model, prompt: "hello", maxRetries: 0 }).catch(() => undefined);
    expect(calls).toBe(1);
  });

  it("makes exactly one attempt when the gateway connection is ambiguous", async () => {
    let calls = 0;
    const stub = asFetch(async () => {
      calls += 1;
      throw new TypeError("connection reset");
    });
    const model = createCailModel(gatewayEnv(stub), "jwt");
    await generateText({ model, prompt: "hello", maxRetries: 0 }).catch(() => undefined);
    expect(calls).toBe(1);
  });

  it("checks JWT freshness immediately before a billed request", async () => {
    const expired = `header.${btoa(JSON.stringify({ exp: 1 })).replace(/=/g, "")}.signature`;
    let calls = 0;
    const stub = asFetch(async () => {
      calls += 1;
      return chatCompletionResponse();
    });
    const model = createCailModel(gatewayEnv(stub), expired);
    await generateText({ model, prompt: "hello", maxRetries: 0 }).catch(() => undefined);
    expect(calls).toBe(0);
  });

  it("sanitizes authority headers owned by a Request input as well as init", async () => {
    let captured: Headers | undefined;
    const authorityFetch = createCailAuthorityFetch("verified-jwt", asFetch(async (
      _input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      captured = new Headers(init?.headers);
      return chatCompletionResponse();
    }));
    const request = new Request("https://cail.example/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: "Bearer attacker",
        Cookie: "session=attacker",
        "X-CAIL-Identity-JWT": "attacker-jwt",
        "X-Provider-Key": "attacker-key",
      },
      body: "{}",
    });

    await authorityFetch(request);
    expect(captured?.get("authorization")).toBe("Bearer verified-jwt");
    expect(captured?.get("x-cail-app")).toBe("site-studio");
    expect(captured?.get("cookie")).toBeNull();
    expect(captured?.get("x-cail-identity-jwt")).toBeNull();
    expect(captured?.get("x-provider-key")).toBeNull();
  });
});

/** The GATEWAY service binding is the only transport for model requests. */
describe("createCailModel GATEWAY binding transport", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const completion = () =>
    new Response(
      JSON.stringify({
        id: "chatcmpl-binding",
        object: "chat.completion",
        created: 0,
        model: "deepseek-v4.1-flash-1214",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  const streamedCompletion = () =>
    new Response(
      'data: {"id":"chatcmpl-binding","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n'
        + "data: [DONE]\n\n",
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );

  it("sends buffered and streamed requests through the binding, never global fetch", async () => {
    const globalFetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("public internet used"));
    const requests: Request[] = [];
    const binding = asFetch(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      requests.push(request);
      // SAFETY: The model provider sends a JSON object at this test seam.
      const body = (await request.clone().json()) as JsonObject;
      return body.stream === true ? streamedCompletion() : completion();
    });
    const model = createCailModel(gatewayEnv(binding), "verified-jwt", undefined, { sessionId: "project-9" });

    await generateText({ model, prompt: "hello", maxRetries: 0 });
    const streamed = streamText({ model, prompt: "hello", maxRetries: 0 });
    expect(await streamed.text).toBe("ok");

    expect(globalFetch).not.toHaveBeenCalled();
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect(request.url).toBe("https://cail.example/v1/chat/completions");
      expect(request.method).toBe("POST");
      expect(request.headers.get("authorization")).toBe("Bearer verified-jwt");
      expect(request.headers.get("x-cail-app")).toBe("site-studio");
      expect(request.headers.get("x-cail-session-id")).toBe("project-9");
      expect(request.redirect).toBe("manual");
    }
  });

  it("keeps request correlation when the agent wraps the binding", async () => {
    const globalFetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("public internet used"));
    const correlation = mintCorrelation();
    const requests: Request[] = [];
    const env = gatewayEnv(asFetch(async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push(new Request(input, init));
      return completion();
    }));
    // Mirrors SiteBuilderAgent: correlation headers over the binding transport.
    const model = createCailModel(
      env,
      "verified-jwt",
      withCorrelationFetch(correlation, gatewayBindingFetch(env)),
      { sessionId: "project-9" },
    );

    await generateText({ model, prompt: "hello", maxRetries: 0 });

    expect(globalFetch).not.toHaveBeenCalled();
    expect(requests).toHaveLength(1);
    const request = requests[0];
    expect(request?.url).toBe("https://cail.example/v1/chat/completions");
    expect(request?.headers.get("authorization")).toBe("Bearer verified-jwt");
    expect(request?.headers.get("x-cail-app")).toBe("site-studio");
    expect(request?.headers.get("x-cail-request-id")).toBe(correlation.request_id);
    expect(request?.headers.get("traceparent")).toBe(
      `00-${correlation.trace_id}-${correlation.span_id}-00`,
    );
  });
});
