import { test } from "node:test";
import assert from "node:assert/strict";
import {
  acceptChatCompletion, assistantPayloadUsable, completionChunkUsable,
  computeCredits, deriveConversationSessionId, estimateTokens, filterBody, generatedBytes,
  OPENCODE_USER_AGENT, prepareUpstream, readUsage, teeSseUsage,
  type StreamEnd,
} from "../src/proxy.js";
import type { BackendModel, Catalog, Provider } from "../src/catalog.js";

const PRICE = { input_per_1m_credits: 1_000_000, output_per_1m_credits: 4_000_000 };

test("credits charge input and output at the tier price", () => {
  // 1 credit per input token, 4 per output token at this tier.
  assert.equal(computeCredits(PRICE, 5_000, 0), 5_000);
  assert.equal(computeCredits(PRICE, 0, 1_000), 4_000);
  assert.equal(computeCredits(PRICE, 5_000, 1_000), 9_000);
});

test("the unit is fine enough that ceil() does not distort a small request", () => {
  // The failure this guards: at a coarse unit a 5k-token request rounds up by
  // multiples, and agent traffic is all small requests (design §4.4.1).
  const exact = (5_000 * PRICE.input_per_1m_credits) / 1_000_000;
  const charged = computeCredits(PRICE, 5_000, 0);
  assert.ok((charged - exact) / exact < 0.001, `rounding error too large: ${charged} vs ${exact}`);
});

test("unknown params are dropped", () => {
  const out = filterBody(
    { model: "x", messages: [], some_bogus_param: 1, temperature: 0.5 },
    ["model", "messages", "temperature"],
  );
  assert.deepEqual(out, { model: "x", messages: [], temperature: 0.5 });
});

test("reads DeepSeek's cache split out of usage", () => {
  const u = readUsage({
    usage: {
      prompt_tokens: 3476, completion_tokens: 8,
      prompt_cache_hit_tokens: 3456, prompt_cache_miss_tokens: 20,
    },
  });
  assert.deepEqual(u, { inputTokens: 3476, cachedInputTokens: 3456, outputTokens: 8 });
});

test("reads OpenAI's cached_tokens shape too", () => {
  const u = readUsage({
    usage: { prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 64 } },
  });
  assert.equal(u!.cachedInputTokens, 64);
});

function sse(...events: string[]) {
  const body = events.map((e) => `data: ${e}\n\n`).join("");
  return new ReadableStream<Uint8Array>({
    start(c) { c.enqueue(new TextEncoder().encode(body)); c.close(); },
  });
}
async function drain(s: ReadableStream<Uint8Array>) {
  let out = ""; const r = s.getReader();
  for (;;) { const { done, value } = await r.read(); if (done) break; out += new TextDecoder().decode(value); }
  return out;
}

test("streams through chunk by chunk and tees the usage frame", async () => {
  let seen: any = null;
  const out = await drain(teeSseUsage(
    sse('{"choices":[{"delta":{"content":"hi"}}]}',
        '{"choices":[{"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":2}}',
        "[DONE]"),
    { dropUsageOnlyFrame: false, onUsage: (u) => { seen = u; }, onEnd: () => {} },
  ));
  assert.deepEqual(seen, { inputTokens: 10, cachedInputTokens: 0, outputTokens: 2 });
  assert.ok(out.includes('"content":"hi"'));
  assert.ok(out.includes("[DONE]"));
});

test("swallows the usage-only frame the gateway asked for, keeps the rest", async () => {
  // OpenAI emits an extra choices:[] frame when include_usage is injected. A
  // client that never set stream_options must not receive it.
  const out = await drain(teeSseUsage(
    sse('{"choices":[{"delta":{"content":"hi"}}]}',
        '{"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":2}}',
        "[DONE]"),
    { dropUsageOnlyFrame: true, onUsage: () => {}, onEnd: () => {} },
  ));
  assert.ok(out.includes('"content":"hi"'));
  assert.ok(!out.includes('"usage"'), "usage-only frame should be dropped");
  assert.ok(out.includes("[DONE]"));
});

