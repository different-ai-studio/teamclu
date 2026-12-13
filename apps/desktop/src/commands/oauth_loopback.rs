//! One-shot loopback HTTP listener that captures the OAuth redirect `code`.
//!
//! `oauth_loopback_start` binds 127.0.0.1 on a random port and spawns a task
//! that waits for the first valid callback, parses `?code=` (or `?error=`)
//! from the request line, replies with a small HTML page, and hands the result back via
//! a oneshot channel. The listener owns its timeout, and `oauth_loopback_await`
//! awaits its result.
//!
//! `oauth_loopback_cancel` lets the UI abort an in-flight attempt (e.g. the user
//! returned from a broken provider page) instead of being stuck behind the long
//! await timeout. The accept-task abort handle lives in the state separately
//! from the result receiver so cancel can fire it even while `await` holds the
//! receiver: aborting the task drops its sender, which makes the awaiting
//! receiver resolve with a recv error that maps to `oauth_cancelled`.

use std::sync::Mutex;
use std::time::Duration;

use futures_util::stream::{FuturesUnordered, StreamExt};
use tauri::State;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;

/// The one page a user sees outside the app, so it matches the other
/// out-of-app surface we ship — the release download page built by
/// `scripts/publish-oss-release.py`. Tokens are deliberately copied from that
/// file's `build_css` so the two stay recognisably the same system: black
/// ground, coral accent with a glow, 22px icon tile, uppercase pill.
///
/// This is NOT the in-app Editorial Calm palette from AGENTS.md §1 — that one
/// governs the three-column desktop shell, not a standalone browser tab.
///
/// Everything is inlined: the page is served straight off a throwaway loopback
/// listener with no asset pipeline, and must render identically offline.
///
/// The page names no product. This is a multi-brand build, and
/// `branding::brand_name` falls back to the literal "TeamClu" whenever a brand
/// ships without `product_name` — so printing the name here would quietly show
/// the wrong brand instead of failing loudly. Same reason there is no logo: only
/// the brand *name* ever reached this code, never its mark or accent, so the
/// coral below is the default one from the release page.
const PAGE_TEMPLATE: &str = r#"<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>{{TITLE_CN}}</title>
<style>
  :root {
    --bg: #000;
    --bg-card: #141414;
    --tx: #fff;
    --tx2: rgba(255, 255, 255, .7);
    --tx3: rgba(255, 255, 255, .5);
    --tx4: rgba(255, 255, 255, .35);
    --accent: #ff8b7b;
    --accent2: #ff6b5a;
    --glow: rgba(255, 139, 123, .4);
    --bd: rgba(255, 255, 255, .08);
    --grad: linear-gradient(135deg, #ff8b7b 0%, #ff6b5a 100%);
    color-scheme: dark;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html { -webkit-font-smoothing: antialiased; text-rendering: optimizeLegibility; }
  body {
    font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto,
                 'PingFang SC', 'Microsoft YaHei', sans-serif;
    background: var(--bg);
    color: var(--tx);
    min-height: 100vh;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 40px 20px;
    position: relative;
    overflow-x: hidden;
  }
  body::before {
    content: '';
    position: fixed;
    inset: 0;
    background: radial-gradient(ellipse 80% 50% at 50% -10%, rgba(255, 139, 123, .15), transparent 70%);
    pointer-events: none;
    z-index: 0;
  }
  .card {
    width: 100%;
    max-width: 440px;
    text-align: center;
    position: relative;
    z-index: 1;
  }
  .mark {
    width: 84px;
    height: 84px;
    margin: 0 auto;
    border-radius: 22px;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .mark.ok {
    background: var(--grad);
    color: #1a0e0b;
    box-shadow: 0 0 40px var(--glow), 0 8px 30px rgba(0, 0, 0, .6);
  }
  .mark.bad {
    background: var(--bg-card);
    border: 1px solid rgba(255, 139, 123, .35);
    color: var(--accent);
    box-shadow: 0 8px 30px rgba(0, 0, 0, .6);
  }
  .badge {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    margin-top: 22px;
    font-size: 11px;
    font-weight: 700;
    letter-spacing: .12em;
    text-transform: uppercase;
    color: var(--accent);
    border: 1px solid rgba(255, 139, 123, .35);
    background: rgba(255, 139, 123, .08);
    border-radius: 999px;
    padding: 4px 13px;
  }
  .badge .dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--accent2);
    box-shadow: 0 0 8px var(--glow);
  }
  h1 {
    font-size: 30px;
    font-weight: 800;
    margin: 16px 0 6px;
    letter-spacing: -.02em;
    line-height: 1.15;
  }
  .meta {
    color: var(--tx3);
    font-size: 14px;
    margin-bottom: 30px;
  }
  .panel {
    background: var(--bg-card);
    border: 1px solid var(--bd);
    border-radius: 16px;
    padding: 18px 20px;
    color: var(--tx2);
    font-size: 13.5px;
    line-height: 1.6;
  }
  .panel .en {
    margin-top: 4px;
    color: var(--tx4);
    font: 12px/1.5 ui-monospace, 'SF Mono', Menlo, monospace;
  }
</style>
<body>
  <main class="card">
    <div class="mark {{MARK_CLASS}}">{{MARK_SVG}}</div>
    <div class="badge"><span class="dot"></span>{{BADGE}}</div>
    <h1>{{TITLE_CN}}</h1>
    <p class="meta">{{TITLE_EN}}</p>
    <div class="panel">
      <p>{{BODY_CN}}</p>
      <p class="en">{{BODY_EN}}</p>
    </div>
  </main>
</body>
</html>"#;

const CHECK_SVG: &str = r#"<svg width="38" height="38" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>"#;

const CROSS_SVG: &str = r#"<svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>"#;

struct PageCopy<'a> {
    /// Coral pill above the headline, matching the release page's BETA badge.
    badge: &'a str,
    title_cn: &'a str,
    title_en: &'a str,
    body_cn: &'a str,
    body_en: &'a str,
    mark_svg: &'a str,
    /// `ok` (filled coral tile) or `bad` (outlined tile) — see PAGE_TEMPLATE.
    mark_class: &'a str,
}

