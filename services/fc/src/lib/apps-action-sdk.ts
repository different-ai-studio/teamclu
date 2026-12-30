/**
 * The page-side SDK served at `/__teamclu/sdk.js`
 * (`docs/specs/2026-11-29-app-agent-session-design.md` §4.5, plus #2816 side-panel bridge).
 *
 *   <script src="/__teamclu/sdk.js"></script>
 *   const h = await teamclu.action('reconcile', { month: '2026-11' })
 *   const done = await h.wait()   // { status, reply, result }
 *
 *   // Inside the single-instance right-hand App Side Panel (#2816):
 *   teamclu.panel.onContext(({ params, theme, locale }) => { ... })
 *   teamclu.panel.sendToChat('generate_quote', { customerId: 'C-1024' })
 *   teamclu.panel.close()
 *
 * Kept as a string so the gateway serves it with no build step and no file
 * read. Plain ES2017, no dependencies.
 *
 * `gestureAgeMs` is a hint for the agent, never a permission: this script runs
 * in the app's own page, which can forge it (spec §5.2).
 */
export const APP_ACTION_SDK_VERSION = "2";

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

  // ── Side Panel Bridge (#2816) ───────────────────────────────────────────
  function readHashParam(key) {
    try {
      var hash = (location.hash || "").replace(/^#/, "");
      var params = new URLSearchParams(hash);
      return params.get(key) || "";
    } catch (e) {
      return "";
    }
  }

  var panelNonce = readHashParam("tc_nonce");
  var hostOrigin = null;
  var panelContext = null;
  var contextListeners = [];

  function postToHost(type, payload) {
    if (!window.parent || window.parent === window) return false;
    var target = hostOrigin || "*";
    window.parent.postMessage({
      __teamcluPanel: 1,
      nonce: panelNonce,
      type: type,
      payload: payload || {},
    }, target);
    return true;
  }

  window.addEventListener("message", function (ev) {
    if (ev.source !== window.parent) return;
    var msg = ev.data;
    if (!msg || typeof msg !== "object" || msg.__teamcluPanel !== 1) return;
    if (panelNonce && msg.nonce !== panelNonce) return;
    if (!hostOrigin && ev.origin) hostOrigin = ev.origin;
    if (hostOrigin && ev.origin && ev.origin !== hostOrigin) return;
    if (msg.type === "init" || msg.type === "theme") {
      panelContext = Object.assign({}, panelContext || {}, msg.payload || {});
      for (var i = 0; i < contextListeners.length; i++) {
        try { contextListeners[i](panelContext); } catch (e) {}
      }
    }
  });

  var panel = {
    onContext: function (cb) {
      if (typeof cb !== "function") return function () {};
      contextListeners.push(cb);
      if (panelContext) {
        try { cb(panelContext); } catch (e) {}
      } else {
        postToHost("ready", { path: location.pathname + location.search });
      }
      return function () {
        contextListeners = contextListeners.filter(function (fn) { return fn !== cb; });
      };
    },
    sendToChat: function (name, data) {
      return postToHost("sendToChat", {
        action: String(name || "action"),
        data: data === undefined ? {} : data,
      });
    },
    close: function () {
      return postToHost("close", {});
    },
    fetch: function (url, init) {
      var opts = Object.assign({}, init || {});
      var headers = new Headers(opts.headers || {});
      if (panelContext && panelContext.embedToken) {
        headers.set("x-teamclu-embed-token", panelContext.embedToken);
      }
      opts.headers = headers;
      return fetch(url, opts);
    },
  };

  if (panelNonce && window.parent && window.parent !== window) {
    postToHost("ready", { path: location.pathname + location.search });
  }

  window.teamclu = {
    __sdk: "${APP_ACTION_SDK_VERSION}",
    action: action,
    get: function (id) {
      return request("GET", BASE + "/" + encodeURIComponent(id));
    },
    panel: panel,
  };
})();
`;
