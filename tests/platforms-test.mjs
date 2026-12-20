// 多平台模拟测试：全部 mock fetch，不联网、不碰真实账号。
// 跑法：node tests/platforms-test.mjs
import assert from 'node:assert/strict';
import { parseWorkbuddyCredential, workbuddyCheckin, dig } from '../src/platforms/workbuddy.mjs';
import {
  selectQoderCampaigns, qoderCheckin, createQoderAuthorization,
  pollQoderToken, refreshQoderToken,
} from '../src/platforms/qoder.mjs';
import { qrPng } from '../src/qr.mjs';
import { jimengSign, jimengCheckin } from '../src/platforms/jimeng.mjs';
import {
  createTraeIdentity, createPkce, buildTraeAuthUrl, parseTraeCallback,
  deviceProof, jwtExpiresAt, traeCheckin,
} from '../src/platforms/trae.mjs';
import { createHash, createVerify } from 'node:crypto';

let passed = 0;
async function ok(name, fn) { await fn(); passed++; console.log(`ok - ${name}`); }
const jsonRes = (obj, status = 200) => new Response(
  obj === null ? 'null' : JSON.stringify(obj),
  { status, headers: { 'content-type': 'application/json' } },
);

// ---------- WorkBuddy ----------
await ok('WorkBuddy 凭据解析与加密信封拒绝', () => {
  const s = parseWorkbuddyCredential({
    auth: { accessToken: 'tok', expiresAt: 123 },
    account: { uid: 'u1' },
  });
  assert.equal(s.accessToken, 'tok');
  assert.equal(s.uid, 'u1');
  assert.throws(() => parseWorkbuddyCredential({
    auth: { accessToken: { $wbEncrypted: 'x' } }, account: { uid: 'u1' },
  }), /加密信封/);
  assert.equal(dig({ a: { b: { today_checked_in: true } } }, 'today_checked_in'), true);
});

await ok('WorkBuddy 未签→领取成功', async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, headers: opts.headers });
    if (url.endsWith('checkin-activity-status')) {
      return jsonRes({ data: { active: true, today_checked_in: false } });
    }
    return jsonRes({ credit: 100 });
  };
  const r = await workbuddyCheckin({ accessToken: 'tok', uid: 'u1' }, { fetchImpl });
  assert.equal(r.status, 'claimed');
  assert.equal(r.credit, 100);
  assert.equal(calls[0].headers['X-User-Id'], 'u1');
  assert.equal(calls[0].headers.Authorization, 'Bearer tok');
});

await ok('WorkBuddy 已签/401/非签到季', async () => {
  const s = { accessToken: 'tok', uid: 'u1' };
  let r = await workbuddyCheckin(s, {
    fetchImpl: async () => jsonRes({ data: { active: true, today_checked_in: true, today_credit: 100 } }),
  });
  assert.equal(r.status, 'done');
  r = await workbuddyCheckin(s, { fetchImpl: async () => jsonRes({ code: 401 }, 401) });
  assert.equal(r.status, 'needs_login');
  r = await workbuddyCheckin(s, {
    fetchImpl: async () => jsonRes({ data: { active: false } }),
  });
  assert.equal(r.status, 'inactive');
});

// ---------- Qoder ----------
await ok('Qoder 活动筛选与领取', async () => {
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    campaigns: [
      {
        campaignId: 'c1', actionType: 'CLAIM_BENEFIT', claimStatus: 'CLAIMABLE',
        startAt: now - 3600, endAt: now + 3600, benefit: { kind: 'CREDITS', amount: 100 },
      },
      {
        campaignId: 'c2', actionType: 'OTHER', claimStatus: 'CLAIMABLE',
        startAt: now - 3600, endAt: now + 3600, benefit: { amount: 999 },
      },
    ],
  };
  assert.equal(selectQoderCampaigns(payload, now).length, 1);
  const seen = [];
  const fetchImpl = async (url, opts) => {
    seen.push(opts.headers['Cosy-ClientType']);
    if (url.endsWith('/campaigns')) return jsonRes(payload);
    return jsonRes({ data: { status: 'CLAIMED' } });
  };
  const r = await qoderCheckin({ token: 'tok' }, { fetchImpl });
  assert.equal(r.status, 'claimed');
  assert.equal(r.credit, 100);
  assert.ok(seen.every((v) => v === '10'));
});