fn render_page(copy: PageCopy<'_>) -> String {
    PAGE_TEMPLATE
        .replace("{{MARK_CLASS}}", copy.mark_class)
        .replace("{{MARK_SVG}}", copy.mark_svg)
        .replace("{{BADGE}}", copy.badge)
        .replace("{{TITLE_CN}}", copy.title_cn)
        .replace("{{TITLE_EN}}", copy.title_en)
        .replace("{{BODY_CN}}", copy.body_cn)
        .replace("{{BODY_EN}}", copy.body_en)
}

fn success_html() -> String {
    render_page(PageCopy {
        badge: "Sign-in",
        title_cn: "登录请求已交回应用",
        title_en: "Sign-in sent to the app",
        body_cn: "请返回应用查看登录结果。如果登录未完成，请在应用中重试。",
        body_en:
            "Return to the app to check your sign-in. If it did not finish, try again in the app.",
        mark_svg: CHECK_SVG,
        mark_class: "ok",
    })
}

fn error_html() -> String {
    render_page(PageCopy {
        badge: "Sign-in failed",
        title_cn: "登录未完成",
        title_en: "We could not complete the sign-in",
        body_cn: "请关闭此页面，返回应用重试。",
        body_en: "Close this tab and try again from the app.",
        mark_svg: CROSS_SVG,
        mark_class: "bad",
    })
}

#[derive(Default)]
pub struct OAuthLoopbackState {
    attempt: Mutex<Option<LoopbackAttempt>>,
}

struct LoopbackAttempt {
    /// Result receiver for the current attempt. Taken by `await`.
    pending: Option<oneshot::Receiver<Result<String, String>>>,
    /// Abort handle for the parked accept() task. Kept here (not bundled into
    /// `pending`) so `cancel` can fire it while `await` holds the receiver.
    accept_task: tokio::task::AbortHandle,
}

