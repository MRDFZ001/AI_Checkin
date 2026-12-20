// 浏览器型平台：智谱清言、MiniMax Code、扣子、扣子编程。
// 登录：容器 Chromium 打开登录页截图，用户扫码/验证码登录，登录态存持久化
// profile（一号一个）。日常签到打开页面完成：
// - 智谱：页面加载时前端自动调 daily_login_score 领取并自动续期 token，
//   打开首页即完成（纯接口路需要前端签名密钥，不采用）。
// - MiniMax：打开首页点「每日签到」面板按钮（DOM 文案判定）。
// - 扣子/扣子编程：访问首页即触发每日登录奖励，再尝试点领取文案按钮；
//   结果只能弱验证（会话有效 + 已访问），邮件与日志会注明。
// 流程参考 MIT 项目 BorisSun0424-boop/zaoba、MUOUKK/workbuddy-auto-signin。
import { join } from 'node:path';
import { launchPage, browserWaitLogin, cookieValue, sleep } from './browser.mjs';

export function profileDirFor(dir, platformId, accountId) {
  return join(dir, 'profiles', `${platformId}-${accountId}`);
}

export const BROWSER_PLATFORMS = {
  zhipu: {
    id: 'zhipu',
    name: '智谱清言',
    loginUrl: 'https://chatglm.cn/',
    homeUrl: 'https://chatglm.cn/',
    async isLoggedIn(page) {
      const cookies = await page.getCookies().catch(() => []);
      return Boolean(cookieValue(cookies, 'chatglm_token', 'chatglm.cn'));
    },
    async checkin(page) {
      await page.navigate(this.homeUrl);
      await sleep(6000);
      if (!(await this.isLoggedIn(page))) {
        return { status: 'needs_login', bizMessage: '登录态失效，请重新运行 login zhipu 扫码' };
      }
      const text = await page.pageText();
      if (/今日登录积分已到账|今日已领取/.test(text)) return { status: 'done' };
      return { status: 'claimed', bizMessage: '页面加载已自动领取每日登录积分' };
    },
  },
  minimax: {
    id: 'minimax',
    name: 'MiniMax Code',
    loginUrl: 'https://agent.minimax.cn/',
    homeUrl: 'https://agent.minimax.cn/',
    async prepare(page) {
      await page.clickByText(['^登录$']).catch(() => null);
      await sleep(2000);
    },
    async isLoggedIn(page) {
      const text = await page.pageText();
      if (/微信扫码登录|获取验证码|请输入您的手机号/.test(text)) return false;
      return /每日签到|签到得|今日已签到|已签到/.test(text);
    },
    async checkin(page) {
      await page.navigate(this.homeUrl);
      await sleep(5000);
      let text = await page.pageText();
      if (/微信扫码登录|获取验证码|请输入您的手机号/.test(text)) {
        return { status: 'needs_login', bizMessage: '登录态失效，请重新运行 login minimax 微信扫码' };
      }
      if (/今日已签到|明天再来/.test(text) && !/签到得\s*\d+/.test(text)) {
        return { status: 'done' };
      }
      // 左下角签到面板或账户菜单里的「每日签到」
      let clicked = await page.clickByText(['签到得\\s*\\d+', '^每日签到$']);
      if (!clicked) {
        return { status: 'unknown', bizMessage: '未找到签到入口，页面结构可能已变化' };
      }
      await sleep(2500);
      text = await page.pageText();
      // 弹窗里的领取按钮
      if (!/签到成功|领取成功|今日已签到/.test(text)) {
        await page.clickByText(['签到得\\s*\\d+\\s*积分', '^立即签到$', '^签到$']);
        await sleep(2500);
        text = await page.pageText();
      }
      const gained = text.match(/签到成功\s*\+(\d+)|领取成功\s*\+?(\d+)?/);
      if (gained) return { status: 'claimed', credit: Number(gained[1] || gained[2] || 0) || undefined };
      if (/今日已签到|已签到|明天再来/.test(text)) return { status: 'done' };
      return { status: 'unknown', bizMessage: '点击签到后未确认到账，请手动打开 MiniMax 核对' };
    },
  },
  coze: {
    id: 'coze',
    name: '扣子',
    loginUrl: 'https://www.coze.cn/home',
    homeUrl: 'https://www.coze.cn/home',
    async isLoggedIn(page) {
      const cookies = await page.getCookies().catch(() => []);
      return Boolean(cookieValue(cookies, 'sessionid', 'coze.cn'));
    },
    async checkin(page) {
      await page.navigate(this.homeUrl);
      await sleep(8000);
      if (!(await this.isLoggedIn(page))) {
        return { status: 'needs_login', bizMessage: '登录态失效，请重新运行 login coze 登录' };
      }
      await page.clickByText(['^领取$', '^签到$', '免费积分', '^去领取$', '^立即领取$']).catch(() => null);
      await sleep(2000);
      return { status: 'claimed', bizMessage: '已访问首页触发每日登录奖励（弱验证）' };
    },
  },
  'coze-code': {
    id: 'coze-code',
    name: '扣子编程',
    loginUrl: 'https://code.coze.cn/',
    homeUrl: 'https://code.coze.cn/',
    async isLoggedIn(page) {
      const cookies = await page.getCookies().catch(() => []);
      return Boolean(cookieValue(cookies, 'sessionid', 'coze.cn')
        || cookieValue(cookies, 'sessionid_ss', 'coze.cn'));
    },
    async checkin(page) {
      await page.navigate(this.homeUrl);
      await sleep(8000);
      if (!(await this.isLoggedIn(page))) {
        return { status: 'needs_login', bizMessage: '登录态失效，请重新运行 login coze-code 登录' };
      }
      await page.clickByText(['^领取$', '^签到$', '免费积分', '^去领取$', '^立即领取$']).catch(() => null);
      await sleep(2000);
      return { status: 'claimed', credit: 1500, bizMessage: '已访问触发每日 1500 活动积分（当日清零，弱验证）' };
    },
  },
};

// 浏览器平台签到入口：打开持久化 profile 页面执行平台动作。
export async function browserPlatformCheckin(platformId, account, dir) {
  const def = BROWSER_PLATFORMS[platformId];
  const started = Date.now();
  const page = await launchPage({
    profileDir: profileDirFor(dir, platformId, account.id),
    keepProfile: true,
  });
  try {
    const r = await def.checkin(page);
    return { upstreamCode: 0, ms: Date.now() - started, ...r };
  } catch (e) {
    return { status: 'unknown', upstreamCode: 0, ms: Date.now() - started, bizMessage: e.message };
  } finally {
    await page.close().catch(() => {});
  }
}

// 浏览器平台登录：截图等待用户扫码/验证码，成功后返回（profile 已保存登录态）。
export async function browserPlatformLogin(platformId, account, dir, onQr, prepareOverride) {
  const def = BROWSER_PLATFORMS[platformId];
  const { status, page } = await browserWaitLogin({
    profileDir: profileDirFor(dir, platformId, account.id),
    url: def.loginUrl,
    onQr,
    isLoggedIn: (p) => def.isLoggedIn(p),
    prepare: prepareOverride || (def.prepare ? (p) => def.prepare(p) : undefined),
  });
  if (page) await page.close().catch(() => {});
  return status;
}
