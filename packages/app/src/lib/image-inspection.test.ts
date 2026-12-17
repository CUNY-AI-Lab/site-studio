import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { cailErrorEnvelope, cailErrorResponse } from "@cuny-ai-lab/cail-client/testing";
import {
  DEFAULT_CAIL_IMAGE_CLASSIFIER,
  inspectImage,
  resolveImageClassifierId,
  type ImageInspectionOptions,
} from "./image-inspection";

const BASE = "https://cail.example/proxy";
const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const PNG_BYTES = Uint8Array.from(atob(PNG_BASE64), (character) => character.charCodeAt(0));
type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
const inspectionBodySchema = z.object({
  model: z.string(),
  messages: z.array(z.object({
    content: z.union([
      z.string(),
      z.array(z.object({
        type: z.string(),
        text: z.string().optional(),
        image_url: z.object({ url: z.string() }).optional(),
      })),
    ]),
  })),
});

function json(body: JsonValue, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function asTestGateway(fetchImpl: typeof fetch): Fetcher {
  const fixture = { fetch: fetchImpl };
  // SAFETY: Image inspection only calls the binding's fetch method.
  return fixture as Fetcher;
}

/** Image env whose GATEWAY service binding is the given fetch stub. */
function gatewayEnv(fetchImpl: typeof fetch) {
  return { CAIL_API_BASE: BASE, GATEWAY: asTestGateway(fetchImpl) };
}

function captureFetch(response: () => Response) {
  let request: { url: string; init: RequestInit } | undefined;
  let calls = 0;
  const fetchImpl: typeof fetch = async (input, init) => {
    calls += 1;
    request = { url: String(input), init: init ?? {} };
    return response();
  };
  return {
    env: gatewayEnv(fetchImpl),
    request: () => request,
    calls: () => calls,
  };
}

function options(abortSignal?: AbortSignal): ImageInspectionOptions {
  return { sessionId: "project-1", abortSignal };
}

describe("inspectImage", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("uses the first vision model the Gateway recommends when nothing is pinned", async () => {
    const row = (id: string, order: number, capabilities: string[]) => ({
      id, object: "model", recommended: true, tier: "recommended", order, status: "active", modality: "text",
      provider: "workers-ai", upstream_model: id, pricing_known: "catalog", streaming: true, sunset: null,
      capabilities, context_length: 1000, registry_url: null,
    });
    const models: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      if (String(input).startsWith(`${BASE}/v1/catalog`)) {
        return json({ object: "list", data: [
          row("text-only", 1, ["text-generation"]),
          row("sees", 2, ["text-generation", "vision"]),
        ] });
      }
      models.push(inspectionBodySchema.parse(JSON.parse(String(init?.body))).model);
      return json({
        id: "chatcmpl-inspect",
        object: "chat.completion",
        choices: [{ index: 0, message: { role: "assistant", content: "A poster." }, finish_reason: "stop" }],
      });
    };
    const result = await inspectImage(gatewayEnv(fetchImpl), "jwt-token", PNG_BYTES, options());
    expect(result).toMatchObject({ ok: true, observation: "A poster." });
    expect(models).toEqual(["sees"]);
  });

  it.each(["@cf/deepseek-ai/deepseek-v4.1-flash-1214", "openai/deepseek-v4.1-flash-1214", "auto/deepseek-v4.1-flash-1214"])(
    "rejects provider-native and auto aliases for the classifier: %s",
    (modelId) => {
      expect(() => resolveImageClassifierId({ CAIL_IMAGE_CLASSIFIER: modelId }))
        .toThrow("canonical prefix-free CAIL model id");
    },
  );

  it("sends actual image bytes through the configured vision model and returns text", async () => {
    const capture = captureFetch(() => json({
      id: "chatcmpl-inspect",
      object: "chat.completion",
      choices: [{
        index: 0,
        message: { role: "assistant", content: "A blue academic poster beside a wooden desk." },
        finish_reason: "stop",
      }],
    }));

    const globalFetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("public internet used"));
    const result = await inspectImage(
      { ...capture.env, CAIL_IMAGE_CLASSIFIER: DEFAULT_CAIL_IMAGE_CLASSIFIER },
      "jwt-token",
      PNG_BYTES,
      options(),
    );

    expect(result).toEqual({
      ok: true,
      observation: "A blue academic poster beside a wooden desk.",
      contentType: "image/png",
    });
    expect(globalFetch).not.toHaveBeenCalled();
    const request = capture.request();
    expect(request?.url).toBe(`${BASE}/v1/chat/completions`);
    expect(new Headers(request?.init.headers).get("authorization")).toBe("Bearer jwt-token");
    expect(new Headers(request?.init.headers).get("x-cail-session-id")).toBe("project-1");
    const parsedBody = inspectionBodySchema.safeParse(JSON.parse(String(request?.init.body)));
    expect(parsedBody.success).toBe(true);
    if (!parsedBody.success) throw new Error(parsedBody.error.message);
    const body = parsedBody.data;
    expect(body.model).toBe(DEFAULT_CAIL_IMAGE_CLASSIFIER);
    const content = body.messages[1]?.content;
    if (!Array.isArray(content)) throw new Error("expected image content parts");
    expect(content).toEqual(expect.arrayContaining([
      { type: "text", text: "Describe this image for the site builder." },
      { type: "image_url", image_url: { url: `data:image/png;base64,${PNG_BASE64}` } },
    ]));
  });

  it("is unavailable without the GATEWAY binding and makes no request", async () => {
    const globalFetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("public internet used"));
    const result = await inspectImage({ CAIL_API_BASE: BASE }, "jwt-token", PNG_BYTES, options());
    expect(result).toEqual({ ok: false, message: "Image inspection is not configured right now." });
    expect(globalFetch).not.toHaveBeenCalled();
  });

  it("rejects invalid and oversized bytes before making a model request", async () => {
    const capture = captureFetch(() => json({}));
    const invalid = await inspectImage(capture.env, "jwt-token", new Uint8Array([1, 2, 3]), options());
    expect(invalid).toEqual({ ok: false, message: "That file is not a supported image." });

    const oversized = new Uint8Array(10 * 1024 * 1024 + 1);
    oversized.set(PNG_BYTES);
    const tooLarge = await inspectImage(capture.env, "jwt-token", oversized, options());
    expect(tooLarge).toEqual({ ok: false, message: "Images must be 10MB or smaller." });
    expect(capture.calls()).toBe(0);
  });

  it("passes the active abort signal to a pending request and does not hide cancellation", async () => {
    const controller = new AbortController();
    let calls = 0;
    let seenSignal: AbortSignal | undefined;
    let started!: () => void;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    const fetchImpl: typeof fetch = async (_input, init) => {
      calls += 1;
      seenSignal = init?.signal ?? undefined;
      started();
      const signal = init?.signal;
      if (!signal) throw new Error("Expected request cancellation signal");
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    };
    const env = { ...gatewayEnv(fetchImpl), CAIL_IMAGE_CLASSIFIER: "pinned-vision-model" };
    const inspecting = inspectImage(env, "jwt-token", PNG_BYTES, options(controller.signal));
    await ready;
    controller.abort(new DOMException("Stopped", "AbortError"));

    await expect(inspecting).rejects.toThrow("Stopped");
    expect(seenSignal).toBe(controller.signal);
    expect(calls).toBe(1);
  });

  it("returns a sanitized failure for provider errors", async () => {
    const capture = captureFetch(() => new Response("private provider detail", { status: 500 }));
    const result = await inspectImage(capture.env, "jwt-token", PNG_BYTES, options());
    expect(result).toEqual({ ok: false, message: "Image inspection failed. Try again in a moment." });
  });

  it.each([
    [429, "quota_exceeded", "rate_limit_error", "Your monthly AI allowance is used up."],
    [401, "authentication_required", "authentication_error", "Sign in again to continue."],
  ])("preserves a Gateway %s decision through the AI SDK", async (status, code, type, message) => {
    const capture = captureFetch(() => cailErrorResponse(status, cailErrorEnvelope({ code, type, message })));
    const result = await inspectImage(capture.env, "jwt-token", PNG_BYTES, options());

    expect(result).toEqual({ ok: false, message });
    expect(capture.calls()).toBe(1);
  });
});
