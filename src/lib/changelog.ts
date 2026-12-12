// 此文件由 scripts/convert-changelog.js 自动生成
// 请勿手动编辑

export interface ChangelogEntry {
  version: string;
  date: string;
  added: string[];
  changed: string[];
  fixed: string[];
}

export const changelog: ChangelogEntry[] = [
  {
    version: '1.1.1',
    date: '2026-12-12',
    added: [
      '🩺 更新检查诊断: /api/app/update 返回 serverVersion，客户端能显示服务端版本',
    ],
    changed: [
      '💬 客户端检查更新失败时按原因分级提示（服务端旧版 / 被代理拦截 / 网络不通 / 证书问题），不再一律显示「网络不可用」',
    ],
    fixed: [
      '🐞 修复旧服务端无更新接口时客户端误报「网络不可用」的问题',
    ],
  },
  {
    version: '1.1.0',
    date: '2026-12-12',
    added: [
      '📲 客户端远程更新: 服务端新增 /api/app/update 与断点续传下载接口，客户端启动自动检查、弹窗提示、下载后拉起安装器',
      '🗂️ 客户端发布中心: 后台 /admin/app-release 可上传 APK/HAP、填写版本号与更新说明、设置强制更新，包体存 /app/data/releases，重建镜像不丢',
      '🔀 三端支持: 安卓手机、安卓 TV、鸿蒙手机各自接入版本检查（鸿蒙引导浏览器下载）',
      '🔔 灰度与强制: 支持总开关、强制更新、最低支持版本，关闭推送后客户端立即收不到新版本',
    ],
    changed: [
      '📦 服务端版本升至 1.1.0，客户端 versionCode 统一升到 2',
      '🎛️ 后台新增「客户端发布中心」入口',
    ],
    fixed: [],
  },
  {
    version: '1.0.0',
    date: '2026-12-12',
    added: [
      '🎉 GYTV 首个版本，版本号从 1.0.0 重新计算',
      '🏷️ 品牌统一为 GYTV: 站点名、标题、登录页、首页、底部卡片、PWA 清单，旧实例残留的 DecoTV 自动迁移',
      '💾 豆瓣数据本地缓存: 影片详情与海报/剧照/头像落盘到本地，命中即不回源',
      '🔄 缓存自动刷新: 元数据 7 天有效期，过期先返回旧数据再后台静默刷新，每小时扫描刷新过期条目',
      '📦 缓存容量上限: 默认 4GB（GYTV_CACHE_MAX_GB 可调），写满按最久未使用自动淘汰，常用内容保留',
      '📊 缓存状态接口 /api/admin/douban-cache: 查看条目、图片、总占用与上限，支持 ?trim=1 立即清理',
    ],
    changed: [
      '🚀 部署优化: 提供 GHCR 镜像与开箱即用 compose，端口 3030，数据挂载 /volume1/docker/gytv',
      '🌐 Redis 镜像同源托管，避免国内拉取 Docker Hub 超时',
      '🧹 界面精简: 移除底部作者署名',
      '📝 更新日志只记录本项目自身变更',
    ],
    fixed: [
      '🐛 修复 Docker 构建缺少 REDIS_URL 导致打包失败',
      '🐛 修复缓存目录属主不匹配导致无法写入的问题',
    ],
  },
];

export default changelog;
