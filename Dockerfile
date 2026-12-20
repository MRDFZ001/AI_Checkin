FROM node:22-alpine
ENV TZ=Asia/Shanghai \
    HOME=/tmp \
    CHROMIUM_PATH=/usr/bin/chromium
WORKDIR /app
# 浏览器扫码登录与活动页签到需要 Chromium + Xvfb（虚拟显示 headed 模式）+ 中文字体。
# 零 npm 依赖，CDP 协议直接走 --remote-debugging-pipe，不装 puppeteer。
# 拉包慢的网络可换镜像源，例如：
#   RUN sed -i 's|dl-cdn.alpinelinux.org|mirrors.tuna.tsinghua.edu.cn|g' /etc/apk/repositories
RUN apk add --no-cache \
      chromium \
      xvfb \
      font-noto-cjk \
      ca-certificates \
      nss \
      freetype \
      harfbuzz
COPY package.json ./
COPY src/ ./src/
RUN addgroup -S app && adduser -S app -G app \
 && mkdir -p /data && chown app:app /data \
 && chmod -R a+rX /app
USER app
VOLUME ["/data"]
CMD ["node", "src/run.mjs", "serve"]
