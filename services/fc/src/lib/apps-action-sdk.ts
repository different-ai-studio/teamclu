/**
 * The page-side SDK served at `/__teamclu/sdk.js`
 * (`docs/specs/2026-11-29-app-agent-session-design.md` §4.5).
 *
 *   <script src="/__teamclu/sdk.js"></script>
 *   const h = await teamclu.action('reconcile', { month: '2026-11' })
 *   const done = await h.wait()   // { status, reply, result }
 *
 * Kept as a string so the gateway serves it with no build step and no file
 * read. Plain ES2017, no dependencies.
 *
 * `gestureAgeMs` is a hint for the agent, never a permission: this script runs
 * in the app's own page, which can forge it (spec §5.2).
 */
export const APP_ACTION_SDK_VERSION = "1";

export const APP_ACTION_SDK_JS = `/* teamclu app actions SDK v${APP_ACTION_SDK_VERSION} */
(function () {
  "use strict";
  if (window.teamclu && window.teamclu.__sdk) return;
  var BASE = "/__teamclu/action";
  var lastGesture = 0;
  function onGesture(e) { if (e.isTrusted) lastGesture = Date.now(); }
  window.addEventListener("pointerdown", onGesture, true);
  window.addEventListener("keydown", onGesture, true);

  function clientId() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID().replace(/-/g, "");
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 12);
  }

  function request(method, url, body) {
    return fetch(url, {
      method: method,
      credentials: "same-origin",
      headers: body ? { "content-type": "application/json", "x-teamclu-action": "1" } : { "x-teamclu-action": "1" },
      body: body ? JSON.stringify(body) : undefined,
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (res.ok) return data;
        var err = new Error((data.error && data.error.message) || ("HTTP " + res.status));
        err.status = res.status;
        err.code = data.error && data.error.code;
        err.loginUrl = data.error && data.error.loginUrl;
        throw err;
      });
    });
  }

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  function handle(id, status) {
    return {
      id: id,
      status: status,
      /** Poll until the agent finishes, or timeoutMs passes. */
      wait: function (opts) {
        var timeoutMs = (opts && opts.timeoutMs) || 120000;
        var onUpdate = opts && opts.onUpdate;
        var start = Date.now();
        var lastReply;
        function tick() {
          return request("GET", BASE + "/" + encodeURIComponent(id)).then(function (a) {
            if (onUpdate && a.reply !== lastReply) { lastReply = a.reply; onUpdate(a); }
            if (a.status === "done" || a.status === "failed" || a.status === "expired") return a;
            var age = Date.now() - start;
            if (age >= timeoutMs) return a;
            return sleep(age < 10000 ? 1000 : age < 120000 ? 3000 : 10000).then(tick);
          });
        }
        return tick();
      },
    };
  }

  /**
   * Send an action to this app's agent.
   * opts.onLogin(url): called instead of navigating when sign-in is needed.
   */
  function action(name, data, opts) {
    var body = {
      name: name,
      data: data === undefined ? {} : data,
      clientId: (opts && opts.clientId) || clientId(),
      page: location.pathname + location.search,
      pageRevision: (opts && opts.pageRevision) || null,
      gestureAgeMs: lastGesture ? Date.now() - lastGesture : null,
    };
    return request("POST", BASE, body).then(function (r) {
      return handle(r.id, r.status);
    }, function (err) {
      if (err.status === 401 && err.loginUrl) {
        if (opts && typeof opts.onLogin === "function") opts.onLogin(err.loginUrl);
        else location.assign(err.loginUrl);
      }
      throw err;
    });
  }

  window.teamclu = { __sdk: "${APP_ACTION_SDK_VERSION}", action: action, get: function (id) {
    return request("GET", BASE + "/" + encodeURIComponent(id));
  } };
})();
`;