#[derive(serde::Serialize)]
pub struct LoopbackStart {
    pub port: u16,
}

#[derive(serde::Serialize)]
pub struct LoopbackCode {
    pub code: String,
}

fn listener_lifetime(wecom: bool) -> Duration {
    // Cover the Cloud API's 10-minute WeCom login flow and 2-minute exchange
    // window, with a minute for opening the system browser and network latency.
    Duration::from_secs(if wecom { 13 * 60 } else { 5 * 60 })
}

async fn run_listener(listener: TcpListener, lifetime: Duration) -> Result<String, String> {
    match tokio::time::timeout(lifetime, accept_callback(listener)).await {
        Ok(result) => result,
        Err(_) => Err("oauth_timeout".to_string()),
    }
}

#[tauri::command]
pub async fn oauth_loopback_start(
    state: State<'_, OAuthLoopbackState>,
    wecom: Option<bool>,
) -> Result<LoopbackStart, String> {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| format!("oauth_bind_failed: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("oauth_addr_failed: {e}"))?
        .port();
    let (tx, rx) = oneshot::channel::<Result<String, String>>();
    let lifetime = listener_lifetime(wecom.unwrap_or(false));
    let handle = tokio::spawn(async move {
        let _ = tx.send(run_listener(listener, lifetime).await);
    });
    // Replace any in-flight listener (e.g. a prior cancelled attempt) and abort
    // its task so we don't leak a parked accept() / bound port across retries.
    let attempt = LoopbackAttempt {
        pending: Some(rx),
        accept_task: handle.abort_handle(),
    };
    if let Some(prev) = state.attempt.lock().unwrap().replace(attempt) {
        prev.accept_task.abort();
    }
    Ok(LoopbackStart { port })
}

#[tauri::command]
pub async fn oauth_loopback_await(
    state: State<'_, OAuthLoopbackState>,
) -> Result<LoopbackCode, String> {
    let rx = {
        // Drop the guard before awaiting — never hold a std Mutex across .await.
        // Leave `accept_task` in place so `cancel` can still abort us.
        state
            .attempt
            .lock()
            .unwrap()
            .as_mut()
            .and_then(|attempt| attempt.pending.take())
            .ok_or_else(|| "oauth_no_pending".to_string())?
    };
    // The listener has already closed when it sends a result. An older await
    // must not take or abort the handle for a replacement started in the meantime.
    rx.await
        .unwrap_or_else(|_| Err("oauth_cancelled".to_string()))
        .map(|code| LoopbackCode { code })
}

/// Abort the in-flight OAuth attempt so a blocked `await` returns immediately as
/// `oauth_cancelled`. Safe to call when nothing is pending (no-op).
#[tauri::command]
pub async fn oauth_loopback_cancel(state: State<'_, OAuthLoopbackState>) -> Result<(), String> {
    if let Some(attempt) = state.attempt.lock().unwrap().take() {
        attempt.accept_task.abort();
    }
    Ok(())
}

const MAX_PENDING_CONNECTIONS: usize = 8;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(3);

async fn accept_callback(listener: TcpListener) -> Result<String, String> {
    let mut pending = FuturesUnordered::new();
    let (mut socket, result) = loop {
        tokio::select! {
            Some(candidate) = pending.next(), if !pending.is_empty() => {
                if let Some(callback) = candidate {
                    break callback;
                }
            }
            accepted = listener.accept(), if pending.len() < MAX_PENDING_CONNECTIONS => {
                let (mut socket, _) = accepted.map_err(|e| format!("oauth_accept_failed: {e}"))?;
                pending.push(async move {
                    // A browser may preconnect without sending an HTTP request.
                    // Keep waiting for a real navigation while that socket is idle.
                    let result = tokio::time::timeout(REQUEST_TIMEOUT, read_callback(&mut socket))
                        .await
                        .ok()
                        .flatten()?;
                    Some((socket, result))
                });
            }
        }
    };
    drop(listener);
    drop(pending);

    let (status, body) = match &result {
        Ok(_) => ("200 OK", success_html()),
        Err(_) => ("400 Bad Request", error_html()),
    };
    let resp = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = tokio::time::timeout(Duration::from_secs(1), socket.write_all(resp.as_bytes())).await;
    result
}

async fn read_callback(socket: &mut TcpStream) -> Option<Result<String, String>> {
    let mut buf = [0u8; 8192];
    let mut used = 0;
    while used < buf.len() {
        let n = socket.read(&mut buf[used..]).await.ok()?;
        if n == 0 {
            return None;
        }
        let start = used.saturating_sub(3);
        used += n;
        if buf[start..used]
            .windows(4)
            .any(|bytes| bytes == b"\r\n\r\n")
        {
            let request = String::from_utf8_lossy(&buf[..used]);
            let mut line = request.lines().next()?.split_whitespace();
            if line.next()? != "GET" {
                return None;
            }
            let target = line.next()?;
            if !matches!(line.next(), Some("HTTP/1.0" | "HTTP/1.1")) || line.next().is_some() {
                return None;
            }
            return parse_callback_target(target);
        }
    }
    None
}

/// Extract `code` (success) or `error`/`error_description` (failure) from a
/// request target like `/callback?code=abc&state=xyz`.
fn parse_callback_target(target: &str) -> Option<Result<String, String>> {
    let (path, query) = target.split_once('?')?;
    if path != "/callback" {
        return None;
    }
    let mut code: Option<String> = None;
    let mut err: Option<String> = None;
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        if v.is_empty() {
            continue;
        }
        let value = urldecode(v);
        match k {
            "code" => code = Some(value),
            "error_description" => err = Some(value),
            "error" => err = err.or(Some(value)),
            _ => {}
        }
    }
    code.map(Ok).or_else(|| err.map(Err))
}

