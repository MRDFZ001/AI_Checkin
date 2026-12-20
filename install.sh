#!/usr/bin/env bash
# AI 签到 Linux 一键安装：下载源码、检查依赖、生成启动脚本与 systemd 用户服务。
# 用法：curl -fsSL https://raw.githubusercontent.com/MRDFZ001/AI_Checkin/main/install.sh | bash
set -euo pipefail

INSTALL_DIR="${AI_CHECKIN_DIR:-$HOME/ai-checkin}"
REPO_TARBALL="https://codeload.github.com/MRDFZ001/AI_Checkin/tar.gz/refs/heads/main"

echo "AI 签到安装到：$INSTALL_DIR"

if ! command -v node >/dev/null 2>&1; then
  echo "未找到 Node.js，请先安装 Node.js 22+：https://nodejs.org/" >&2
  exit 1
fi
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 22 ]; then
  echo "Node.js 版本过低（当前 $(node -v)），需要 22+。" >&2
  exit 1
fi

if ! command -v chromium >/dev/null 2>&1 && ! command -v chromium-browser >/dev/null 2>&1 \
  && ! command -v google-chrome >/dev/null 2>&1 && [ -z "${CHROMIUM_PATH:-}" ]; then
  echo "提示：未找到 Chromium，浏览器扫码登录需要它。Debian/Ubuntu 可运行："
  echo "  sudo apt install -y chromium xvfb fonts-noto-cjk"
fi

mkdir -p "$INSTALL_DIR"
if [ -f "$INSTALL_DIR/src/run.mjs" ]; then
  echo "已存在安装，更新源码（data/ 数据保留）……"
fi
TMP_TARBALL="$(mktemp)"
trap 'rm -f "$TMP_TARBALL"' EXIT
curl -fsSL "$REPO_TARBALL" -o "$TMP_TARBALL"
tar xzf "$TMP_TARBALL" -C "$INSTALL_DIR" --strip-components=1
mkdir -p "$INSTALL_DIR/data"

cat > "$INSTALL_DIR/start.sh" <<'EOS'
#!/usr/bin/env bash
cd "$(dirname "$0")"
export DW_STATE_DIR="${DW_STATE_DIR:-$PWD/data}"
export WEB_PORT="${WEB_PORT:-18090}"
exec node src/run.mjs web
EOS
chmod +x "$INSTALL_DIR/start.sh"

# systemd 用户服务（可选，开机自启）
if command -v systemctl >/dev/null 2>&1; then
  mkdir -p "$HOME/.config/systemd/user"
  cat > "$HOME/.config/systemd/user/ai-checkin.service" <<EOS
[Unit]
Description=AI Checkin
After=network-online.target

[Service]
WorkingDirectory=$INSTALL_DIR
Environment=DW_STATE_DIR=$INSTALL_DIR/data
Environment=WEB_PORT=18090
ExecStart=$(command -v node) src/run.mjs web
Restart=unless-stopped

[Install]
WantedBy=default.target
EOS
  echo "已生成 systemd 用户服务，启用：systemctl --user enable --now ai-checkin"
fi

echo ""
echo "安装完成。启动：$INSTALL_DIR/start.sh"
echo "网页端：http://127.0.0.1:18090"
echo "局域网访问：WEB_HOST=0.0.0.0 WEB_PASSWORD=你的密码 $INSTALL_DIR/start.sh"
