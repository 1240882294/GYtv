# GYtv 服务器部署说明（GHCR 镜像）

> 镜像已推送完成，服务器直接拉取即可，无需在服务器上构建。

## 一、镜像信息

| 项目 | 值 |
|---|---|
| 镜像地址 | `ghcr.io/1240882294/gytv`（国内建议用反代 `ghcr.nju.edu.cn/1240882294/gytv`） |
| 可用标签 | `latest`、`v1.1.3` |
| 镜像大小 | 解压约 376 MB，网络传输约 135 MB |
| 基础环境 | Next.js 16.1.0 standalone + Node 20 alpine |
| 内置依赖 | 无 Redis，需外部或同 compose 内的 redis |

> **国内拉取慢？** 直连 `ghcr.io` 经常只有几十 KB/s。换 `ghcr.nju.edu.cn` 前缀后实测 40~70 MB/s，详见 [镜像拉取加速.md](./镜像拉取加速.md)。

## 二、部署步骤

### 1. 无需登录（镜像已公开）

包已设为 Public，`docker pull` 直接可用。**不要执行 `docker login ghcr.io`**——登录请求本身要连 GitHub，网络差时经常卡住超时，白白浪费几分钟。

如果 pull 报 `denied`，说明你用的账号缓存了旧凭据，先 `docker logout ghcr.io` 再重试。

> 国内加速：把下面所有命令里的 `ghcr.io` 换成 `ghcr.nju.edu.cn`，或在 `.env` 里加 `GYTV_IMAGE=ghcr.nju.edu.cn/1240882294/gytv:latest`。

### 2. 准备文件

在 NAS 上建目录并放入两个文件：

```bash
mkdir -p /volume1/docker/gytv/{app,redis,cache/ffmpeg}
cd /volume1/docker/gytv
# 上传 docker-compose.deploy.yml 与 .env.deploy.example 到此目录后：
cp .env.deploy.example .env
vi .env          # 必须修改 PASSWORD，不要用默认值
```

### 3. 启动

```bash
cd /volume1/docker/gytv
docker compose -f docker-compose.deploy.yml pull
docker compose -f docker-compose.deploy.yml up -d
docker compose -f docker-compose.deploy.yml ps
```

看到 `gytv` 状态为 `healthy` 即启动成功。

### 4. 访问

```
http://服务器IP:3030
```

首次登录用 `.env` 里的 `USERNAME` / `PASSWORD`。

### 5. 更新版本

```bash
docker compose -f docker-compose.deploy.yml pull
docker compose -f docker-compose.deploy.yml up -d
```

## 三、关键环境变量

| 变量 | 说明 | 默认 |
|---|---|---|
| `HOST_PORT` | 对外端口 | 3030 |
| `USERNAME` / `PASSWORD` | 管理员账号 | admin / **必须改** |
| `PLAY_RECORD_MIN_WATCH_SECONDS` | 播放记录最短计入秒数 | 5 |
| `M3U8_ASSET_PROXY_MODE` | m3u8 资源代理粒度 `off/simple/fine` | fine |
| `ENABLE_AD_FILTER` | 广告过滤 | true |
| `GYTV_CACHE_MAX_GB` | 本地缓存上限（GB），超出自动淘汰最久未使用 | 4 |
| `TMDB_API_KEY` | TMDB 密钥，可选 | 空 |

## 四、数据持久化（绑定到 /volume1/docker/gytv）

所有数据直接落盘到宿主机目录，不用 Docker 命名卷，方便直接备份和查看。

| 宿主机路径 | 容器内路径 | 用途 |
|---|---|---|
| `/volume1/docker/gytv/app` | `/app/data` | 应用配置、用户数据、豆瓣缓存 |
| `/volume1/docker/gytv/redis` | `/data` | Redis 持久化（AOF/RDB） |
| `/volume1/docker/gytv/cache/ffmpeg` | `/app/.cache/ffmpeg-downloads` | ffmpeg 免重复下载缓存 |

### 豆瓣数据本地缓存

服务端会把豆瓣的影片详情和海报下载到本地，避免豆瓣限流时页面空白。

| 路径 | 内容 | 有效期 |
|---|---|---|
| `app/cache/douban/subjects/{id}.json` | 影片详情（简介、演职员、评分、热评、推荐） | 7 天 |
| `app/cache/douban/images/{sha1}.{ext}` | 海报、剧照、头像 | 永久 |

