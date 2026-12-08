// services/fc/src/lib/aliyun-push.ts
//
// Android push through Aliyun EMAS Mobile Push (#2234). Most of our Android
// users are in mainland China on phones without Google services, so neither
// FCM nor the Expo push service reaches them; EMAS does, through its own
// connection while the app runs and through the phone vendor's push service
// (Huawei, Honor, Xiaomi, OPPO, vivo, Meizu — FCM abroad) once it is killed.
//
// A device is addressed by its EMAS deviceId, stored as the `token` of an
// `amux.device_push_tokens` row with provider 'aliyun'.
//
// Configuration (all optional; without an AppKey or credentials every aliyun
// row is skipped and APNs is unaffected):
//
//   ALIYUN_PUSH_APP_KEY             the EMAS Android app's AppKey (numeric)
//   ALIYUN_PUSH_ACCESS_KEY_ID       AK for self-host / Belayo. A dedicated pair:
//   ALIYUN_PUSH_ACCESS_KEY_SECRET   the default ACCESS_KEY_ID may be MinIO's.
//   (RRSA)                          without an AK, APPS_ALIYUN_CREDENTIAL_MODE=rrsa
//                                   and the ALIBABA_CLOUD_ROLE_ARN /
//                                   _OIDC_PROVIDER_ARN / _OIDC_TOKEN_FILE trio
//                                   (Hangzhou production) are used, as the app
//                                   platform and diagnostics already do.
//   ALIYUN_PUSH_VENDOR_CATEGORIES   comma list of vendors whose IM / private-
//                                   message classification has been approved:
//                                   huawei, honor, oppo, vivo, meizu. Sent only
//                                   for those — asking for an unapproved
//                                   class can get the push rejected.
//   ALIYUN_PUSH_XIAOMI_CHANNEL_ID   the channel id Xiaomi granted, if any.
import PushClient, * as $push from '@alicloud/push20160801';
import { Config } from '@alicloud/openapi-client';
import Credential, { OIDCRoleArnCredentialsProvider } from '@alicloud/credentials';
import { appsRegion } from './app-platform/region.js';

/**
 * Android notification channel every push is posted to. The Expo app creates
 * it at startup (apps/expo/src/features/notifications/android-push.ts) — keep
 * the two equal, or Android 8+ drops the notification for an unknown channel.
 */
export const ANDROID_NOTIFICATION_CHANNEL_ID = 'teamclu_messages';

/**
 * The Expo app's Android package, its launcher activity (the badge needs it on
 * Huawei / Honor) and the vendor-channel click target written by
 * apps/expo/plugins/withAliyunPush.js. Change them together.
 */
export const ANDROID_APP_PACKAGE = 'com.teamclu';
export const ANDROID_MAIN_ACTIVITY = `${ANDROID_APP_PACKAGE}.MainActivity`;
export const ANDROID_POPUP_ACTIVITY = `${ANDROID_APP_PACKAGE}.push.TeamCluPopupActivity`;

/** Push API limit for Target=DEVICE. */
export const ALIYUN_PUSH_MAX_DEVICES = 1000;
/** CheckDevices API limit. */
export const ALIYUN_CHECK_MAX_DEVICES = 100;
/** A chat notification older than this is not worth showing. */
const OFFLINE_TTL_MS = 24 * 60 * 60 * 1000;

const VENDORS = new Set(['huawei', 'honor', 'oppo', 'vivo', 'meizu']);

export type AliyunVendorOptions = {
  categories: Set<string>;
  xiaomiChannelId: string | null;
};

/** What the dispatcher hands over for one batch: same content, same badge. */
export type AliyunNotice = {
  deviceIds: string[];
  title: string;
  body: string;
  sessionId: string;
  badge: number;
  /** Becomes AndroidExtParameters; values are stringified, nulls dropped. */
  ext: Record<string, unknown>;
};

export type AliyunSendResult = {
  sent: number;
  failed: number;
  /** Device ids EMAS reports as unavailable: revoke them. */
  dead: string[];
  messageIds: string[];
};

