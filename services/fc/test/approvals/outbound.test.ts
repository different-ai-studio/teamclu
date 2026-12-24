import { test } from "node:test";
import assert from "node:assert/strict";
import { isBlockedAddress, readAllowedHosts, sendHttps } from "../../src/lib/approvals/outbound.js";

test("private, loopback, link-local and metadata addresses are blocked", () => {
  for (const ip of [
    "127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254",
    "100.100.100.200", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1",
  ]) {
    assert.equal(isBlockedAddress(ip), true, ip);
  }
  for (const ip of ["8.8.8.8", "203.0.113.10", "2001:4860:4860::8888"]) {
    assert.equal(isBlockedAddress(ip), false, ip);
  }
});

test("IPv4-mapped and expanded IPv6 forms are blocked as their IPv4 equivalents", () => {
  for (const ip of [
    "::ffff:7f00:1",
    "::ffff:127.0.0.1",
    "0:0:0:0:0:0:0:1",
    "0:0:0:0:0:ffff:127.0.0.1",
    "0:0:0:0:0:ffff:7f00:1",
    "::",
    "[::1]",
  ]) {
    assert.equal(isBlockedAddress(ip), true, ip);
  }
  assert.equal(isBlockedAddress("::ffff:808:808"), false, "::ffff:808:808");
  assert.equal(isBlockedAddress("not-an-ip"), true, "not-an-ip");
});

test("the allow list is read from the environment", () => {
  assert.deepEqual(
    [...readAllowedHosts({ APPROVAL_EGRESS_ALLOW_HOSTS: " CRM.internal , erp.internal " })],
    ["crm.internal", "erp.internal"],
  );
});

test("plain http is refused before anything is sent", async () => {
  await assert.rejects(
    sendHttps({ url: "http://example.com/a", method: "GET", headers: {} }),
    (err: any) => err.kind === "not_sent",
  );
});

test("a host resolving to loopback is blocked", async () => {
  await assert.rejects(
    sendHttps({ url: "https://localhost/a", method: "GET", headers: {} }),
    (err: any) => err.kind === "blocked",
  );
});

test("IPv6 URL literals are blocked before connect", async () => {
  for (const url of ["https://[::1]/", "https://[fd00::1]/", "https://[fe80::1]/", "https://[::]/"]) {
    await assert.rejects(
      sendHttps({ url, method: "GET", headers: {} }),
      (err: any) => err.kind === "blocked",
      url,
    );
  }
});

test("IPv4-mapped IPv6 URL literals are blocked before connect", async () => {
  await assert.rejects(
    sendHttps({ url: "https://[::ffff:127.0.0.1]/", method: "GET", headers: {} }),
    (err: any) => err.kind === "blocked",
  );
});

test("IPv4 URL literals are blocked before connect", async () => {
  for (const url of ["https://127.0.0.1/", "https://10.0.0.1/"]) {
    await assert.rejects(
      sendHttps({ url, method: "GET", headers: {} }),
      (err: any) => err.kind === "blocked",
      url,
    );
  }
});
