// Aliyun EMAS Android push (#2234): request shape, batching, dead devices,
// configuration. The SDK is replaced by a recording fake.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ALIYUN_PUSH_MAX_DEVICES,
  ANDROID_NOTIFICATION_CHANNEL_ID,
  ANDROID_POPUP_ACTIVITY,
  aliyunPushCredentials,
  aliyunPushFromEnv,
  buildAliyunPushRequest,
  createAliyunPushClient,
  isAliyunNonTargetError,
  readAliyunAppKey,
  readAliyunVendorOptions,
} from '../src/lib/aliyun-push.js';
import { mentionPlainText, notificationPlainText } from '../src/lib/notification-text.js';

const NOW = new Date('2026-12-07T10:00:00.123Z');
const NO_VENDOR = { categories: new Set<string>(), xiaomiChannelId: null };

function notice(deviceIds: string[], extra = {}) {
  return {
    deviceIds, title: 'Alice', body: 'hi there', sessionId: 'sess-1', badge: 3,
    ext: { session_id: 'sess-1', team_id: 'team-1', message_id: 'm1', sender_actor_id: null, kind: 'message' },
    ...extra,
  };
}

function apiError(statusCode: number, code: string) {
  return Object.assign(new Error(code), { statusCode, code });
}

function fakeSdk({ pushImpl = null, unavailable = [] as string[] } = {}) {
  const pushes: any[] = [];
  const checks: any[] = [];
  return {
    pushes, checks,
    sdk: {
      async push(params) {
        pushes.push(params);
        if (pushImpl) return pushImpl(params, pushes.length);
        return { body: { messageId: `msg-${pushes.length}` } };
      },
      async checkDevices(params) {
        checks.push(params);
        const ids = params.deviceIds.split(',');
        return {
          body: { deviceCheckInfos: { deviceCheckInfo: ids.map((deviceId) => ({ deviceId, available: !unavailable.includes(deviceId) })) } },
        };
      },
    },
  };
}

test('buildAliyunPushRequest: the documented NOTICE + vendor popup parameters', () => {
  const req = buildAliyunPushRequest(notice(['d1', 'd2']), { appKey: 123456, vendor: NO_VENDOR, now: NOW });
  assert.equal(req.appKey, 123456);
  assert.equal(req.target, 'DEVICE');
  assert.equal(req.targetValue, 'd1,d2');
  assert.equal(req.deviceType, 'ANDROID');
  assert.equal(req.pushType, 'NOTICE');
  assert.equal(req.title, 'Alice');
  assert.equal(req.body, 'hi there');
  assert.equal(req.androidNotificationChannel, ANDROID_NOTIFICATION_CHANNEL_ID);
  assert.equal(req.androidNotificationChannel, 'teamclu_messages');
  assert.equal(req.storeOffline, true);
  assert.equal(req.androidRemind, true);
  assert.equal(req.androidPopupActivity, ANDROID_POPUP_ACTIVITY);
  assert.equal(req.androidPopupActivity, 'com.teamclu.push.TeamCluPopupActivity');
  assert.equal(req.androidPopupTitle, 'Alice');
  assert.equal(req.androidPopupBody, 'hi there');
  assert.equal(req.androidBadgeSetNum, 3);
  assert.equal(req.androidBadgeClass, 'com.teamclu.MainActivity');
  assert.equal(req.androidNotificationThreadId, 'sess-1');
  assert.equal(req.expireTime, '2026-12-08T10:00:00Z');
  // Nulls are dropped, everything else is a string.
  assert.deepEqual(JSON.parse(req.androidExtParameters as string), {
    session_id: 'sess-1', team_id: 'team-1', message_id: 'm1', kind: 'message',
  });
  // No vendor classification unless it was approved.
  for (const key of ['androidMessageHuaweiCategory', 'androidMessageOppoCategory', 'androidMessageVivoCategory',
    'androidNotificationHonorChannel', 'androidNotificationXiaomiChannel', 'androidMeizuNoticeMsgType']) {
    assert.equal(key in req, false, key);
  }
});

test('buildAliyunPushRequest: approved vendor classes', () => {
  const vendor = readAliyunVendorOptions({
    ALIYUN_PUSH_VENDOR_CATEGORIES: 'huawei, Honor,oppo,vivo,meizu,unknown',
    ALIYUN_PUSH_XIAOMI_CHANNEL_ID: 'mi-im',
  });
  const req = buildAliyunPushRequest(notice(['d1']), { appKey: 1, vendor, now: NOW });
  assert.equal(req.androidMessageHuaweiCategory, 'IM');
  assert.equal(req.androidNotificationHonorChannel, 'NORMAL');
  assert.equal(req.androidMessageOppoCategory, 'IM');
  assert.equal(req.androidMessageVivoCategory, 'IM');
  assert.equal(req.androidMeizuNoticeMsgType, 1);
  assert.equal(req.androidNotificationXiaomiChannel, 'mi-im');
  assert.equal(vendor.categories.has('unknown'), false);
});

test('client: batches of at most 1000 device ids, duplicates collapsed', async () => {
  const fake = fakeSdk();
  const client = createAliyunPushClient({ appKey: 1, sdk: fake.sdk, now: () => NOW });
  const ids = Array.from({ length: 2101 }, (_, i) => `dev-${i}`);
  const r = await client.send(notice([...ids, 'dev-0']));
  assert.equal(fake.pushes.length, 3);
  assert.equal(fake.pushes[0].targetValue.split(',').length, ALIYUN_PUSH_MAX_DEVICES);
  assert.equal(fake.pushes[2].targetValue.split(',').length, 101);
  assert.equal(r.sent, 2101);
  assert.equal(r.failed, 0);
  assert.deepEqual(r.dead, []);
  assert.deepEqual(r.messageIds, ['msg-1', 'msg-2', 'msg-3']);
  assert.equal(fake.checks.length, 0);
});

