/* eslint-disable no-console */

/**
 * 服务启动后，在后台把 GitHub Release 上有、本地还没有的安装包提前拉下来。
 *
 * 好处：用户点「下载更新」时包已经在本地，不用现等 NAS 从 GitHub 下载
 * （那一步很慢，容易把前面的反向代理拖到 504）。
 *
 * 可用 GYTV_RELEASE_PREWARM=false 关闭；延迟时间用
 * GYTV_RELEASE_PREWARM_DELAY_MS 调整（默认 10 秒，避开启动时的资源竞争）。
 */
export async function register() {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;

  // 记录服务启动到系统日志（管理后台总览可查看）
  void (async () => {
    try {
      const { logLine } = await import('./lib/ops-config');
      logLine('INFO', 'server', `服务启动 node=${process.version} platform=${process.platform}`);
    } catch {
      // ignore
    }
  })();

  if (process.env.GYTV_RELEASE_PREWARM === 'false') return;

  const delay = Number(process.env.GYTV_RELEASE_PREWARM_DELAY_MS || 10_000);

  const timer = setTimeout(() => {
    void (async () => {
      try {
        const { prewarmMissingReleases } = await import('./lib/github-release');
        await prewarmMissingReleases();
      } catch (error) {
        console.error('启动预热安装包失败', error);
      }
    })();
  }, delay);

  if (typeof timer.unref === 'function') timer.unref();
}
