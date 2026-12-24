// AES-256-GCM re-encryption helper matching
// `services/fc/src/lib/provisioning/app-secrets.ts` byte-for-byte.
//
// Ciphertext layout: base64(iv(12) || authTag(16) || ciphertext)
// AAD:
//   - `amux.app_secrets.ciphertext`  -> row.kind
//   - `amux.app_env_vars.ciphertext` -> `env:${row.key}` (when row.is_secret === true)

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const ALGO = "aes-256-gcm";
const IV_LEN = 12;
const TAG_LEN = 16;

export function decodeAes256Key(base64Key, label) {
  const trimmed = (base64Key ?? "").trim();
  if (!trimmed) throw new Error(`${label} is empty`);
  const key = Buffer.from(trimmed, "base64");
  if (key.length !== 32) {
    throw new Error(`${label} must decode to 32 bytes (got ${key.length})`);
  }
  return key;
}

export function openCiphertext(aad, ciphertext, keyBuf) {
  const buf = Buffer.from(ciphertext, "base64");
  if (buf.length < IV_LEN + TAG_LEN) {
    throw new Error(`ciphertext for AAD "${aad}" is too short (${buf.length} bytes)`);
  }
  const iv = buf.subarray(0, IV_LEN);
  const tag = buf.subarray(IV_LEN, IV_LEN + TAG_LEN);
  const data = buf.subarray(IV_LEN + TAG_LEN);
  const decipher = createDecipheriv(ALGO, keyBuf, iv);
  decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
}

export function sealPlaintext(aad, plaintext, keyBuf) {
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv(ALGO, keyBuf, iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, encrypted]).toString("base64");
}

export function reencryptCiphertext(aad, ciphertext, sourceKeyBuf, targetKeyBuf) {
  const plaintext = openCiphertext(aad, ciphertext, sourceKeyBuf);
  if (sourceKeyBuf.equals(targetKeyBuf)) {
    return ciphertext;
  }
  return sealPlaintext(aad, plaintext, targetKeyBuf);
}

export function reencryptAppSecretRow(row, sourceKeyBuf, targetKeyBuf) {
  if (!row.ciphertext) return row;
  const aad = String(row.kind);
  return {
    ...row,
    ciphertext: reencryptCiphertext(aad, row.ciphertext, sourceKeyBuf, targetKeyBuf),
  };
}

export function reencryptAppEnvVarRow(row, sourceKeyBuf, targetKeyBuf) {
  if (!row.is_secret || !row.ciphertext) return row;
  const aad = `env:${String(row.key)}`;
  return {
    ...row,
    ciphertext: reencryptCiphertext(aad, row.ciphertext, sourceKeyBuf, targetKeyBuf),
  };
}

/**
 * Generate synthetic G1 rows (`amux.sso_org_bindings` + `amux.sso_identities`)
 * from exported G0/G2 rows so migrated Betly staff land on their original
 * `user_id` UUID when signing in via Partner Login Handoff.
 */
export function buildPreseededSsoRows({ orgs, publicUsers, agents }) {
  const agentUserIds = new Set(
    (agents ?? []).map((a) => a.user_id).filter(Boolean),
  );
  const nowIso = new Date().toISOString();

  const bindings = (orgs ?? []).map((o) => ({
    provider: "betly",
    tenant_id: o.id,
    org_id: o.id,
    tenant_name: o.name ?? null,
    permanent_code: null,
    bound_by: null,
    created_at: nowIso,
    updated_at: nowIso,
  }));

  const seen = new Set();
  const identities = [];
  for (const u of publicUsers ?? []) {
    if (u.deleted_at) continue;
    const adminType = Number(u.admin_type ?? 1);
    if (adminType < 2) continue;
    const userId = u.auth_user_id || u.id;
    if (!userId || !u.org_id) continue;
    if (agentUserIds.has(userId)) continue;
    const key = `betly:${u.org_id}:${u.id}:${u.org_id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    identities.push({
      provider: "betly",
      tenant_id: u.org_id,
      subject: u.id,
      org_id: u.org_id,
      user_id: userId,
      created_at: nowIso,
      last_login_at: null,
    });
  }

  return { bindings, identities };
}