// ---------- 即梦 ----------
await ok('即梦签名与领取判定', async () => {
  const expect = createHash('md5').update('9e2c|receive|7|5.8.0|1700000000||11ac').digest('hex');
  assert.equal(jimengSign('/commerce/v1/benefits/credit_receive', 1700000000), expect);
  const session = { sessionid: 'sid', uidTt: 'uid', webId: '1234567890123456789' };
  let r = await jimengCheckin(session, {
    fetchImpl: async () => jsonRes({ ret: '0', data: { receive_quota: 40 } }),
  });
  assert.equal(r.status, 'claimed');
  assert.equal(r.credit, 40);
  r = await jimengCheckin(session, {
    fetchImpl: async () => jsonRes({ ret: '0', data: { receive_quota: 0 } }),
  });
  assert.equal(r.status, 'done');
  r = await jimengCheckin(session, {
    fetchImpl: async () => jsonRes({ ret: '4013' }),
  });
  assert.equal(r.status, 'needs_verification');
});

// ---------- Trae ----------
await ok('Trae 设备身份、授权 URL、回调解析', () => {
  const id = createTraeIdentity();
  assert.match(id.deviceId, /^\d{15}$/);
  assert.match(id.machineId, /^[0-9a-f]{32}$/);
  const pkce = createPkce();
  const url = buildTraeAuthUrl(id, { loginTraceId: 'a'.repeat(32), codeChallenge: pkce.challenge });
  assert.match(url, /^https:\/\/www\.trae\.cn\/authorization\?/);
  assert.match(url, new RegExp(`device_id=${id.deviceId}`));
  const cb = `http://127.0.0.1:17388/authorize?authCodeInfo=${encodeURIComponent(JSON.stringify({ AuthCode: 'code1' }))}`
    + `&userInfo=${encodeURIComponent(JSON.stringify({ UserID: 'u9', ScreenName: 'tester' }))}`
    + `&loginTraceID=${'a'.repeat(32)}&host=api.trae.com.cn`;
  const parsed = parseTraeCallback(cb);
  assert.equal(parsed.authCode, 'code1');
  assert.equal(parsed.userId, 'u9');
  assert.equal(parsed.host, 'api.trae.com.cn');
});

await ok('Trae DeviceProof 签名可验', () => {
  const id = createTraeIdentity();
  const session = { ...id, refreshToken: 'rt-1' };
  const proof = deviceProof(session, 1700000000, 'b'.repeat(32));
  const text = ['POST', '/trae/api/v3/oauth/ExchangeToken', 'ono9krqynydwx5', 'rt-1', 1700000000, 'b'.repeat(32)].join('\n');
  const verify = createVerify('sha256');
  verify.update(text);
  assert.ok(verify.verify(
    { key: id.publicKeyPem, dsaEncoding: 'ieee-p1363' },
    Buffer.from(proof.Signature, 'base64'),
  ));
});

