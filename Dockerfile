# ---- 第 1 阶段：安装依赖 ----
FROM node:20-alpine AS deps

# npm 源可配置：默认官方源；网络受限环境可在构建时覆盖
#   docker build --build-arg NPM_REGISTRY=https://registry.npmmirror.com -t gytv:x .
ARG NPM_REGISTRY=https://registry.npmjs.org
ENV COREPACK_NPM_REGISTRY=$NPM_REGISTRY
ENV npm_config_registry=$NPM_REGISTRY

# 启用 corepack 并激活 pnpm（Node20 默认提供 corepack）
RUN corepack enable \
  && corepack prepare pnpm@10.14.0 --activate \
  && pnpm --version

WORKDIR /app

# 仅复制依赖清单，提高构建缓存利用率
COPY package.json pnpm-lock.yaml ./

# 安装所有依赖（含 devDependencies，后续会裁剪）
RUN pnpm install --frozen-lockfile

# ---- 第 2 阶段：构建项目 ----
FROM node:20-alpine AS builder
ARG NPM_REGISTRY=https://registry.npmjs.org
ENV COREPACK_NPM_REGISTRY=$NPM_REGISTRY
ENV npm_config_registry=$NPM_REGISTRY
RUN corepack enable && corepack prepare pnpm@10.14.0 --activate \
  && pnpm --version \
  && apk add --no-cache ca-certificates
WORKDIR /app

# 复制依赖
COPY --from=deps /app/node_modules ./node_modules
# 复制全部源代码
COPY . .

# 在构建阶段也显式设置 DOCKER_ENV 和 DOCKER_BUILD
ENV DOCKER_ENV=true
ENV DOCKER_BUILD=true

# 版本检查指向本仓库（NEXT_PUBLIC_* 为构建期内联，必须在 build 阶段声明）
ARG NEXT_PUBLIC_UPDATE_REPO=1240882294/GYtv
ARG NEXT_PUBLIC_UPDATE_REF=main
ENV NEXT_PUBLIC_UPDATE_REPO=$NEXT_PUBLIC_UPDATE_REPO
ENV NEXT_PUBLIC_UPDATE_REF=$NEXT_PUBLIC_UPDATE_REF

# 存储/认证等 NEXT_PUBLIC_* 在构建期内联，测试环境用 Redis
ARG NEXT_PUBLIC_STORAGE_TYPE=redis
ARG NEXT_PUBLIC_AUTH_MODE=password
ARG NEXT_PUBLIC_ENABLE_REGISTRATION=false
ARG NEXT_PUBLIC_SEARCH_RESULT_LOAD_MODE=infinite
ENV NEXT_PUBLIC_STORAGE_TYPE=$NEXT_PUBLIC_STORAGE_TYPE
ENV NEXT_PUBLIC_AUTH_MODE=$NEXT_PUBLIC_AUTH_MODE
ENV NEXT_PUBLIC_ENABLE_REGISTRATION=$NEXT_PUBLIC_ENABLE_REGISTRATION
ENV NEXT_PUBLIC_SEARCH_RESULT_LOAD_MODE=$NEXT_PUBLIC_SEARCH_RESULT_LOAD_MODE

# 构建期占位：storage=redis 时，RedisStorage 在模块加载阶段即实例化并读取 REDIS_URL，
# 否则 next build 会在收集 /_not-found 页面数据时抛 "Redis_URL env variable not set"。
# 该占位仅在构建期有效，运行时由 docker-compose 覆盖为真实地址。
ENV REDIS_URL=redis://127.0.0.1:6379

# next/font/google 在构建期下载 Inter 字体，部分网络环境 TLS 证书不被 node 信任，
# 使用系统 CA 证书避免构建失败（与业务代码无关）
ENV NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt
ENV NEXT_TURBOPACK_EXPERIMENTAL_USE_SYSTEM_TLS_CERTS=1

# 生成生产构建
RUN pnpm run build

# ---- 第 3 阶段：生成运行时镜像 ----
FROM node:20-alpine AS runner

# 安装运行期 FFmpeg。服务端转存下载依赖 ffmpeg/ffprobe，VPS Docker 镜像需开箱可用。
RUN apk add --no-cache ca-certificates ffmpeg \
  && addgroup -g 1001 -S nodejs \
  && adduser -u 1001 -S nextjs -G nodejs

WORKDIR /app
ENV NODE_ENV=production
ENV HOSTNAME=0.0.0.0
ENV PORT=3000
ENV DOCKER_ENV=true
ENV FFMPEG_DOWNLOAD_DIR=/app/.cache/ffmpeg-downloads

# 从构建器中复制 standalone 输出
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
# 从构建器中复制 scripts 目录
COPY --from=builder --chown=nextjs:nodejs /app/scripts ./scripts
# 从构建器中复制 start.js
COPY --from=builder --chown=nextjs:nodejs /app/start.js ./start.js
# 从构建器中复制 public 和 .next/static 目录
COPY --from=builder --chown=nextjs:nodejs /app/public ./public
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static

# 预创建服务端转存目录，确保非 root 用户可写。
RUN mkdir -p /app/.cache/ffmpeg-downloads /app/data/cache/douban/subjects /app/data/cache/douban/images \
  && chown -R nextjs:nodejs /app/.cache /app/data

# 切换到非特权用户
USER nextjs

EXPOSE 3000

# 使用自定义启动脚本，先预加载配置再启动服务器
CMD ["node", "start.js"] 
