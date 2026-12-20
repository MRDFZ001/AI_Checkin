# AI 签到（AI Checkin）

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Docker](https://img.shields.io/badge/Docker-Compose-2496ED.svg)](docker-compose.yml)
[![Node](https://img.shields.io/badge/Node-%3E%3D22-339933.svg)](package.json)

多平台 AI 每日自动签到服务：扫码登录、定时签到、邮件提醒，带网页管理端。支持豆包、WorkBuddy、Trae CN、Qoder CN、智谱清言、MiniMax Code、即梦、扣子与扣子编程。零 npm 依赖。提供三种部署方式，**按自己的设备选一种**：NAS / 服务器用 Docker，Linux 用一键安装脚本，Windows 下载解压双击启动。

## 支持平台

| 平台 | 状态 | 每日奖励 | 登录方式 |
| --- | --- | --- | --- |
| 豆包 | 已支持（实测） | 工作额度 +200 | 豆包 App 扫码 |
| WorkBuddy | 实验性 | 100 积分 | CodeBuddy CLI 登录（浏览器微信扫码）后自动导入 |
| Trae CN | 实验性 | 约 100 积分 | 授权页扫码/手机号登录，回调自动接收 |
| Qoder CN | 实验性 | 100 Credits（10:00 刷新） | 设备授权二维码，手机扫码确认 |
| 智谱清言 | 实验性 | 每日登录积分 | 浏览器扫码 |
| MiniMax Code | 实验性 | 400 积分（第 4/7 天 1000） | 微信扫码 |
| 即梦 | 实验性 | 每日免费积分 | 浏览器登录 |
| 扣子 / 扣子编程 | 实验性 | 登录奖励 / 1500 活动积分 | 浏览器登录 |

「实验性」表示已按公开实现完成接入并通过模拟测试，但尚未用真实账号全程实测；首次登录时程序会立即跑一次签到验证，结果以验证输出为准。Kimi、文心一言、DeepSeek、通义千问等平台没有每日签到机制，不在支持范围内。

## 功能特性

- **扫码登录**：各平台均可在本机完成登录——浏览器打开真实登录页截图扫码、设备授权二维码、或手机号验证码接力，无需导出 Cookie、找凭据文件或粘贴 token。支持多账号多平台。
- **网页管理端**：浏览器打开即可看账号状态、添加账号扫码、立即签到、改签到时间；可设访问密码。
- **自动签到**：每天到点依次为全部账号签到，账号间随机间隔 5–10 秒；登录后立即跑一次签到验证会话可用性。
- **签到时间可调**：默认每天北京时间 09:30，可通过环境变量或命令修改。
- **邮件提醒**：可选配置 SMTP，签到后发送结果汇总邮件；可设置为每次运行都发、仅失败时发或关闭。
- **凭证加密存储**：账号会话以 AES-256-GCM 加密保存在本地数据目录，磁盘上不落明文。
- **防重与限次**：提交前先落盘预留状态，避免重复领取；服务端返回待确认时每小时限次重试，每天最多 3 次，不高频刷接口。

## 部署方式（三选一）

### 方式一：NAS / 服务器 Docker 部署

前置条件：Docker 与 Docker Compose v2。

```bash
git clone https://github.com/MRDFZ001/AI_Checkin.git
cd AI_Checkin
docker compose up -d --build
```

启动后浏览器打开 `http://NAS地址:18090` 进入网页端，添加账号扫码登录即可。局域网访问请在 `docker-compose.yml` 里设置 `WEB_PASSWORD`。不用网页端时删掉 `ports` 与 `WEB_*` 环境变量，改用下面的命令行登录。

### 方式二：Linux 部署

前置条件：Node.js ≥ 22；浏览器扫码登录需要 Chromium（Debian/Ubuntu：`sudo apt install -y chromium xvfb fonts-noto-cjk`）。

```bash
curl -fsSL https://raw.githubusercontent.com/MRDFZ001/AI_Checkin/main/install.sh | bash
~/ai-checkin/start.sh
```

浏览器打开 `http://127.0.0.1:18090` 管理账号。安装脚本同时生成 systemd 用户服务，`systemctl --user enable --now ai-checkin` 可开机自启。局域网访问：`WEB_HOST=0.0.0.0 WEB_PASSWORD=你的密码 ~/ai-checkin/start.sh`。

### 方式三：Windows 部署

前置条件：安装 [Node.js 22+](https://nodejs.org/)；扫码登录使用系统自带的 Chrome 或 Edge，无需另装浏览器。

1. 下载本仓库 ZIP 并解压（GitHub 页面 Code → Download ZIP）。
2. 双击 `start.bat`，浏览器自动打开网页端 `http://127.0.0.1:18090`。
3. 在网页端添加账号扫码登录。关闭启动窗口即停止服务；需要常驻时保持窗口开启，或用任务计划程序开机运行 `start.bat`。

### 添加账号

推荐在网页端添加：选平台、填别名、点开始登录，二维码直接显示在页面上扫码；手机号登录的平台在页面输入手机号与验证码。登录成功后程序自动加密入库并立即跑一次签到验证。

也可以用命令行（Docker 部署加前缀 `docker compose exec ai-checkin`，Linux/Windows 在项目目录直接运行）：

```bash
node src/run.mjs login 账号别名              # 豆包扫码（截图在 data/qr/login.png）
node src/run.mjs login zhipu 账号别名        # 智谱清言扫码
node src/run.mjs login minimax 账号别名      # MiniMax Code 微信扫码
node src/run.mjs login jimeng 账号别名       # 即梦扫码
node src/run.mjs login coze 账号别名         # 扣子扫码
node src/run.mjs login coze-code --phone 账号别名  # 扣子编程手机号验证码
node src/run.mjs login trae 账号别名         # Trae CN 授权页扫码，回调自动接收
node src/run.mjs login qoder 账号别名        # Qoder 设备授权二维码
node src/run.mjs login workbuddy 账号别名    # WorkBuddy：按提示跑一次性 CLI 登录容器后自动导入
node src/run.mjs status                      # 查看状态
```

浏览器类平台加 `--phone` 可改用手机号+验证码登录。Qoder CN 额度每天 10:00 刷新，该平台账号自动在 10:05 后执行，其余平台按配置的签到时间执行。

注意：Trae CN 同一账号不要服务端与桌面客户端同时保活（refresh_token 一次一换，互相踢下线）。

## 配置

配置通过 `docker-compose.yml` 的 `environment` 填写，全部可选：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `CHECKIN_TIME` | `09:30` | 每日签到时间（北京时间，`HH:MM`）。优先级高于 `set-time` 命令存的值 |
| `DW_STATE_DIR` | `/data`（容器内） | 数据目录：账号加密库、日志、二维码 |
| `TZ` | `Asia/Shanghai` | 时区。签到时间按北京时间计算，与容器时区无关 |
| `SMTP_HOST` | 空 | SMTP 服务器。填写后启用邮件提醒，留空关闭 |
| `SMTP_PORT` | `465` | `465` 为隐式 TLS，`587` 为 STARTTLS，`25` 为明文 |
| `SMTP_USER` / `SMTP_PASS` | 空 | SMTP 登录账号与密码。多数邮箱需填授权码而非登录密码 |
| `MAIL_FROM` | 同 `SMTP_USER` | 发件人地址 |
| `MAIL_TO` | 同 `MAIL_FROM` | 收件人地址，多个用逗号分隔 |
| `MAIL_NOTIFY` | `always` | `always` 每次运行都发；`failure` 仅出现失败（登录失效、需验证、限流、未知错误）时发；`off` 关闭 |

修改配置后执行 `docker compose up -d` 重启生效。验证邮件配置：

```bash
docker compose exec ai-checkin node src/run.mjs test-mail
```

Linux/Windows 直接运行时环境变量参考 `.env.example`；网页端变量：`WEB_PORT`（默认 18090，`web` 命令自动启用）、`WEB_HOST`（默认 `127.0.0.1`，局域网访问设 `0.0.0.0` 并务必设 `WEB_PASSWORD`）、`WEB_BASE_PATH`（反向代理子路径，如挂在 `https://example.com/ai` 时设 `/ai`，直连端口访问不受影响）。密码连续输错 5 次锁定 5 分钟。

## 命令一览

以下命令均通过 `docker compose exec ai-checkin node src/run.mjs <命令>` 执行：

| 命令 | 说明 |
| --- | --- |
| `serve` | 常驻运行，每天到点自动签到（容器默认命令） |
| `login [别名]` | 豆包扫码添加账号；同名别名重新扫码会替换旧会话 |
| `login <平台> [别名]` | 其他平台添加账号：`zhipu`/`minimax`/`jimeng`/`coze`/`coze-code`/`trae` 扫码，`qoder` 二维码授权，`workbuddy` CLI 登录导入；加 `--phone` 用手机号验证码 |
| `web` | 网页端 + 定时签到（默认 `http://127.0.0.1:18090`） |
| `import workbuddy <文件> [别名]` | 导入 WorkBuddy 明文凭据 JSON（导入后文件删除） |
| `import qoder <文件> [别名]` | 导入 Qoder token 文件（第一行 token，第二行可选 machine-id） |
| `once [别名]` | 立即签到一次（全部账号或单个账号） |
| `status` | 查看签到时间、开关、邮件提醒模式与各账号状态（不输出凭证） |
| `set-time HH:MM` | 修改签到时间（`CHECKIN_TIME` 环境变量优先） |
| `set-enabled true\|false` | 自动签到总开关 |
| `remove <别名>` | 删除账号 |
| `retest <别名>` | 账号被暂停（需验证等）后，人工处理完毕用此命令核验并恢复 |
| `test-mail` | 发送测试邮件，验证 SMTP 配置 |
| `probe-checkin [别名]` | 只打开活动页确认签到入口，不点击提交 |
| `set-browser-checkin true\|false` | 启用/关闭浏览器活动页点击签到（默认启用；关闭后只查状态不提交） |

## 工作原理

**登录**：容器内 Chromium（Xvfb 虚拟显示，headed 模式）打开豆包登录页，截取二维码供扫码；登录成功后从浏览器收齐 Cookie，经身份接口核验后加密入库。纯 HTTP 扫码曾实测在确认后被服务端拒绝建会话（错误码 2156，疑似风控），因此默认走真实浏览器；旧路保留为 `login --http` 备选。另有 `import` 命令可导入 `doubao-work-accounts/v1` 格式的账号 JSON 作为备选接入方式。

**签到**：真实 Chromium 打开豆包官方活动页，由页面自身的 SDK 现场生成签名参数，再以 CDP 真实鼠标事件点击「立即签到」按钮。裸 HTTP 调用领取接口实测恒被拒绝，且失败写入可能消耗当天额度，因此不采用。每个账号使用独立的持久化浏览器 profile。

**其他平台**：WorkBuddy、Qoder、即梦为纯 HTTP 接口调用（即梦带本地计算的 Sign 头；Qoder 设备授权 token 自动续期）；Trae CN 为 OAuth 授权 + 合成设备身份 + ECDSA 设备签名续期 + 纯 HTTP 签到，每账号一个设备身份（服务端按设备做绑定上限与每日去重），授权页在本地浏览器打开扫码、回调跳回本机自动接收；智谱、MiniMax、扣子为浏览器型——智谱与扣子在页面加载时由前端自动领取每日奖励，打开首页即完成，MiniMax 打开首页点击签到面板。扣子类结果为弱验证（确认会话有效并已访问），日志与邮件会注明。

**状态与重试**：签到结果分为 `claimed`（领取成功）、`done`（今日已签）、`pending`（已提交待确认）、`needs_login`（登录失效）、`needs_verification`（需人工验证）、`rate_limited`（限流）等。`pending` 每小时重试一次、每天最多 3 次；登录失效与需验证的账号自动暂停，等待重新扫码或人工处理，不会反复重试触发风控。

**存储**：数据目录下 `vault.key`（32 字节主密钥）与 `vault.json`（AES-256-GCM 密文）共同保存账号会话，权限均为 0600；`logs/` 保存按日签到日志（保留 30 天，不含凭证）。

## 数据与安全

- `data/` 目录包含账号凭证的加密库与主密钥，**两个文件缺一不可**：丢失 `vault.key` 等于丢失全部账号，需重新扫码；备份时请整体备份并妥善保管，不要上传到公开仓库或网盘分享链接。
- 服务不监听任何端口，出站仅访问豆包（`www.doubao.com`）与配置的 SMTP 服务器。
- SMTP 密码只保存在部署主机的 `docker-compose.yml` 中，请勿提交到 GitHub。
- 本项目为非官方工具，通过自动化浏览器操作完成签到，存在触发平台风控（限流、要求验证、登录失效）的可能；账号暂停后请按提示人工处理，不要高频重试。使用风险自担。

## 故障排查

| 现象 | 处理 |
| --- | --- |
| 扫码后长时间无反应、二维码过期 | 重新运行 `login` 生成新码，在约 170 秒内完成扫码与手机确认 |
| `status` 显示账号 `needs_login` | 会话已失效，用相同别名重新运行 `login` 扫码替换 |
| `status` 显示 `needs_verification` | 在豆包官网/App 完成验证后，运行 `retest <别名>` 恢复 |
| 签到结果长期 `pending` | 服务端确认延迟，程序会限次自动重试；当天未转 `claimed` 时次日定时任务继续 |
| 邮件收不到 | 运行 `test-mail` 看报错；确认 `SMTP_PORT` 与加密方式匹配、密码为邮箱授权码 |
| 容器反复重启 | `docker compose logs` 查看原因；常见为 `data/` 目录权限不足，容器内以非 root 用户运行，需保证宿主机 `./data` 可写 |
| 构建拉包很慢 | 在 Dockerfile 中按注释换用就近的 Alpine 镜像源后重新构建 |

## 测试

```bash
DW_STATE_DIR=$(mktemp -d) node tests/mock-test.mjs
node tests/platforms-test.mjs
```

全部使用 mock，不联网、不接触真实账号，覆盖豆包签到流程、防重、错误映射、加密库往返、扫码登录取码/轮询，以及 WorkBuddy、Trae CN、Qoder、即梦的接口判定与签名。

## 致谢

- [245678000000/doubao-work-gateway](https://github.com/245678000000/doubao-work-gateway) — 签到链路与加密存储思路来源
- [doubao2api](https://github.com/search?q=doubao2api) — 纯 HTTP 二维码登录流程参考
- tututashu/doubao-auto-checkin、dsh-doubao-signin、dsh-doubao-dock — 浏览器活动页签到做法参考
- [88lin/workbuddy-auto-signin](https://github.com/88lin/workbuddy-auto-signin) — WorkBuddy / Qoder CN 接口与判定参考（MIT）
- [smart-open/TraeWorkAssistant](https://github.com/smart-open/TraeWorkAssistant) — Trae CN OAuth 与签到协议参考（MIT）
- [BorisSun0424-boop/zaoba](https://github.com/BorisSun0424-boop/zaoba) — 智谱清言、MiniMax Code 流程参考（MIT）
- MUOUKK/workbuddy-auto-signin — 即梦、扣子适配参考（MIT）
- [QwenLM/qwen-code](https://github.com/QwenLM/qwen-code) — Qoder 设备授权协议参考（Apache-2.0）
- [kazuhikoarase/qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) — 二维码编码（MIT，vendored 于 `src/vendor/`）

## 许可证

MIT，见 [LICENSE](LICENSE)。