function fakeJwt(expSec) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64({ alg: 'none' })}.${b64({ exp: expSec })}.sig`;
}

await ok('Trae 签到：status 未签→claim 成功', async () => {
  const id = createTraeIdentity();
  const session = {
    ...id,
    accessToken: fakeJwt(Math.floor(Date.now() / 1000) + 7 * 86400),
    refreshToken: 'rt',
    userId: 'u9',
  };
  assert.ok(jwtExpiresAt(session.accessToken) > Date.now());
  const bodies = [];
  const fetchImpl = async (url, opts) => {
    bodies.push(JSON.parse(opts.body));
    assert.match(opts.headers.authorization, /^Cloud-IDE-JWT /);
    assert.equal(opts.headers['x-device-id'], id.deviceId);
    if (url.endsWith('/status')) return jsonRes({ code: 0, checked_in: false, credits: 500 });
    return jsonRes({ code: 0, reward: 100 });
  };
  const r = await traeCheckin(session, { fetchImpl });
  assert.equal(r.status, 'claimed');
  assert.equal(r.credit, 100);
  assert.deepEqual(bodies[0], { req_source: 1 });
});

await ok('Trae 签到：已签跳过、refresh 失效报 needs_login', async () => {
  const id = createTraeIdentity();
  const fresh = {
    ...id,
    accessToken: fakeJwt(Math.floor(Date.now() / 1000) + 7 * 86400),
    refreshToken: 'rt',
  };
  let r = await traeCheckin(fresh, {
    fetchImpl: async () => jsonRes({ code: 0, checked_in: true, credits: 600 }),
  });
  assert.equal(r.status, 'done');
  const stale = { ...id, accessToken: fakeJwt(Math.floor(Date.now() / 1000) - 10), refreshToken: 'bad' };
  r = await traeCheckin(stale, {
    fetchImpl: async () => jsonRes({
      ResponseMetadata: { Error: { Code: '20101', Message: 'refresh token is invalid' } },
    }),
  });
  assert.equal(r.status, 'needs_login');
});

await ok('Qoder 设备授权：URL、轮询、续期', async () => {
  const auth = createQoderAuthorization();
  assert.match(auth.authUrl, /^https:\/\/qoder\.cn\/device\/selectAccounts\?/);
  assert.match(auth.authUrl, /challenge_method=S256/);
  // 未授权 404 → null
  let r = await pollQoderToken(auth, async () => new Response('', { status: 404 }));
  assert.equal(r, null);
  // 授权后返回会话
  r = await pollQoderToken(auth, async (url) => {
    assert.match(url, /deviceToken\/poll/);
    return jsonRes({ token: 'dt-1', refresh_token: 'rt-1', user_id: 'u1', user_name: 'tester', expires_in: 2592000 });
  });
  assert.equal(r.token, 'dt-1');
  assert.equal(r.refreshToken, 'rt-1');
  assert.ok(r.expiresAt > Date.now());
  // 续期轮换
  const next = await refreshQoderToken({ refreshToken: 'rt-1' }, async (url, opts) => {
    assert.match(url, /deviceToken\/refresh/);
    assert.equal(JSON.parse(opts.body).refresh_token, 'rt-1');
    return jsonRes({ device_token: 'dt-2', refresh_token: 'rt-2', expires_in: 2592000 });
  });
  assert.equal(next.token, 'dt-2');
  assert.equal(next.refreshToken, 'rt-2');
});

await ok('Qoder 签到前自动续期并回传 sessionPatch', async () => {
  const session = { token: 'dt-old', refreshToken: 'rt-1', expiresAt: Date.now() + 3600 * 1000 };
  const now = Math.floor(Date.now() / 1000);
  const fetchImpl = async (url, opts) => {
    if (url.includes('deviceToken/refresh')) {
      return jsonRes({ device_token: 'dt-new', refresh_token: 'rt-2', expires_in: 2592000 });
    }
    assert.equal(opts.headers.Authorization, 'Bearer dt-new');
    if (url.endsWith('/campaigns')) {
      return jsonRes({
        campaigns: [{
          campaignId: 'c1', actionType: 'CLAIM_BENEFIT', claimStatus: 'CLAIMED',
          startAt: now - 3600, endAt: now + 3600, benefit: { kind: 'CREDITS', amount: 100 },
        }],
      });
    }
    return jsonRes({ data: { status: 'CLAIMED' } });
  };
  const r = await qoderCheckin(session, { fetchImpl });
  assert.equal(r.status, 'done');
  assert.equal(r.sessionPatch.token, 'dt-new');
});

await ok('二维码 PNG 生成', () => {
  const png = qrPng('https://qoder.cn/device/selectAccounts?nonce=test');
  assert.equal(png.subarray(0, 4).toString('hex'), '89504e47');
  assert.ok(png.length > 1000);
});

console.log(`全部 ${passed} 项平台模拟测试通过（mock，不联网、无真实账号）。`);