/** The two SDK calls this module makes; injectable for tests. */
export type AliyunPushSdk = {
  push(params: Record<string, unknown>): Promise<{ body?: { messageId?: string } }>;
  checkDevices(params: { appKey: number; deviceIds: string }): Promise<{
    body?: { deviceCheckInfos?: { deviceCheckInfo?: Array<{ deviceId?: string; available?: boolean }> } };
  }>;
};

const trimmed = (v: string | undefined) => v?.trim() || '';

export function readAliyunVendorOptions(env: NodeJS.ProcessEnv = process.env): AliyunVendorOptions {
  const categories = new Set(
    trimmed(env.ALIYUN_PUSH_VENDOR_CATEGORIES)
      .split(',')
      .map((v) => v.trim().toLowerCase())
      .filter((v) => VENDORS.has(v)),
  );
  return { categories, xiaomiChannelId: trimmed(env.ALIYUN_PUSH_XIAOMI_CHANNEL_ID) || null };
}

/** The AppKey as the API wants it (a number), or null when unset / not numeric. */
export function readAliyunAppKey(env: NodeJS.ProcessEnv = process.env): number | null {
  const raw = trimmed(env.ALIYUN_PUSH_APP_KEY);
  if (!/^\d{1,15}$/.test(raw)) return null;
  return Number(raw);
}

let cachedRrsa: { key: string; credential: unknown } | undefined;

/**
 * Credentials for the Push API: a dedicated AK pair first, then RRSA. Null
 * when neither is configured.
 */
export function aliyunPushCredentials(env: NodeJS.ProcessEnv = process.env):
  | { accessKeyId: string; accessKeySecret: string }
  | { credential: unknown }
  | null {
  const id = trimmed(env.ALIYUN_PUSH_ACCESS_KEY_ID);
  const secret = trimmed(env.ALIYUN_PUSH_ACCESS_KEY_SECRET);
  if (id && secret) return { accessKeyId: id, accessKeySecret: secret };
  if (trimmed(env.APPS_ALIYUN_CREDENTIAL_MODE) !== 'rrsa') return null;
  const role = trimmed(env.ALIBABA_CLOUD_ROLE_ARN);
  const issuer = trimmed(env.ALIBABA_CLOUD_OIDC_PROVIDER_ARN);
  const tokenFile = trimmed(env.ALIBABA_CLOUD_OIDC_TOKEN_FILE);
  if (!role || !issuer || !tokenFile) return null;
  // Same STS endpoint as the app platform's RRSA client (aliyun/oss.ts).
  const stsEndpoint = `sts-vpc.${appsRegion(env)}.aliyuncs.com`;
  const key = JSON.stringify([role, issuer, tokenFile, stsEndpoint]);
  if (cachedRrsa?.key !== key) {
    const provider = OIDCRoleArnCredentialsProvider.builder()
      .withRoleArn(role)
      .withOIDCProviderArn(issuer)
      .withOIDCTokenFilePath(tokenFile)
      .withStsEndpoint(stsEndpoint)
      .build();
    cachedRrsa = { key, credential: new Credential.default(null, provider) };
  }
  return { credential: cachedRrsa.credential };
}

/** The real SDK behind `AliyunPushSdk`. */
export function createAliyunPushSdk(credentials: NonNullable<ReturnType<typeof aliyunPushCredentials>>): AliyunPushSdk {
  // The push API lives in cn-hangzhou; the SDK maps it to cloudpush.aliyuncs.com.
  const config = new Config({ ...credentials, regionId: 'cn-hangzhou', endpoint: 'cloudpush.aliyuncs.com' } as any);
  const Ctor = (PushClient as any).default ?? PushClient;
  const client = new Ctor(config);
  return {
    push: (params) => client.push(new $push.PushRequest(params)),
    checkDevices: (params) => client.checkDevices(new $push.CheckDevicesRequest(params)),
  };
}

/** `ExpireTime` wants ISO 8601 UTC without milliseconds. */
function isoSeconds(d: Date): string {
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function extParameters(ext: Record<string, unknown>): string {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(ext)) {
    if (v === null || v === undefined || v === '') continue;
    out[k] = typeof v === 'string' ? v : String(v);
  }
  return JSON.stringify(out);
}