test('client: a target rejection checks the devices, reports the dead ones and resends to the rest', async () => {
  const fake = fakeSdk({
    unavailable: ['gone'],
    pushImpl: (params, n) => {
      if (n === 1) throw apiError(400, 'InvalidParameter.TargetValue');
      return { body: { messageId: 'retry' } };
    },
  });
  const client = createAliyunPushClient({ appKey: 7, sdk: fake.sdk, now: () => NOW });
  const r = await client.send(notice(['ok-1', 'gone', 'ok-2']));
  assert.deepEqual(fake.checks, [{ appKey: 7, deviceIds: 'ok-1,gone,ok-2' }]);
  assert.deepEqual(r.dead, ['gone']);
  assert.equal(fake.pushes.length, 2);
  assert.equal(fake.pushes[1].targetValue, 'ok-1,ok-2');
  assert.equal(r.sent, 2);
  assert.equal(r.failed, 0);
});

test('client: credentials / throttling / 5xx never revoke anything', async () => {
  for (const err of [
    apiError(403, 'Forbidden.RAM'),
    apiError(400, 'InvalidAccessKeyId.NotFound'),
    apiError(429, 'Throttling.User'),
    apiError(503, 'ServiceUnavailable'),
    new Error('socket hang up'),
  ]) {
    const fake = fakeSdk({ unavailable: ['d1'], pushImpl: () => { throw err; } });
    const client = createAliyunPushClient({ appKey: 1, sdk: fake.sdk });
    const r = await client.send(notice(['d1', 'd2']));
    assert.equal(fake.checks.length, 0, String(err));
    assert.deepEqual(r.dead, []);
    assert.equal(r.failed, 2);
  }
});

test('client: a rejection with every device available is a failure, not a revoke', async () => {
  const fake = fakeSdk({ pushImpl: () => { throw apiError(400, 'InvalidParameter'); } });
  const client = createAliyunPushClient({ appKey: 1, sdk: fake.sdk });
  const r = await client.send(notice(['d1']));
  assert.equal(fake.checks.length, 1);
  assert.deepEqual(r.dead, []);
  assert.equal(r.failed, 1);
  assert.equal(fake.pushes.length, 1);
});

test('isAliyunNonTargetError', () => {
  assert.equal(isAliyunNonTargetError(apiError(400, 'InvalidParameter')), false);
  assert.equal(isAliyunNonTargetError(apiError(400, 'SignatureDoesNotMatch')), true);
  assert.equal(isAliyunNonTargetError(apiError(500, 'InternalError')), true);
  assert.equal(isAliyunNonTargetError(new Error('ECONNRESET')), true);
});

test('configuration: AppKey, AK, RRSA', () => {
  assert.equal(readAliyunAppKey({}), null);
  assert.equal(readAliyunAppKey({ ALIYUN_PUSH_APP_KEY: ' 335545921 ' }), 335545921);
  assert.equal(readAliyunAppKey({ ALIYUN_PUSH_APP_KEY: 'abc' }), null);

  assert.equal(aliyunPushCredentials({}), null);
  assert.deepEqual(
    aliyunPushCredentials({ ALIYUN_PUSH_ACCESS_KEY_ID: 'id', ALIYUN_PUSH_ACCESS_KEY_SECRET: 'secret' }),
    { accessKeyId: 'id', accessKeySecret: 'secret' },
  );
  // The default ACCESS_KEY_ID (possibly MinIO's) is never borrowed.
  assert.equal(aliyunPushCredentials({ ACCESS_KEY_ID: 'minio', ACCESS_KEY_SECRET: 'x' }), null);
  assert.equal(aliyunPushCredentials({ APPS_ALIYUN_CREDENTIAL_MODE: 'rrsa' }), null);
  const rrsa = aliyunPushCredentials({
    APPS_ALIYUN_CREDENTIAL_MODE: 'rrsa',
    ALIBABA_CLOUD_ROLE_ARN: 'acs:ram::1:role/fc',
    ALIBABA_CLOUD_OIDC_PROVIDER_ARN: 'acs:ram::1:oidc-provider/ack',
    ALIBABA_CLOUD_OIDC_TOKEN_FILE: '/var/run/token',
    APPS_REGION: 'cn-hangzhou',
  });
  assert.ok(rrsa && 'credential' in rrsa && rrsa.credential);
});

test('aliyunPushFromEnv: off without AppKey or credentials', () => {
  assert.equal(aliyunPushFromEnv({}), null);
  assert.equal(aliyunPushFromEnv({ ALIYUN_PUSH_APP_KEY: '1' }), null);
  const client = aliyunPushFromEnv({
    ALIYUN_PUSH_APP_KEY: '1', ALIYUN_PUSH_ACCESS_KEY_ID: 'id', ALIYUN_PUSH_ACCESS_KEY_SECRET: 's',
  });
  assert.equal(typeof client?.send, 'function');
});

test('notification text: mentions and Markdown out, one line, capped', () => {
  assert.equal(
    mentionPlainText('[Mentioned agents: Coder, Writer]\nplease look'),
    '@Coder @Writer please look',
  );
  assert.equal(
    mentionPlainText('ask [Mentioned: Bob|instruction: be nice] and run [Skill: deploy|instruction: x]'),
    'ask @Bob and run /deploy',
  );
  assert.equal(
    notificationPlainText('# Title\n\n**bold** and `code` see [link](https://x.y)\n- item'),
    'Title bold and code see link • item',
  );
  const long = notificationPlainText('x'.repeat(200), 80);
  assert.equal(long.length, 80);
  assert.ok(long.endsWith('…'));
  assert.equal(notificationPlainText(null), '');
});
