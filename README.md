# AI 签到（AI Checkin）

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Docker](https://img.shields.io/badge/Docker-Compose-2496ED.svg)](docker-compose.yml)
[![Node](https://img.shields.io/badge/Node-%3E%3D22-339933.svg)](package.json)

多平台 AI 每日自动签到服务：扫码登录、定时签到、邮件提醒。目前支持豆包，后续逐步接入其他 AI 平台。零 npm 依赖，零监听端口，适合部署在 NAS 或任意 Docker 主机上常驻运行。

## 支持平台

| 平台 | 状态 | 说明 |
| --- | --- | --- |
| 豆包 | 已支持 | 多账号扫码登录、每日自动签到 |
| 其他 AI 平台 | 计划中 | 按平台逐个接入，接入方式与豆包一致：扫码登录、定时签到、邮件提醒 |

## 功能特性

- **扫码登录**：容器内 Chromium 打开豆包真实登录页生成二维码，用豆包 App 扫码确认即完成接入，无需导出 Cookie 或 JSON。支持多账号（上限 20 个），逐个扫码添加。
- **自动签到**：每天到点依次为全部账号签到，账号间随机间隔 5–10 秒；登录后立即跑一次签到验证会话可用性。
- **签到时间可调**：默认每天北京时间 09:30，可通过环境变量或命令修改。
- **邮件提醒**：可选配置 SMTP，签到后发送结果汇总邮件；可设置为每次运行都发、仅失败时发或关闭。
- **凭证加密存储**：账号会话以 AES-256-GCM 加密保存在本地数据目录，磁盘上不落明文。
- **防重与限次**：提交前先落盘预留状态，避免重复领取；服务端返回待确认时每小时限次重试，每天最多 3 次，不高频刷接口。

## 快速开始

前置条件：Docker 与 Docker Compose v2。

```bash
git clone https://github.com/MRDFZ001/AI_Checkin.git
cd AI_Checkin
docker compose up -d --build
```

添加账号（扫码登录）：

```bash
docker compose exec ai-checkin node src/run.mjs login 账号别名
```

命令运行后，二维码图片生成在宿主机 `data/qr/login.png`。打开该图片，用豆包 App 扫码并在手机上点确认（约 170 秒内有效，过期重新运行命令生成新码）。确认后程序自动核验身份、加密入库，并立即跑一次签到验证。

查看状态：

```bash
docker compose exec ai-checkin node src/run.mjs status
docker compose logs -f
```

此后容器常驻，每天到点自动签到，无需其他操作。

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

不使用 Docker 时，需要 Node.js ≥ 22 以及本机可用的 Chromium（`CHROMIUM_PATH` 指定路径）与 Xvfb，环境变量参考 `.env.example`，入口为 `node src/run.mjs serve`。

## 命令一览

以下命令均通过 `docker compose exec ai-checkin node src/run.mjs <命令>` 执行：

| 命令 | 说明 |
| --- | --- |
| `serve` | 常驻运行，每天到点自动签到（容器默认命令） |
| `login [别名]` | 浏览器扫码添加账号；同名别名重新扫码会替换旧会话 |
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
```

全部使用 mock，不联网、不接触真实账号，覆盖签到流程、防重、错误映射、加密库往返与扫码登录的取码/轮询逻辑。

## 致谢

- [245678000000/doubao-work-gateway](https://github.com/245678000000/doubao-work-gateway) — 签到链路与加密存储思路来源
- [doubao2api](https://github.com/search?q=doubao2api) — 纯 HTTP 二维码登录流程参考
- tututashu/doubao-auto-checkin、dsh-doubao-signin、dsh-doubao-dock — 浏览器活动页签到做法参考

## 许可证

MIT，见 [LICENSE](LICENSE)。