test("keeps a usage frame that also carries content (DeepSeek's shape)", async () => {
  // DeepSeek rides usage on the last NORMAL chunk; dropping it would eat output.
  const out = await drain(teeSseUsage(
    sse('{"choices":[{"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1}}'),
    { dropUsageOnlyFrame: true, onUsage: () => {}, onEnd: () => {} },
  ));
  assert.ok(out.includes('"finish_reason":"stop"'), "must not drop a frame carrying choices");
});

test("reassembles events split across chunk boundaries", async () => {
  const parts = ['data: {"choices":[],"usa', 'ge":{"prompt_tokens":7,"completion_tokens":1}}\n\n'];
  let seen: any = null;
  await drain(teeSseUsage(
    new ReadableStream<Uint8Array>({
      start(c) { for (const p of parts) c.enqueue(new TextEncoder().encode(p)); c.close(); },
    }),
    { dropUsageOnlyFrame: false, onUsage: (u) => { seen = u; }, onEnd: () => {} },
  ));
  assert.equal(seen?.inputTokens, 7);
});

// ── how a stream ends ───────────────────────────────────────────────────────
// Billing hangs off `onEnd`, so "exactly once, whichever way it ends" is the
// property that matters. It used to hang off a flush(), which a hung-up client
// never reaches.

test("appends a trailer only after a clean end", async () => {
  const out = await drain(teeSseUsage(
    sse('{"choices":[{"delta":{"content":"hi"}}]}', "[DONE]"),
    {
      dropUsageOnlyFrame: false,
      onUsage: () => {},
      onEnd: () => {},
      trailer: (generated) => `: teamclu-credits ${generated}\n\n`,
    },
  ));
  assert.ok(out.includes("[DONE]"));
  // Before `[DONE]`: the OpenAI SDK stops reading at that sentinel.
  assert.match(out, /: teamclu-credits 2\n\ndata: \[DONE\]\n\n$/);
});

test("appends a trailer at close when the stream has no DONE sentinel", async () => {
  const out = await drain(teeSseUsage(
    new Response('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n').body!,
    {
      dropUsageOnlyFrame: false,
      onUsage: () => {},
      onEnd: () => {},
      trailer: (generated) => `: teamclu-credits ${generated}\n\n`,
    },
  ));
  assert.equal(out.includes("[DONE]"), false);
  assert.match(out, /: teamclu-credits 2\n\n$/);
});

test("does not append a trailer when the consumer hangs up", async () => {
  const enc = new TextEncoder();
  const upstream = new ReadableStream<Uint8Array>({
    pull(c) { c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"abc"}}]}\n\n')); },
  }, { highWaterMark: 0 });
  const reader = teeSseUsage(upstream, {
    dropUsageOnlyFrame: false,
    onUsage: () => {},
    onEnd: () => {},
    trailer: () => ": teamclu-credits 1\n\n",
  }).getReader();
  const first = await reader.read();
  await reader.cancel();
  const text = new TextDecoder().decode(first.value);
  assert.equal(text.includes("teamclu-credits"), false);
});

test("reports a clean end once, with what was generated", async () => {
  const ends: StreamEnd[] = [];
  await drain(teeSseUsage(
    sse('{"choices":[{"delta":{"content":"hello"}}]}', '{"choices":[{"delta":{"content":"!"}}]}', "[DONE]"),
    { dropUsageOnlyFrame: false, onUsage: () => {}, onEnd: (e) => ends.push(e) },
  ));
  assert.deepEqual(ends, [{ outcome: "complete", generatedBytes: 6 }]);
});

test("a consumer that hangs up ends the stream as cancelled, and stops the upstream", async () => {
  let upstreamCancelled = false;
  const enc = new TextEncoder();
  const upstream = new ReadableStream<Uint8Array>({
    pull(c) { c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"abc"}}]}\n\n')); },
    // The old cancel() called upstream.cancel() on a stream its own reader had
    // locked, which only rejects: the upstream kept generating.
    cancel() { upstreamCancelled = true; },
  }, { highWaterMark: 0 });

  const ends: StreamEnd[] = [];
  const reader = teeSseUsage(upstream, {
    dropUsageOnlyFrame: false, onUsage: () => {}, onEnd: (e) => ends.push(e),
  }).getReader();
  await reader.read();
  await reader.cancel();
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(ends.length, 1, "onEnd must fire exactly once");
  assert.equal(ends[0].outcome, "cancelled");
  assert.ok(ends[0].generatedBytes >= 3, "what streamed before the hang-up is what gets billed");
  assert.ok(upstreamCancelled, "the cancel has to reach the upstream body");
});

