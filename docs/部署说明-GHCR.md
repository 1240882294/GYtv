# GYtv 服务器部署说明（GHCR 镜像）

> 镜像已推送完成，服务器直接拉取即可，无需在服务器上构建。

## 一、镜像信息

| 项目 | 值 |
|---|---|
| 镜像地址 | `ghcr.io/1240882294/gytv` |
| 可用标签 | `latest`、`v1.5.2` |
| 镜像大小 | 376 MB（压缩后传输约 120 MB） |
| 基础环境 | Next.js 16.1.0 standalone + Node 20 alpine |
| 内置依赖 | 无 Redis，需外部或同 compose 内的 redis |

## 二、部署步骤

### 1. 登录 GHCR（包默认私有，必须登录）

在 GitHub 生成一个 Token（勾选 `read:packages`）：
https://github.com/settings/tokens

```bash
echo "你的GitHubToken" | docker login ghcr.io -u 1240882294 --password-stdin
```

> 想免登录：去 `https://github.com/users/1240882294/packages/container/gytv/settings` 把可见性改成 Public。

### 2. 准备文件

把仓库里这两个文件放到服务器同一目录：

- `docker-compose.deploy.yml`
- `.env.deploy.example`

```bash
mkdir -p /opt/gytv && cd /opt/gytv
# 上传上述两个文件后：
cp .env.deploy.example .env
vi .env          # 必须修改 PASSWORD，不要用默认值
```

### 3. 启动

```bash
docker compose -f docker-compose.deploy.yml pull
docker compose -f docker-compose.deploy.yml up -d
docker compose -f docker-compose.deploy.yml ps
```

看到 `gytv` 状态为 `healthy` 即启动成功。

### 4. 访问

```
http://服务器IP:3000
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
| `HOST_PORT` | 对外端口 | 3000 |
| `USERNAME` / `PASSWORD` | 管理员账号 | admin / **必须改** |
| `PLAY_RECORD_MIN_WATCH_SECONDS` | 播放记录最短计入秒数 | 5 |
| `M3U8_ASSET_PROXY_MODE` | m3u8 资源代理粒度 `off/simple/fine` | fine |
| `ENABLE_AD_FILTER` | 广告过滤 | true |
| `TMDB_API_KEY` | TMDB 密钥，可选 | 空 |

## 四、数据持久化

| 卷 | 用途 |
|---|---|
| `redis-data` | Redis 数据（播放记录、收藏、用户） |
| `app-data` | 应用配置与用户数据 |
| `ffmpeg-cache` | ffmpeg 免重复下载缓存 |

备份：`docker run --rm -v gytv_app-data:/data -v $(pwd):/backup alpine tar czf /backup/app-data.tar.gz -C /data .`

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
