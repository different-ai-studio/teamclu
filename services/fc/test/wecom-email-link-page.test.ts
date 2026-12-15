import assert from "node:assert/strict";
import { test } from "node:test";

import { renderWecomEmailLinkPage } from "../src/lib/sso/wecom-email-link-page.js";

test("unlinked WeCom scan starts with an empty email and the manual email form", async () => {
  const page = renderWecomEmailLinkPage({ step: "email", csrfToken: "test" });
  const html = await page.text();
  assert.equal(page.headers.get("cache-control"), "no-store");
  assert.match(html, /关联 TeamClu 账号/);
  assert.match(html, /<input name="email"[^>]+value=""/);
  assert.match(html, /action="\/v1\/auth\/sso\/wecom\/email\/send"/);
  assert.doesNotMatch(html, /email\/prefill|自动获取企微邮箱|复制授权链接/);
  assert.doesNotMatch(html, /http-equiv="refresh"|name="challenge"/);
});

test("email retry retains an editable address", async () => {
  const html = await renderWecomEmailLinkPage({
    step: "email", csrfToken: "test", email: 'employee"x@example.test', error: 'retry_send',
  }).text();
  assert.match(html, /name="email"[^>]+value="employee&quot;x@example.test"/);
  assert.doesNotMatch(html, /\breadonly\b|\bdisabled\b[^>]*value="employee|name="challenge"/);
  assert.match(html, /获取验证码/);
});

test("code entry does not let the browser supply an email to the bind action", async () => {
  const html = await renderWecomEmailLinkPage({
    step: "code", csrfToken: "test", email: "member@example.test", challenge: "challenge", error: "account_already_linked",
  }).text();
  const verificationForm = html.match(/<form method="post" action="\/v1\/auth\/sso\/wecom\/email\/verify">.*?<\/form>/)?.[0];
  assert.ok(verificationForm);
  assert.match(verificationForm, /name="challenge" value="challenge"/);
  assert.doesNotMatch(verificationForm, /name="email"/);
  assert.match(html, /已经绑定了另一个企业微信/);
});
