import { randomBytes, randomUUID } from 'node:crypto';
import { isBindingRevision } from '../app-environments/access.js';
import type { SnapshotTransaction } from '../app-environments/snapshot.js';
import { sealV2 } from '../provisioning/environment-secrets.js';
import { callerCredentialKind } from './caller-credentials.js';
import { assertUuid } from './runtime-types.js';

type CallerIssuance = Readonly<{
  appId: string;
  appEnvironmentId: string;
  gatewayEnvironmentId: string;
  expectedGeneration: string;
  requestId: string;
}>;

/** Service-only. SQL fences the environment and discards fresh candidates on idempotent retries. */
export async function issueEnvironmentCaller(
  tx: SnapshotTransaction, input: CallerIssuance, env: NodeJS.ProcessEnv = process.env,
): Promise<{ reservationId: string }> {
  try {
    const { gatewayEnvironmentId, appId, appEnvironmentId, expectedGeneration, requestId } = input;
    const kind = callerCredentialKind(gatewayEnvironmentId, appId);
    assertUuid(appEnvironmentId);
    assertUuid(requestId);
    if (!isBindingRevision(expectedGeneration)) throw Error();

    const secretId = randomUUID();
    const ciphertext = sealV2({ appId, appEnvironmentId, kind }, secretId, randomBytes(32).toString('base64url'), env);
    const { rows } = await tx.query(
      `select amux.app_api_issue_environment_caller(
        $1::uuid, $2::uuid, $3::uuid, $4::bigint, $5::uuid, $6::uuid, $7::text
      ) as reservation_id`,
      [gatewayEnvironmentId, appId, appEnvironmentId, expectedGeneration, requestId, secretId, ciphertext],
    );
    if (rows.length !== 1) throw Error();
    const reservationId = rows[0].reservation_id;
    assertUuid(reservationId);
    return { reservationId };
  } catch {
    // Driver errors may contain bound secret material.
    throw Error('credential operation failed');
  }
}
