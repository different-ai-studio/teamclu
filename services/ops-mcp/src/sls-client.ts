import Credential, { OIDCRoleArnCredentialsProvider } from "@alicloud/credentials";
import { $OpenApiUtil } from "@alicloud/openapi-core";
import SlsClient, { GetLogsV2Request } from "@alicloud/sls20201230";

const REGION = "cn-hangzhou";
const PROJECT = "teamclu-prod-logs-1664167993086068";
const LOGSTORE = "application-stdout";
const MAX_LIMIT = 100;
const PAGE_SIZE = 4;
const MAX_ROWS_JSON_BYTES = 128 * 1_024;
const PAGE_LAUNCH_WINDOW_MS = 6_000;
const CONNECT_TIMEOUT_MS = 2_000;
const QUERY_FAILED = "SLS log query failed";

type QueryRequest = { query: string; from: number; to: number; limit: number };
type QueryResult = { rows: Record<string, unknown>[]; complete: boolean; truncated?: boolean };

function rowJsonBytes(row: Record<string, string>, available: number): number {
  if (row === null || typeof row !== "object" || Array.isArray(row)) throw new Error(QUERY_FAILED);

  // UTF-16 lengths are a lower bound for JSON's UTF-8 bytes. Reject large
  // fields before JSON.stringify can allocate an escaped copy of the row.
  let minimum = 0;
  for (const key in row) {
    if (!Object.hasOwn(row, key)) continue;
    const value = row[key];
    if (typeof value !== "string") throw new Error(QUERY_FAILED);
    minimum += key.length + value.length + 5;
    if (minimum > available) return minimum;
  }
  return Buffer.byteLength(JSON.stringify(row));
}

export function createSlsQuery(env: NodeJS.ProcessEnv = process.env) {
  const roleArn = env.ALIBABA_CLOUD_ROLE_ARN?.trim();
  const oidcProviderArn = env.ALIBABA_CLOUD_OIDC_PROVIDER_ARN?.trim();
  const tokenFile = env.ALIBABA_CLOUD_OIDC_TOKEN_FILE?.trim();
  if (!roleArn || !oidcProviderArn || !tokenFile) {
    throw new Error("SLS RRSA requires ALIBABA_CLOUD_ROLE_ARN, ALIBABA_CLOUD_OIDC_PROVIDER_ARN, and ALIBABA_CLOUD_OIDC_TOKEN_FILE");
  }

  const provider = OIDCRoleArnCredentialsProvider.builder()
    .withRoleArn(roleArn)
    .withOIDCProviderArn(oidcProviderArn)
    .withOIDCTokenFilePath(tokenFile)
    .withStsEndpoint(`sts-vpc.${REGION}.aliyuncs.com`)
    .withConnectTimeout(CONNECT_TIMEOUT_MS)
    .withReadTimeout(3_000)
    .build();
  const client = new SlsClient.default(new $OpenApiUtil.Config({
    credential: new Credential.default(null, provider),
    regionId: REGION,
    endpoint: `${REGION}-intranet.log.aliyuncs.com`,
    protocol: "HTTPS",
    connectTimeout: CONNECT_TIMEOUT_MS,
    readTimeout: 5_000,
  }));

  return async ({ query, from, to, limit }: QueryRequest): Promise<QueryResult> => {
    if (!Number.isInteger(limit) || limit < 1) throw new Error(QUERY_FAILED);
    const maxRows = Math.min(limit, MAX_LIMIT);
    const deadline = performance.now() + PAGE_LAUNCH_WINDOW_MS;
    const rows: QueryResult["rows"] = [];
    let remainingBytes = MAX_ROWS_JSON_BYTES - 2; // JSON array brackets

    try {
      while (rows.length < maxRows && performance.now() < deadline) {
        const line = Math.min(PAGE_SIZE, maxRows - rows.length);
        const { body } = await client.getLogsV2(PROJECT, LOGSTORE, new GetLogsV2Request({
          query,
          from,
          to,
          line,
          offset: rows.length,
          reverse: true,
        }));
        const page = body?.data;
        if (!Array.isArray(page)) throw new Error(QUERY_FAILED);

        for (const row of page.slice(0, line)) {
          const separatorBytes = rows.length > 0 ? 1 : 0;
          const rowBytes = rowJsonBytes(row, remainingBytes - separatorBytes) + separatorBytes;
          if (rowBytes > remainingBytes) return { rows, complete: false, truncated: true };
          remainingBytes -= rowBytes;
          rows.push(row);
        }

        if (body?.meta?.progress !== "Complete") return { rows, complete: false };
        if (page.length < line || rows.length === maxRows) return { rows, complete: true };
      }
      return { rows, complete: false };
    } catch {
      // SDK errors can include the request, credentials or response body.
      throw new Error(QUERY_FAILED);
    }
  };
}
