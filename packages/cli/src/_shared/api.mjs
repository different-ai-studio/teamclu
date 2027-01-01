/** Tiny JSON admin client (x-webhook-secret). */

export async function adminFetch(base, secret, method, path, body, fetchImpl = fetch) {
  const res = await fetchImpl(`${base}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      "x-webhook-secret": secret,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  if (!res.ok) {
    throw new Error(`${method} ${path} → ${res.status}: ${text}`);
  }
  return json;
}

/** Tiny JSON Partner Catalog S2S client (Authorization: Bearer). */
export async function partnerFetch(base, secret, method, path, body, fetchImpl = fetch) {
  const res = await fetchImpl(`${base}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${secret}`,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  if (!res.ok) {
    throw new Error(`${method} ${path} → ${res.status}: ${text}`);
  }
  return json;
}
