// 平台注册表。loginKind 决定 login 命令的交互方式：
// qr-browser  浏览器截图扫码（豆包/智谱/MiniMax/即梦/扣子）
// paste-callback  打印授权链接，用户粘贴回调 URL（Trae CN）
// import-file  导入凭据文件（WorkBuddy）
// paste-token  粘贴 token（Qoder CN）
// minTime 为该平台最早执行时间（北京时间），Qoder 每天 10:00 刷新额度。
export const PLATFORMS = {
  doubao: { id: 'doubao', name: '豆包', loginKind: 'qr-browser' },
  workbuddy: { id: 'workbuddy', name: 'WorkBuddy', loginKind: 'import-file' },
  trae: { id: 'trae', name: 'Trae CN', loginKind: 'paste-callback' },
  qoder: { id: 'qoder', name: 'Qoder CN', loginKind: 'paste-token', minTime: '10:05' },
  zhipu: { id: 'zhipu', name: '智谱清言', loginKind: 'qr-browser' },
  minimax: { id: 'minimax', name: 'MiniMax Code', loginKind: 'qr-browser' },
  jimeng: { id: 'jimeng', name: '即梦', loginKind: 'qr-browser' },
  coze: { id: 'coze', name: '扣子', loginKind: 'qr-browser' },
  'coze-code': { id: 'coze-code', name: '扣子编程', loginKind: 'qr-browser' },
};

export function platformName(id) {
  return PLATFORMS[id]?.name || id || '豆包';
}

export function isPlatformId(value) {
  return Object.prototype.hasOwnProperty.call(PLATFORMS, value);
}
