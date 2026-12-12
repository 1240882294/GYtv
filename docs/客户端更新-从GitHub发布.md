# 客户端更新：直接在 GitHub 发 Release 就行

> 不用再进后台传包。服务端 1.1.4 起，`/api/app/update` 在本地没有安装包时会自动去 GitHub Release 找一份，拉到本地缓存后再发给客户端。**客户端一行代码都没改，已经装在手机/TV 上的 1.1.5 立刻就能收到更新。**

## 一、原理

```
App 检查更新
   ↓
服务端 /api/app/update
   ↓ 本地 data/releases 有包？
   ├── 有  → 直接用（后台手工上传的包优先级最高）
   └── 没有 → 查 GitHub Release（5 分钟缓存）
              ├── 找到 → 返回更新信息，后台把包下载到 data/releases
              └── 没有 → 返回 not-published，客户端提示去后台传包
   ↓
App 下载 /api/app/download → 服务端本地文件（走内网/自家域名，比直连 GitHub 快得多）
```

好处是**客户端只跟自己的服务器打交道**：GitHub 只在服务端后台访问一次，之后就命中本地缓存；手机端不会去连 `objects.githubusercontent.com`（国内经常几十 KB/s）。

## 二、发布一个客户端版本

### 方式 A：网页（最省事）

1. 打开 `https://github.com/1240882294/GYtv/releases/new`
2. Tag 填 `app-v1.1.6`（`app-` 前缀便于和 docker 版本区分）
3. 标题随意，正文写更新说明（每行一条，会显示在 App 弹窗里）
4. **把 APK 拖进 "Attach binaries"**，文件名必须是下面这种格式：

| 平台 | 文件名示例 |
|---|---|
| 安卓手机端 | `gytv-android-phone-7.apk` |
| 安卓 TV 端 | `gytv-android-tv-7.apk` |
| 鸿蒙手机端 | `gytv-harmony-7.hap` |

文件名末尾的数字就是 **versionCode**，服务端靠它判断新旧。不想改文件名也行，在 Release 正文里写一行 `versionCode: 7`。

5. 点 **Publish release**。服务端最长 5 分钟（缓存过期）后就能看到。

### 方式 B：命令行（一次传三个）

```bash
export GH_TOKEN=<有 repo 权限的 token>
REPO=1240882294/GYtv

gh release create app-v1.1.6 \
  --repo $REPO \
  --title "GYTV 客户端 1.1.6" \
  --notes "versionCode: 8
- 修复播放进度条不移动
- 修复遥控器按键无响应" \
  "/path/GYTV-手机端-v1.1.6.apk#gytv-android-phone-8.apk" \
  "/path/GYTV-TV端-v1.1.6.apk#gytv-android-tv-8.apk"
```

`#` 后面是它在 Release 里的显示名（也就是服务端看到的文件名），上传时自动重命名，不用改本地文件。

## 三、验证

```bash
# 服务端视角：应该返回 reason=update + source=github
curl -s "http://127.0.0.1:3030/api/app/update?platform=android-phone&versionCode=6"

# 包是否已经拉到本地
docker exec gytv ls -l /app/data/releases
```

返回里出现 `"source":"github"` 就说明走的是 GitHub 源；`"source"` 没有、`fileName` 是你后台上传的包，说明本地包优先。

## 四、几个注意点

| 情况 | 行为 |
|---|---|
| 后台也传了包，GitHub 也有 | **本地优先**。GitHub 只用来比较版本号，不会覆盖你手工传的包。 |
| 后台总开关关掉了（enabled=false） | 即使 GitHub 有新版也不推，尊重后台设置。 |
| GitHub 上版本比本地旧 | 忽略，继续用本地包。 |
| GitHub API 被限流（匿名 60 次/小时） | 服务端结果缓存 5 分钟，正常使用远低于限额；频繁发版可配 `GYTV_GITHUB_TOKEN`。 |
| 服务端访问 GitHub 超时 | 8 秒超时后按"没有远程包"处理，不会拖死接口；仅"本地完全没包"时才会等这 8 秒。 |
| 想换仓库 | 改 `GYTV_GITHUB_REPO=owner/repo`，支持任意公开仓库。 |
| 想加速 GitHub 访问 | `GYTV_GITHUB_MIRROR=https://ghfast.top`，下载地址会自动加前缀。 |

## 五、和后台「发布中心」的关系

两条路都保留：

- **后台上传**（`/admin/app-release`）：适合临时替换某个包、改更新说明、设置强制更新。优先级最高。
- **GitHub Release**：适合日常发版，写完 Release 就完事，不用登服务器。

两者写的是同一份 `data/releases/releases.json`，谁新用谁（本地包存在时以本地为准，避免被 GitHub 的旧版本回退）。