工作方式（**缓存优先，不回源**）：

1. 用户第一次打开某部影片 → 服务端抓取豆瓣数据，同时写一份到磁盘
2. 之后 7 天内所有请求都读本地，**不再访问豆瓣**
3. 海报同理：第一次请求下载并落盘，之后直接由本地返回，请求日志带 `X-Image-Cache: HIT`
4. 满 7 天后，用户再访问时先返回旧数据，后台静默刷新（页面无感知）
5. 每小时运行的定时任务会扫描一遍，把过期的条目主动刷新，每轮最多 60 条、间隔 0.8 秒，避免触发豆瓣风控
6. 豆瓣完全不可用时，已缓存的影片仍能正常展示

**容量上限与自动清理**

- 缓存总占用默认上限 **4 GB**，可用环境变量 `GYTV_CACHE_MAX_GB` 调整（例如 `2` 或 `8`）
- 写满后按**最久未使用（LRU）**顺序自动删除旧文件，优先删图片，图片删完才动元数据
- 每次读取都会刷新文件的「最后使用时间」（12 小时内不重复写盘），所以常看的影片不会被淘汰
- 每小时定时任务会额外检查一次容量，即使外部往目录里塞了文件也能自动回到上限以内

查看缓存情况（登录后台后访问）：

```
http://NAS地址:3030/api/admin/douban-cache
```

返回示例：

```json
{"ok":true,"subjects":128,"images":1043,"imageSizeMB":86.4,"totalSizeMB":91.2,"limitMB":4096,"usagePercent":2.2,"ttlDays":7}
```

加 `?trim=1` 可立即触发一次容量检查与清理：`/api/admin/douban-cache?trim=1`。

容量参考：1000 部影片约 40~80 MB 图片 + 5 MB 元数据，4 GB 上限约可容纳数万部影片的图片。

手动清理：

```bash
rm -rf /volume1/docker/gytv/app/cache/douban/images/*
rm -rf /volume1/docker/gytv/app/cache/douban/subjects/*
```

### 首次创建目录并授权

```bash
mkdir -p /volume1/docker/gytv/{app,redis,cache/ffmpeg}
chown -R 1001:1001 /volume1/docker/gytv/app
chown -R 1001:1001 /volume1/docker/gytv/cache
chown -R 999:999   /volume1/docker/gytv/redis
```

> 权限说明：应用容器以 uid `1001`（nextjs）运行，Redis 镜像以 uid `999`（redis）运行。目录属主不对会报 `EACCES` 或启动即退出。若你的 NAS 上 UID 不同，用 `docker exec gytv id` 确认后调整。

### 备份

```bash
cd /volume1/docker/gytv
tar czf /volume1/backup/gytv-$(date +%Y%m%d).tar.gz app redis
```

> Redis 备份建议先 `docker exec gytv-redis redis-cli BGSAVE` 再打包，避免拿到半写状态。

## 五、本机验证结果（2026-12-12）

容器在本机以相同编排启动，实测：

| 检查项 | 结果 |
|---|---|
| 容器健康状态 | `healthy` |
| Next.js 启动 | `Ready in 66ms` |
| Redis 连接 | 成功，healthcheck 通过 |
| `/login` | 200，17.5 KB |
| 登录接口 `/api/login` | 200，返回 `{"ok":true}` |
| 首页 `/`（已登录） | 200，35.0 KB |
| 详情页 `/play?id=` | 200，28.9 KB |
| 搜索页 `/search?q=` | 200，26.5 KB |
| 豆瓣页 `/douban` | 200 |
| 管理页 `/admin` | 200 |
| 静态资源 `/_next/static/*.js` | 200，23.8 KB |
| 豆瓣数据接口 `/api/douban` | 200，返回真实条目 |
| 定时任务 `/api/cron` | 执行成功 |
| 容器日志错误 | 无 |

## 六、已知事项

1. **搜索返回空**：`/api/search` 能正常响应 `{"results":[]}`，但需要先在后台配置采集源（站点）。未配源时返回空是预期行为，不是故障。
2. **默认密码**：`ChangeMe123` 仅用于本地测试，上线前必须在 `.env` 中改掉，否则任何人可登录后台。
3. **反向代理**：若放在 Nginx/Caddy 后面，需透传 `X-Forwarded-Proto`，否则 Cookie 的 `secure` 标记判断会出错。
