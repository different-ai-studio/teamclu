import { test } from "node:test";
import assert from "node:assert/strict";
import {
  locateFields,
  pickFields,
  readActionWrite,
  readConnectionWrite,
  readParams,
  renderBody,
  renderPath,
  stableJson,
} from "../../src/lib/approvals/validation.js";

const action = {
  name: "修改客户手机号",
  connectionId: "11111111-1111-4111-8111-111111111111",
  params: [
    { name: "customerId", label: "客户编号", type: "string", required: true, pattern: "C[0-9]{3,10}" },
    { name: "phone", label: "新手机号", type: "string", required: true, pattern: "1[0-9]{10}" },
  ],
  readRequest: { method: "GET", path: "/customers/{customerId}", fields: { phone: "phone" } },
  writeRequest: { method: "PATCH", path: "/customers/{customerId}", body: { phone: "{phone}" } },
};

test("a valid action config is accepted", () => {
  const out = readActionWrite(action);
  assert.equal(out.status, "active");
  assert.equal(out.params.length, 2);
});

test("a template may only name declared params", () => {
  assert.throws(
    () => readActionWrite({ ...action, writeRequest: { method: "PATCH", path: "/c/{secret}" } }),
    /unknown param/,
  );
});

test("a path cannot escape the base or carry a query", () => {
  for (const path of ["/a/../b", "/a?x=1", "a/b", "/a#x", "//evil.example.com/a"]) {
    assert.throws(
      () => readActionWrite({ ...action, writeRequest: { method: "PATCH", path } }),
      /path/,
      path,
    );
  }
});

test("the read request must be a GET with fields", () => {
  assert.throws(
    () => readActionWrite({ ...action, readRequest: { method: "POST", path: "/c", fields: { a: "a" } } }),
    /readRequest/,
  );
});

test("params reject extra keys, missing keys and bad patterns", () => {
  const schema = readActionWrite(action).params;
  assert.deepEqual(readParams(schema, { customerId: "C001", phone: "13900000000" }), {
    customerId: "C001",
    phone: "13900000000",
  });
  assert.throws(() => readParams(schema, { customerId: "C001" }), /phone/);
  assert.throws(() => readParams(schema, { customerId: "C001", phone: "139", x: 1 }), /x/);
  assert.throws(() => readParams(schema, { customerId: "C001/../x", phone: "13900000000" }), /customerId/);
});

test("rendering encodes values so they cannot change the path", () => {
  assert.equal(renderPath("/customers/{id}", { id: "a/b?c" }), "/customers/a%2Fb%3Fc");
  assert.deepEqual(renderBody({ phone: "{phone}", note: "改为 {phone}" }, { phone: "139" }), {
    phone: "139",
    note: "改为 139",
  });
});

test("connections need https without credentials, query or fragment", () => {
  const ok = readConnectionWrite(
    { name: "客户系统", baseUrl: "https://crm.example.com/api/", authHeader: "Authorization", secret: "t" },
    { requireSecret: true },
  );
  assert.equal(ok.baseUrl, "https://crm.example.com/api");
  for (const baseUrl of ["http://crm.example.com", "https://u:p@crm.example.com", "https://crm.example.com/?a=1"]) {
    assert.throws(
      () => readConnectionWrite({ name: "x", baseUrl, authHeader: "Authorization", secret: "t" }, { requireSecret: true }),
      /baseUrl/,
      baseUrl,
    );
  }
  assert.throws(
    () => readConnectionWrite({ name: "x", baseUrl: "https://a.example.com", authHeader: "Host", secret: "t" }, { requireSecret: true }),
    /authHeader/,
  );
  assert.throws(
    () => readConnectionWrite({ name: "x", baseUrl: "https://a.example.com", authHeader: "Authorization" }, { requireSecret: true }),
    /secret/,
  );
});

test("fields are picked by dot path and compared in a stable form", () => {
  assert.deepEqual(pickFields({ phone: "contact.phone", missing: "nope" }, { contact: { phone: "138" } }), {
    phone: "138",
    missing: null,
  });
  assert.equal(stableJson({ b: 1, a: [2, { d: 1, c: 2 }] }), stableJson({ a: [2, { c: 2, d: 1 }], b: 1 }));
});

test("a stored pattern cannot break out of the anchors", () => {
  const breakout = {
    ...action,
    params: [
      { name: "customerId", label: "客户编号", type: "string", required: true, pattern: "C[0-9]+)|(.*" },
      { name: "phone", label: "新手机号", type: "string", required: true, pattern: "1[0-9]{10}" },
    ],
  };
  assert.throws(() => {
    const schema = readActionWrite(breakout).params;
    readParams(schema, { customerId: "https://evil.example/x", phone: "13900000000" });
  }, /pattern|customerId/);
});

test("a nested-quantifier pattern cannot stall param matching", () => {
  const nested = {
    ...action,
    params: [
      { name: "customerId", label: "客户编号", type: "string", required: true, pattern: "(a+)+$" },
      { name: "phone", label: "新手机号", type: "string", required: true, pattern: "1[0-9]{10}" },
    ],
  };
  const started = Date.now();
  assert.throws(() => {
    const schema = readActionWrite(nested).params;
    readParams(schema, { customerId: "a".repeat(30) + "!", phone: "13900000000" });
  }, /pattern|customerId/);
  assert.ok(Date.now() - started < 1000, "nested-quantifier match must finish quickly");
});