/// Minimal percent-decoder for query values (`%XX` and `+` → space).
fn urldecode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => out.push(b' '),
            b'%' if i + 2 < bytes.len() => {
                let hi = (bytes[i + 1] as char).to_digit(16);
                let lo = (bytes[i + 2] as char).to_digit(16);
                if let (Some(hi), Some(lo)) = (hi, lo) {
                    out.push((hi * 16 + lo) as u8);
                    i += 3;
                    continue;
                }
                out.push(b'%');
            }
            b => out.push(b),
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn parses_code_from_target() {
        assert_eq!(
            parse_callback_target("/callback?code=abc123&state=xyz"),
            Some(Ok("abc123".to_string()))
        );
    }

    #[test]
    fn url_decodes_code_value() {
        assert_eq!(
            parse_callback_target("/callback?code=a%2Bb%2Fc"),
            Some(Ok("a+b/c".to_string()))
        );
    }

    #[test]
    fn returns_error_when_no_code() {
        assert_eq!(
            parse_callback_target(
                "/callback?error=access_denied&error_description=user%20cancelled"
            ),
            Some(Err("user cancelled".to_string()))
        );
    }

    #[test]
    fn ignores_unrelated_targets_and_empty_values() {
        assert_eq!(parse_callback_target("/callback"), None);
        assert_eq!(parse_callback_target("/callback?code=&error="), None);
        assert_eq!(parse_callback_target("/favicon.ico?code=value"), None);
    }

    #[tokio::test]
    async fn preconnected_browser_socket_does_not_block_the_real_callback() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let task = tokio::spawn(run_listener(listener, Duration::from_secs(10)));

        tokio::time::timeout(Duration::from_secs(2), async {
            let mut idle = TcpStream::connect(addr).await.unwrap();
            let mut unrelated = TcpStream::connect(addr).await.unwrap();
            unrelated
                .write_all(b"GET /favicon.ico?code=wrong HTTP/1.1\r\n\r\n")
                .await
                .unwrap();
            assert_eq!(unrelated.read(&mut [0]).await.unwrap(), 0);

            let mut browser = TcpStream::connect(addr).await.unwrap();
            browser.write_all(b"GET /callback?code=real").await.unwrap();
            tokio::task::yield_now().await;
            browser
                .write_all(b"%2Bcode HTTP/1.1\r\nHost: localhost\r\n\r\n")
                .await
                .unwrap();
            let mut response = Vec::new();
            browser.read_to_end(&mut response).await.unwrap();
            assert!(response.starts_with(b"HTTP/1.1 200 OK\r\n"));
            assert_eq!(task.await.unwrap(), Ok("real+code".to_string()));
            assert_eq!(idle.read(&mut [0]).await.unwrap(), 0);
            assert!(TcpStream::connect(addr).await.is_err());
        })
        .await
        .expect("the callback must finish before the idle socket's timeout");
    }

    #[tokio::test]
    async fn provider_error_completes_the_attempt_without_a_code() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let task = tokio::spawn(run_listener(listener, Duration::from_secs(3)));
        let mut browser = TcpStream::connect(addr).await.unwrap();
        browser
            .write_all(b"GET /callback?error=access_denied HTTP/1.1\r\n\r\n")
            .await
            .unwrap();
        let mut response = Vec::new();
        browser.read_to_end(&mut response).await.unwrap();
        assert!(response.starts_with(b"HTTP/1.1 400 Bad Request\r\n"));
        assert_eq!(task.await.unwrap(), Err("access_denied".to_string()));
    }

    #[tokio::test(start_paused = true)]
    async fn wecom_receives_a_callback_after_five_minutes() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let task = tokio::spawn(run_listener(listener, listener_lifetime(true)));
        tokio::task::yield_now().await;
        tokio::time::advance(Duration::from_secs(9 * 60)).await;
        let mut browser = std::net::TcpStream::connect(addr).unwrap();
        browser
            .write_all(b"GET /callback?code=slow-link HTTP/1.1\r\n\r\n")
            .unwrap();
        assert_eq!(task.await.unwrap(), Ok("slow-link".to_string()));
    }

    #[tokio::test(start_paused = true)]
    async fn listener_closes_its_port_when_the_attempt_expires() {
        for wecom in [false, true] {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let task = tokio::spawn(run_listener(listener, listener_lifetime(wecom)));
            tokio::task::yield_now().await;
            tokio::time::advance(listener_lifetime(wecom)).await;
            assert_eq!(task.await.unwrap(), Err("oauth_timeout".to_string()));
            assert!(tokio::net::TcpStream::connect(addr).await.is_err());
        }
    }

    // The cancel path relies on this invariant: aborting the accept() task drops
    // its sender, so the awaiting receiver resolves to a recv error which
    // `oauth_loopback_await` maps to `oauth_cancelled`.
    #[tokio::test]
    async fn aborting_accept_task_resolves_receiver_as_cancelled() {
        let (tx, rx) = oneshot::channel::<Result<String, String>>();
        let handle = tokio::spawn(async move {
            // Park forever, like a real accept() waiting for a callback.
            std::future::pending::<()>().await;
            let _ = tx.send(Ok("never".to_string()));
        });
        handle.abort();
        let mapped = match tokio::time::timeout(Duration::from_secs(5), rx).await {
            Err(_) => "oauth_timeout",
            Ok(Err(_)) => "oauth_cancelled",
            Ok(Ok(_)) => "resolved",
        };
        assert_eq!(mapped, "oauth_cancelled");
    }
}

#[cfg(test)]
mod brand_html_tests {
    use super::{error_html, success_html};

    /// The page is brand-neutral on purpose. `branding::brand_name` falls back to
    /// the literal "TeamClu" whenever a brand ships without `product_name`, so
    /// naming the product here would print the wrong one for those builds rather
    /// than fail loudly. The copy says "应用" / "the app" instead.
    #[test]
    fn pages_name_no_product() {
        for html in [success_html(), error_html()] {
            assert!(!html.contains("TeamClu"));
            assert!(html.contains("应用"));
        }
    }

    /// Served straight off the loopback socket with no asset pipeline, so a
    /// reference to any external origin would render as a broken page offline.
    #[test]
    fn pages_are_self_contained() {
        for html in [success_html(), error_html()] {
            assert!(!html.contains("http://"));
            assert!(!html.contains("https://"));
        }
    }
}