test("an upstream that dies mid-stream ends it as errored", async () => {
  const enc = new TextEncoder();
  let n = 0;
  const upstream = new ReadableStream<Uint8Array>({
    pull(c) {
      if (n++ === 0) c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"ab"}}]}\n\n'));
      else c.error(new Error("ECONNRESET"));
    },
  });
  const ends: StreamEnd[] = [];
  await assert.rejects(drain(teeSseUsage(upstream, {
    dropUsageOnlyFrame: false, onUsage: () => {}, onEnd: (e) => ends.push(e),
  })));
  assert.deepEqual(ends, [{ outcome: "errored", generatedBytes: 2 }]);
});

test("generated bytes count reasoning and tool calls, in UTF-8", () => {
  // The upstream bills all of these as completion tokens.
  assert.equal(generatedBytes({ choices: [{ delta: { content: "ab", reasoning_content: "cde" } }] }), 5);
  assert.equal(generatedBytes({
    choices: [{ delta: { tool_calls: [{ function: { name: "get", arguments: '{"a":1}' } }] } }],
  }), 3 + 7);
  // Non-streamed responses carry `message` instead of `delta`.
  assert.equal(generatedBytes({ choices: [{ message: { content: "abcd" } }] }), 4);
  // A CJK character is one UTF-16 unit but three bytes. Counting units would
  // price Chinese output at a third of English.
  assert.equal(generatedBytes({ choices: [{ delta: { content: "你好" } }] }), 6);
  assert.equal(generatedBytes({ choices: [], usage: {} }), 0);
  assert.equal(generatedBytes(null), 0);
});

test("the token estimate rounds up", () => {
  assert.equal(estimateTokens(0), 0);
  assert.equal(estimateTokens(1), 1);
  assert.equal(estimateTokens(6), 2);
  assert.equal(estimateTokens(7), 3);
});

test("usable content is text, reasoning text, or a tool call", () => {
  assert.equal(assistantPayloadUsable({ content: "hello" }), true);
  assert.equal(assistantPayloadUsable({ content: "  \n" }), false);
  assert.equal(assistantPayloadUsable({ reasoning_content: "planning" }), true);
  assert.equal(assistantPayloadUsable({ reasoning: "planning" }), true);
  assert.equal(assistantPayloadUsable({ reasoning_text: "planning" }), true);
  assert.equal(assistantPayloadUsable({ reasoning: { text: "hidden" } }), false);
  assert.equal(assistantPayloadUsable({
    reasoning_details: [{ type: "reasoning.text", text: "planning" }],
  }), true);
  assert.equal(assistantPayloadUsable({
    reasoning_details: [{ type: "reasoning.encrypted", data: "opaque" }],
  }), false);
  assert.equal(assistantPayloadUsable({
    tool_calls: [{ id: "call_1", function: { name: "bash", arguments: "" } }],
  }), true);
  assert.equal(assistantPayloadUsable({ content: null }), false);
  assert.equal(completionChunkUsable({
    choices: [{ delta: {}, finish_reason: "stop" }],
    usage: { prompt_tokens: 10, completion_tokens: 133 },
  }), false);
  assert.equal(completionChunkUsable({
    choices: [{ message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
  }), true);
});

test("a stream is released at the first usable event and keeps its tail", async () => {
  let releaseTail: (() => void) | undefined;
  const tail = new Promise<void>((resolve) => { releaseTail = resolve; });
  const enc = new TextEncoder();
  let pulls = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      pulls += 1;
      if (pulls === 1) {
        controller.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n'));
        return;
      }
      await tail;
      controller.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"!"},"finish_reason":"stop"}]}\n\n'));
      controller.close();
    },
  });
  const accepted = await Promise.race([
    acceptChatCompletion(new Response(body, { status: 200 }), true),
    new Promise<Response | null>((_, reject) => {
      setTimeout(() => reject(new Error("buffered past the first usable event")), 200);
    }),
  ]);
  assert.ok(accepted);
  releaseTail!();
  const text = await accepted.text();
  assert.match(text, /"content":"Hi"/);
  assert.match(text, /"content":"!"/);
});