test("pickFields reads own properties only", () => {
  assert.deepEqual(pickFields({ proto: "toString" }, { phone: "138" }), { proto: null });
});

test("an alternating quantified pattern cannot stall param matching", () => {
  const alternating = {
    ...action,
    params: [
      { name: "customerId", label: "客户编号", type: "string", required: true, pattern: "(a|a)+$" },
      { name: "phone", label: "新手机号", type: "string", required: true, pattern: "1[0-9]{10}" },
    ],
  };
  const started = Date.now();
  assert.throws(() => {
    const schema = readActionWrite(alternating).params;
    readParams(schema, { customerId: "a".repeat(30) + "!", phone: "13900000000" });
  }, /pattern|customerId/);
  assert.ok(Date.now() - started < 100, "alternating quantified match must finish quickly");
});

test("stacked unbounded quantifiers cannot stall param matching", () => {
  const stacked = {
    ...action,
    params: [
      { name: "customerId", label: "客户编号", type: "string", required: true, pattern: "a*a*a*a*b" },
      { name: "phone", label: "新手机号", type: "string", required: true, pattern: "1[0-9]{10}" },
    ],
  };
  const started = Date.now();
  assert.throws(() => {
    const schema = readActionWrite(stacked).params;
    readParams(schema, { customerId: "a".repeat(200), phone: "13900000000" });
  }, /pattern|customerId/);
  assert.ok(Date.now() - started < 100, "stacked unbounded match must finish quickly");
});

test("spec param patterns still accept C001 and 13900000000", () => {
  const schema = readActionWrite(action).params;
  assert.deepEqual(readParams(schema, { customerId: "C001", phone: "13900000000" }), {
    customerId: "C001",
    phone: "13900000000",
  });
});

test("stacked optional quantifiers cannot stall param matching", { timeout: 2000 }, () => {
  const stacked = {
    ...action,
    params: [
      { name: "customerId", label: "客户编号", type: "string", required: true, pattern: "a?".repeat(28) + "b" },
      { name: "phone", label: "新手机号", type: "string", required: true, pattern: "1[0-9]{10}" },
    ],
  };
  const started = Date.now();
  assert.throws(() => {
    const schema = readActionWrite(stacked).params;
    readParams(schema, { customerId: "a".repeat(28), phone: "13900000000" });
  }, /pattern|customerId/);
  assert.ok(Date.now() - started < 100, "stacked optional match must finish quickly");
});

test("stacked large bounded repeats cannot stall param matching", { timeout: 2000 }, () => {
  const stacked = {
    ...action,
    params: [
      {
        name: "customerId",
        label: "客户编号",
        type: "string",
        required: true,
        pattern: "a{0,2000}a{0,2000}a{0,2000}b",
        maxLength: 2000,
      },
      { name: "phone", label: "新手机号", type: "string", required: true, pattern: "1[0-9]{10}" },
    ],
  };
  const started = Date.now();
  assert.throws(() => {
    const schema = readActionWrite(stacked).params;
    readParams(schema, { customerId: "a".repeat(200), phone: "13900000000" });
  }, /pattern|customerId/);
  assert.ok(Date.now() - started < 100, "stacked bounded-repeat match must finish quickly");
});

test("dot-segment param values are rejected", () => {
  const schema = [
    { name: "customerId", label: "客户编号", type: "string" as const, required: true },
    { name: "phone", label: "新手机号", type: "string" as const, required: true },
  ];
  assert.throws(() => readParams(schema, { customerId: ".", phone: "13900000000" }), /customerId/);
  assert.throws(() => readParams(schema, { customerId: "..", phone: "13900000000" }), /customerId/);
  assert.deepEqual(readParams(schema, { customerId: "x..", phone: "13900000000" }), {
    customerId: "x..",
    phone: "13900000000",
  });
});

test("a path placeholder must name a required param", () => {
  assert.throws(
    () =>
      readActionWrite({
        ...action,
        params: [
          { name: "customerId", label: "客户编号", type: "string", required: false },
          { name: "phone", label: "新手机号", type: "string", required: true, pattern: "1[0-9]{10}" },
        ],
      }),
    /required|path|customerId/,
  );
});

test("an out-of-range unicode escape is rejected and does not match A", () => {
  const escaped = {
    ...action,
    params: [
      { name: "customerId", label: "客户编号", type: "string", required: true, pattern: "\\u{100000041}" },
      { name: "phone", label: "新手机号", type: "string", required: true, pattern: "1[0-9]{10}" },
    ],
  };
  assert.throws(() => readActionWrite(escaped), /pattern|customerId/);
  assert.throws(
    () =>
      readParams(
        [
          { name: "customerId", label: "客户编号", type: "string", required: true, pattern: "\\u{100000041}" },
          { name: "phone", label: "新手机号", type: "string", required: true, pattern: "1[0-9]{10}" },
        ],
        { customerId: "A", phone: "13900000000" },
      ),
    /pattern|customerId/,
  );
});

test("locateFields keeps a present path, follows a unique match and reports the rest", () => {
  const json = { phone: null, data: { amount: 1, a: { x: 1 }, b: { x: 2 } } };
  assert.deepEqual(locateFields({ phone: "phone", amount: "amount", x: "x", y: "y" }, json), {
    fields: { phone: "phone", amount: "data.amount", x: "x", y: "y" },
    missing: ["x", "y"],
  });
});