/**
 * The `Push` request for one batch. Parameter names are the SDK's
 * (@alicloud/push20160801 PushRequest), checked against its typings.
 */
export function buildAliyunPushRequest(
  notice: Omit<AliyunNotice, 'deviceIds'> & { deviceIds: string[] },
  { appKey, vendor, now = new Date() }: { appKey: number; vendor: AliyunVendorOptions; now?: Date },
): Record<string, unknown> {
  const req: Record<string, unknown> = {
    appKey,
    target: 'DEVICE',
    targetValue: notice.deviceIds.join(','),
    deviceType: 'ANDROID',
    // NOTICE, not MESSAGE: a MESSAGE is pass-through and never becomes a
    // system notification while the app is dead.
    pushType: 'NOTICE',
    title: notice.title,
    body: notice.body,
    androidExtParameters: extParameters(notice.ext),
    androidNotificationChannel: ANDROID_NOTIFICATION_CHANNEL_ID,
    // Proprietary channel: one session's notifications collapse together.
    androidNotificationThreadId: notice.sessionId,
    androidNotifyType: 'BOTH',
    // Offline device → hand the notice to the vendor channel (辅助弹窗). The
    // vendor notification opens AndroidPopupActivity, which receives the
    // ext parameters in onSysNoticeOpened.
    storeOffline: true,
    expireTime: isoSeconds(new Date(now.getTime() + OFFLINE_TTL_MS)),
    androidRemind: true,
    androidPopupActivity: ANDROID_POPUP_ACTIVITY,
    androidPopupTitle: notice.title,
    androidPopupBody: notice.body,
    // Badge: Huawei / Honor (vendor and proprietary channel), vivo (proprietary).
    androidBadgeSetNum: Math.max(0, Math.min(99, notice.badge)),
    androidBadgeClass: ANDROID_MAIN_ACTIVITY,
  };

  // Vendor message classification. Without an approved IM / private-message
  // class a vendor treats the push as marketing and caps it per day.
  if (vendor.categories.has('huawei')) req.androidMessageHuaweiCategory = 'IM';
  if (vendor.categories.has('honor')) req.androidNotificationHonorChannel = 'NORMAL';
  if (vendor.categories.has('oppo')) req.androidMessageOppoCategory = 'IM';
  if (vendor.categories.has('vivo')) req.androidMessageVivoCategory = 'IM';
  // 1 = private message. TODO(#2234 P2): confirm Meizu needs no template id
  // for private messages once the Meizu console is set up.
  if (vendor.categories.has('meizu')) req.androidMeizuNoticeMsgType = 1;
  if (vendor.xiaomiChannelId) req.androidNotificationXiaomiChannel = vendor.xiaomiChannelId;
  return req;
}

function errorCode(err: any): string {
  return String(err?.code ?? err?.data?.Code ?? '');
}

function errorStatus(err: any): number | null {
  const s = err?.statusCode ?? err?.data?.statusCode;
  return Number.isInteger(s) ? s : null;
}

/**
 * A failure that is FC's (credentials, permissions, throttling) or Aliyun's
 * (5xx, network) rather than the target list's. Never revoke tokens on these:
 * one bad deploy would wipe every Android user's registration — the same rule
 * as APNs' isDeadTokenResponse.
 */