test("a finished stream with usage and no usable content is refused", async () => {
  const enc = new TextEncoder();
  const raw = [
    'data: {"choices":[{"delta":{"content":null},"finish_reason":"stop"}],"usage":{"prompt_tokens":20,"completion_tokens":133}}\n\n',
    "data: [DONE]\n\n",
  ].join("");
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(enc.encode(raw));
      controller.close();
    },
  });
  assert.equal(await acceptChatCompletion(new Response(body, { status: 200 }), true), null);
});

test("a json completion with no assistant content is refused", async () => {
  const body = {
    choices: [{ message: { role: "assistant", content: "" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 4, completion_tokens: 8 },
  };
  const accepted = await acceptChatCompletion(Response.json(body), false);
  assert.equal(accepted, null);
});

test("prepareUpstream injects stable x-opencode-session and User-Agent for OpenCode Go", () => {
  const opencodeProvider: Provider = {
    api_base: "https://opencode.ai/inference/go/openai/v1",
    api_key_env: "OPENCODE_GO_API_KEY",
    usage_mode: "always",
    usage_probe: { kind: "opencode_go" },
  };
  const dashscopeProvider: Provider = {
    api_base: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    api_key_env: "DASHSCOPE_API_KEY",
    usage_mode: "needs_stream_options",
  };
  const backend: BackendModel = { provider: "opencode_go", upstream_model: "deepseek-v4.1-flash" };
  const cat = {
    providers: { opencode_go: opencodeProvider, dashscope: dashscopeProvider },
    backend_models: { "opencode-ds": backend },
    public_models: {},
    image_models: {},
    default_supported_params: ["model", "messages", "stream"],
    default_image_params: [],
  } as Catalog;

  const ac = new AbortController();
  const turn1 = prepareUpstream(
    cat,
    opencodeProvider,
    "opencode-ds",
    backend,
    {
      model: "default",
      messages: [
        { role: "system", content: "You are helpful." },
        { role: "user", content: "Refactor auth.ts" },
      ],
    },
    "oc_sk_test",
    ac.signal,
    { teamId: "team-1", actorId: "actor-1" },
  );
  const turn2 = prepareUpstream(
    cat,
    opencodeProvider,
    "opencode-ds",
    backend,
    {
      model: "default",
      messages: [
        { role: "system", content: "You are helpful." },
        { role: "user", content: "Refactor auth.ts" },
        { role: "assistant", content: "Sure, looking at auth.ts..." },
        { role: "user", content: "Now add tests." },
      ],
    },
    "oc_sk_test",
    ac.signal,
    { teamId: "team-1", actorId: "actor-1" },
  );
  const otherChat = prepareUpstream(
    cat,
    opencodeProvider,
    "opencode-ds",
    backend,
    {
      model: "default",
      messages: [{ role: "user", content: "Explain DNS" }],
    },
    "oc_sk_test",
    ac.signal,
    { teamId: "team-1", actorId: "actor-1" },
  );

  const h1 = turn1.init.headers as Record<string, string>;
  const h2 = turn2.init.headers as Record<string, string>;
  const hOther = otherChat.init.headers as Record<string, string>;
  assert.equal(h1["User-Agent"], OPENCODE_USER_AGENT);
  assert.match(h1["x-opencode-session"], /^tc-sess-[0-9a-f]{24}$/);
  assert.equal(h1["x-opencode-session"], h2["x-opencode-session"], "multi-turn conversation keeps same session ID");
  assert.notEqual(h1["x-opencode-session"], hOther["x-opencode-session"], "distinct conversations get distinct IDs");

  // Explicit inbound session ID is preserved verbatim.
  assert.equal(
    deriveConversationSessionId({ messages: [] }, { teamId: "t", actorId: "a", sessionId: "sess-explicit-42" }),
    "sess-explicit-42",
  );

  // Non-OpenCode providers do not receive OpenCode headers.
  const ds = prepareUpstream(
    cat,
    dashscopeProvider,
    "ds",
    { provider: "dashscope", upstream_model: "deepseek-v4.1-flash" },
    { model: "default", messages: [{ role: "user", content: "hi" }] },
    "sk-ds",
    ac.signal,
    { teamId: "team-1", actorId: "actor-1" },
  );
  const hDs = ds.init.headers as Record<string, string>;
  assert.equal(hDs["x-opencode-session"], undefined);
});
