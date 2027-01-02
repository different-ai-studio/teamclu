import { test } from "node:test";
import assert from "node:assert/strict";
import { readCallTarget, readConnectionWrite } from "../../src/lib/approvals/validation.js";

const call = (method: string, path: string) => readCallTarget({ method, path });

test("connections need https without credentials, query or fragment", () => {
  assert.deepEqual(readConnectionWrite({ name: " 客户系统 ", baseUrl: "https://crm.example.com/api/" }), {
    name: "客户系统", baseUrl: "https://crm.example.com/api", status: "active",
  });
  for (const baseUrl of ["http://crm.example.com", "https://u:p@crm.example.com", "https://crm.example.com/?a=1"]) {
    assert.throws(() => readConnectionWrite({ name: "x", baseUrl }), /baseUrl/, baseUrl);
  }
  assert.throws(() => readConnectionWrite({ name: "x", baseUrl: "https://a.example.com", status: "gone" }), /status/);
});

test("a connection written for the removed cloud-sent mode is refused", () => {
  const base = { name: "x", baseUrl: "https://a.example.com" };
  assert.throws(() => readConnectionWrite({ ...base, mode: "forward" }), /no longer sends/);
  assert.throws(() => readConnectionWrite({ ...base, secret: "t" }), /secret/);
  assert.throws(() => readConnectionWrite({ ...base, directCalls: true }), /direct calls/);
});

test("a path that could disguise its target is refused", () => {
  for (const path of [
    "orders", "//orders", "/a//b", "/a/../orders", "/a/%2e%2e/orders", "/a%2Forders", "/a%5Corders", "/a%252Forders",
    "/orders;x=1", "/orders%3Bx", "/orders#x", "/订单", "https://evil.example.com/orders", "/a%zz", "/orders?_method=DELETE",
  ]) {
    assert.throws(() => call("POST", path), (e: any) => e.code === "validation_failed", path);
  }
});

test("only writes are accepted, with the path as given", () => {
  assert.throws(() => call("GET", "/orders"), /method/);
  assert.deepEqual(call("post", "/orders/?notify=1"), { method: "POST", path: "/orders/?notify=1" });
});

test("an identity mode is one of the known ones, and stays absent when not given", () => {
  const base = { name: "x", baseUrl: "https://a.example.com" };
  assert.equal(readConnectionWrite({ ...base, identityMode: "user_id" }).identityMode, "user_id");
  assert.equal(readConnectionWrite({ ...base, identityMode: "email" }).identityMode, "email");
  assert.equal("identityMode" in readConnectionWrite(base), false);
  for (const identityMode of ["phone", "", null, 1]) {
    assert.throws(() => readConnectionWrite({ ...base, identityMode }), /identityMode/);
  }
});
