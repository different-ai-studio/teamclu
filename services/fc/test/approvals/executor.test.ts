import { test } from "node:test";
import assert from "node:assert/strict";
import { executeWrite, readCurrent } from "../../src/lib/approvals/executor.js";
import { OutboundError, type OutboundRequest } from "../../src/lib/approvals/outbound.js";

const conn = { baseUrl: "https://crm.example.com/api", authHeader: "Authorization", secret: "Bearer s" };
const read = { method: "GET" as const, path: "/customers/{customerId}", fields: { phone: "phone" } };
const write = { method: "PATCH" as const, path: "/customers/{customerId}", body: { phone: "{phone}" } };
const params = { customerId: "C001", phone: "13900000000" };

function sender(answer: (req: OutboundRequest) => any) {
  const sent: OutboundRequest[] = [];
  return {
    sent,
    send: async (req: OutboundRequest) => {
      sent.push(req);
      return answer(req);
    },
  };
}

test("readCurrent asks the business system and picks the configured fields", async () => {
  const s = sender(() => ({ status: 200, body: '{"phone":"13800000000","name":"x"}', truncated: false }));
  assert.deepEqual(await readCurrent(s.send, conn, read, params), { phone: "13800000000" });
  assert.equal(s.sent[0].url, "https://crm.example.com/api/customers/C001");
  assert.equal(s.sent[0].headers.Authorization, "Bearer s");
});

test("readCurrent fails on a non-2xx answer", async () => {
  const s = sender(() => ({ status: 404, body: "", truncated: false }));
  await assert.rejects(readCurrent(s.send, conn, read, params), /404/);
});

test("executeWrite classifies the answer", async () => {
  const cases: Array<[any, string]> = [
    [{ status: 204, body: "", truncated: false }, "succeeded"],
    [{ status: 409, body: "", truncated: false }, "failed"],
    [{ status: 503, body: "", truncated: false }, "unknown"],
    [{ status: 302, body: "", truncated: false }, "unknown"],
  ];
  for (const [answer, expected] of cases) {
    const s = sender(() => answer);
    const out = await executeWrite(s.send, conn, write, params, "req-1");
    assert.equal(out.status, expected, String(answer.status));
    assert.equal(s.sent[0].headers["Idempotency-Key"], "req-1");
    assert.equal(s.sent[0].body, '{"phone":"13900000000"}');
  }
});

test("readCurrent refuses a rendered path that URL parsing would rewrite", async () => {
  const s = sender(() => ({ status: 200, body: '{"phone":"13800000000"}', truncated: false }));
  await assert.rejects(readCurrent(s.send, conn, read, { customerId: "..", phone: "13900000000" }), /path|customerId|\.\./);
  assert.equal(s.sent.length, 0);
});

test("executeWrite refuses a rendered path that URL parsing would rewrite", async () => {
  const s = sender(() => ({ status: 204, body: "", truncated: false }));
  const out = await executeWrite(s.send, conn, write, { customerId: ".", phone: "13900000000" }, "req-1");
  assert.equal(s.sent.length, 0);
  assert.equal(out.status, "failed");
});

test("executeWrite: not sent is failed, no answer is unknown", async () => {
  const notSent = sender(() => {
    throw new OutboundError("not_sent", "refused");
  });
  assert.equal((await executeWrite(notSent.send, conn, write, params, "r")).status, "failed");
  const lost = sender(() => {
    throw new OutboundError("uncertain", "socket hang up");
  });
  assert.equal((await executeWrite(lost.send, conn, write, params, "r")).status, "unknown");
});