export function isAliyunNonTargetError(err: unknown): boolean {
  const status = errorStatus(err);
  if (status === null) return true; // no HTTP answer at all: network / client error
  if (status === 401 || status === 403 || status === 429 || status >= 500) return true;
  return /^(InvalidAccessKeyId|SignatureDoesNotMatch|InvalidSecurityToken|Forbidden|NoPermission|Throttling|ServiceUnavailable|InternalError|InvalidAppKey|AppKey)/i
    .test(errorCode(err));
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * The dispatcher-facing client: chunks a batch to the API limit, sends, and
 * works out dead devices.
 *
 * Dead devices. The Push API takes a whole comma-separated list and reports
 * delivery asynchronously (receipts / QueryPushStatByMsg — #2234 P2), so a
 * single gone device does not show up in a successful answer. When a push is
 * rejected for a reason that is about the targets (a 4xx that is not
 * auth / throttling), FC asks CheckDevices which of them are unavailable,
 * revokes those, and sends once more to the rest.
 */
export function createAliyunPushClient({
  appKey, sdk, vendor = { categories: new Set(), xiaomiChannelId: null }, now = () => new Date(),
}: {
  appKey: number;
  sdk: AliyunPushSdk;
  vendor?: AliyunVendorOptions;
  now?: () => Date;
}) {
  async function unavailable(deviceIds: string[]): Promise<Set<string>> {
    const dead = new Set<string>();
    for (const part of chunk(deviceIds, ALIYUN_CHECK_MAX_DEVICES)) {
      const res = await sdk.checkDevices({ appKey, deviceIds: part.join(',') });
      for (const info of res?.body?.deviceCheckInfos?.deviceCheckInfo ?? []) {
        if (info?.deviceId && info.available === false) dead.add(info.deviceId);
      }
    }
    return dead;
  }

  async function sendOne(notice: AliyunNotice, deviceIds: string[], out: AliyunSendResult) {
    const push = async (ids: string[]) => {
      const res = await sdk.push(buildAliyunPushRequest({ ...notice, deviceIds: ids }, { appKey, vendor, now: now() }));
      if (res?.body?.messageId) out.messageIds.push(res.body.messageId);
      out.sent += ids.length;
    };
    try {
      await push(deviceIds);
      return;
    } catch (err) {
      if (isAliyunNonTargetError(err)) {
        out.failed += deviceIds.length;
        console.error('[push] aliyun push failed', {
          sessionId: notice.sessionId, devices: deviceIds.length,
          code: errorCode(err), status: errorStatus(err),
        });
        return;
      }
      let dead: Set<string>;
      try {
        dead = await unavailable(deviceIds);
      } catch (checkErr) {
        out.failed += deviceIds.length;
        console.error('[push] aliyun device check failed', {
          sessionId: notice.sessionId, code: errorCode(checkErr), pushCode: errorCode(err),
        });
        return;
      }
      out.dead.push(...dead);
      const rest = deviceIds.filter((id) => !dead.has(id));
      if (dead.size === 0 || rest.length === 0) {
        if (rest.length > 0) {
          out.failed += rest.length;
          console.error('[push] aliyun push rejected', {
            sessionId: notice.sessionId, devices: rest.length, code: errorCode(err), status: errorStatus(err),
          });
        }
        return;
      }
      try {
        await push(rest);
      } catch (retryErr) {
        out.failed += rest.length;
        console.error('[push] aliyun push retry failed', {
          sessionId: notice.sessionId, devices: rest.length, code: errorCode(retryErr),
        });
      }
    }
  }

  return {
    async send(notice: AliyunNotice): Promise<AliyunSendResult> {
      const out: AliyunSendResult = { sent: 0, failed: 0, dead: [], messageIds: [] };
      const ids = [...new Set(notice.deviceIds.filter(Boolean))];
      for (const part of chunk(ids, ALIYUN_PUSH_MAX_DEVICES)) {
        await sendOne(notice, part, out);
      }
      return out;
    },
  };
}

export type AliyunPushClient = ReturnType<typeof createAliyunPushClient>;

/**
 * The client from the environment, or null (logged once) when the AppKey or
 * credentials are missing — the dispatcher then skips aliyun rows.
 */
export function aliyunPushFromEnv(env: NodeJS.ProcessEnv = process.env): AliyunPushClient | null {
  const appKey = readAliyunAppKey(env);
  if (appKey === null) {
    if (trimmed(env.ALIYUN_PUSH_APP_KEY)) console.error('[push] ALIYUN_PUSH_APP_KEY is not numeric; Android push disabled');
    return null;
  }
  const credentials = aliyunPushCredentials(env);
  if (!credentials) {
    console.error('[push] ALIYUN_PUSH_APP_KEY is set but no credentials '
      + '(ALIYUN_PUSH_ACCESS_KEY_ID/SECRET or RRSA); Android push disabled');
    return null;
  }
  return createAliyunPushClient({
    appKey, sdk: createAliyunPushSdk(credentials), vendor: readAliyunVendorOptions(env),
  });
}
