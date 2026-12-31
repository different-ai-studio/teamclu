/**
 * Token connections — the key pair a connection signs with.
 *
 * A token connection stores no credential for the business system. The cloud
 * signs a short-lived token saying who asked, and the business system checks
 * it against the public half it was given. One pair per connection, so a
 * token signed for one business system does not verify at another.
 *
 * The private half is generated here and never leaves the cloud: it is sealed
 * under its own kind, so it cannot be opened as a connection credential.
 */

import { randomBytes } from "node:crypto";
import { exportPKCS8, exportSPKI, generateKeyPair, importPKCS8, SignJWT } from "jose";
import { open, seal } from "../provisioning/app-secrets.js";

export const APPROVAL_SIGNING_KEY_KIND = "approval_connection_signing_key";
export const SIGNING_ALG = "ES256";
export const TOKEN_ISSUER = "teamclu";
/** Long enough to send one request, too short to keep for another. */
export const TOKEN_TTL_SECONDS = 300;

export type SigningKey = {
  /** Goes into the token header as `kid`, so the business system can tell keys apart across a change. */
  keyId: string;
  /** SPKI PEM. Safe to show: the admin copies it to the business system. */
  publicKeyPem: string;
  /** PKCS#8 PEM, sealed. */
  sealedPrivateKey: string;
};

export async function newSigningKey(): Promise<SigningKey> {
  const { privateKey, publicKey } = await generateKeyPair(SIGNING_ALG, { extractable: true });
  return {
    keyId: `k_${randomBytes(8).toString("hex")}`,
    publicKeyPem: (await exportSPKI(publicKey)).trim(),
    sealedPrivateKey: seal(APPROVAL_SIGNING_KEY_KIND, await exportPKCS8(privateKey)),
  };
}

/** The code of the action a token connection owns. The database trigger builds the same string. */
export function builtinActionCode(connectionId: string): string {
  return `connection.token_${connectionId.replace(/-/g, "")}`;
}

export type TokenClaims = {
  /** The id of the call record; the business system can use it to refuse a repeat. */
  callId: string;
  /** The connection's name: the business system this token is for. */
  audience: string;
  /** Seconds since the epoch. */
  issuedAt: number;
  /** Verified email of the person who asked. */
  requester: string;
  /** Verified email of the person who approved; only on a token signed after an approval. */
  approver?: string;
  /** Display name of the agent that sends the request. */
  agent: string;
  method: string;
  /** With its query string, exactly as sent. */
  path: string;
  /** Hex SHA-256 of the body bytes sent; of the empty string when there is no body. */
  bodySha256: string;
};

/**
 * One token for one request. It names the method, the path and the body's
 * digest, so it cannot carry a different request than the one it was signed for.
 */
export async function signApprovalToken(sealedPrivateKey: string, keyId: string, c: TokenClaims): Promise<string> {
  const key = await importPKCS8(open(APPROVAL_SIGNING_KEY_KIND, sealedPrivateKey), SIGNING_ALG);
  return new SignJWT({
    requester: c.requester,
    ...(c.approver ? { approver: c.approver } : {}),
    agent: c.agent,
    method: c.method,
    path: c.path,
    body_sha256: c.bodySha256,
  })
    .setProtectedHeader({ alg: SIGNING_ALG, kid: keyId, typ: "JWT" })
    .setIssuer(TOKEN_ISSUER)
    .setAudience(c.audience)
    .setJti(c.callId)
    .setIssuedAt(c.issuedAt)
    .setExpirationTime(c.issuedAt + TOKEN_TTL_SECONDS)
    .sign(key);
}
