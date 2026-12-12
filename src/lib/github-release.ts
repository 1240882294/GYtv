/* eslint-disable no-console */
import {
  PLATFORM_LABELS,
  PLATFORM_VERSION_RULES,
  packageStat,
  platformPushEnabled,
  readReleaseConfig,
  saveRelease,
  type ReleasePlatform,
  type ReleaseRecord,
} from './app-release';

/**
 * GitHub Release 作为第二发布源
 *
 * 目的：管理员不想每次发版都进后台上传时，只要在 GitHub 上发一个 Release、
 * 把安装包作为 asset 传上去，服务端就会自动发现并拉取到本地 releases 目录。
 * 客户端接口（/api/app/update、/api/app/download）完全不变，所以已装的老版本
 * App 也能立刻用上，不需要再发一版客户端。
 *
 * 约定（asset 命名）：包名里要能看出平台和 versionCode，推荐
 *   gytv-android-phone-7.apk
 *   gytv-android-tv-7.apk
 *   gytv-android-phone-v1.1.6.apk   （versionCode 也可以写在 Release 正文：versionCode: 7）
 *   gytv-harmony-7.hap
 */

const REPO = process.env.GYTV_GITHUB_REPO || '1240882294/GYtv';
const TOKEN = process.env.GYTV_GITHUB_TOKEN || '';
/** 可选加速前缀，例如 https://ghfast.top ；空表示直连 */
const MIRROR = (process.env.GYTV_GITHUB_MIRROR || '').replace(/\/+$/, '');
/** 仅供本地联调 / 自建 GitHub 代理使用 */
const API_BASE = (
  process.env.GYTV_GITHUB_API_BASE || 'https://api.github.com'
).replace(/\/+$/, '');
const CACHE_TTL_MS = 5 * 60 * 1000;
const API_TIMEOUT_MS = 8_000;

interface GithubAsset {
  name: string;
  size: number;
  browser_download_url: string;
}

interface GithubRelease {
  tag_name: string;
  name: string | null;
  body: string | null;
  published_at: string;
  draft: boolean;
  prerelease: boolean;
  assets: GithubAsset[];
}

export interface RemotePackage {
  platform: ReleasePlatform;
  versionName: string;
  versionCode: number;
  notes: string[];
  assetName: string;
  url: string;
  size: number;
  publishedAt: string;
}

let cache: { at: number; map: Map<ReleasePlatform, RemotePackage> } | null = null;
const inflight = new Map<ReleasePlatform, Promise<ReleaseRecord | null>>();

function detectPlatform(fileName: string, tag = ''): ReleasePlatform | null {
  const n = fileName.toLowerCase();
  const t = tag.toLowerCase();
  const isHap = n.endsWith('.hap');
  if (
    isHap ||
    n.includes('harmony') ||
    n.includes('鸿蒙') ||
    t.startsWith('harmony-')
  )
    return 'harmony-phone';
  if (!n.endsWith('.apk')) {
    // tag 明确标注平台的，即使 asset 命名不规范也认
    if (t.startsWith('phone-')) return 'android-phone';
    if (t.startsWith('tv-')) return 'android-tv';
    return null;
  }

  // 优先用 tag 的平台前缀（phone-v*/tv-v*），每端独立 Release 时最可靠
  if (t.startsWith('phone-')) return 'android-phone';
  if (t.startsWith('tv-')) return 'android-tv';
  if (t.startsWith('harmony-')) return 'harmony-phone';

  const looksPhone = n.includes('phone') || n.includes('手机');
  const looksTv =
    n.includes('android-tv') ||
    n.includes('tv端') ||
    n.includes('电视') ||
    n.includes('television') ||
    /(^|[-_])tv([-_.]|$)/.test(n);

  if (looksTv && !looksPhone) return 'android-tv';
  if (looksPhone && !looksTv) return 'android-phone';
  return null;
}

function detectVersionCode(
  fileName: string,
  body: string,
  tag: string,
): number | null {
  // 新约定：tag 形如 phone-v2001 / tv-v3001 / harmony-v4001
  const fromTagPrefix = new RegExp(
    `^(?:${Object.values(PLATFORM_VERSION_RULES)
      .map((r) => r.tagPrefix)
      .join('|')})-v(\\d+)$`,
    'i',
  ).exec(tag);
  if (fromTagPrefix) return Number.parseInt(fromTagPrefix[1], 10);

  const fromName = /[-_.]v?(\d+)\.(?:apk|hap)$/i.exec(fileName);
  if (fromName) return Number.parseInt(fromName[1], 10);

  const fromBody = /versionCode\s*[:=]\s*(\d+)/i.exec(body);
  if (fromBody) return Number.parseInt(fromBody[1], 10);

  const fromTag = /\+(\d+)$/.exec(tag);
  if (fromTag) return Number.parseInt(fromTag[1], 10);

  return null;
}

function detectVersionName(
  fileName: string,
  body: string,
  tag: string,
  platform: ReleasePlatform,
): string {
  const prefix = PLATFORM_VERSION_RULES[platform].prefix;
  const fromBody = /versionName\s*[:=]\s*([\w.\-]+)/i.exec(body);
  if (fromBody) {
    const name = fromBody[1].trim();
    // 统一带上本端前缀，避免同步来的版本名和管理端规则不一致
    return name.toUpperCase().startsWith(prefix) ? name : `${prefix}${name.replace(/^[PTH]/i, '')}`;
  }

  // 从 tag 里的语义版本提取：phone-v1.2.0 → P1.2.0
  const fromTag = /v(\d+\.\d+(?:\.\d+)?)/i.exec(tag);
  if (fromTag) return `${prefix}${fromTag[1]}`;

  const fromName = /v?(\d+\.\d+(?:\.\d+)?)/i.exec(fileName);
  if (fromName) return `${prefix}${fromName[1]}`;

  // 兜底：phone-v2001 → P2001
  const code = /-v(\d+)$/i.exec(tag);
  return `${prefix}${code ? code[1] : '1.0.0'}`;
}

function parseNotes(body: string): string[] {
  return String(body || '')
    .split(/\r?\n/)
    .map((line) => line.replace(/^[-*]\s*/, '').trim())
    .filter((line) => line && !/^version(Code|Name)\s*[:=]/i.test(line))
    .filter((line) => !/^#+\s*$/.test(line))
    .slice(0, 12);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function withMirror(url: string): string {
  if (!MIRROR) return url;
  // ghfast.top / gh-proxy 这类加速服务用法：<mirror>/<原始完整 URL>
  return `${MIRROR}/${url}`;
}

async function fetchReleases(): Promise<GithubRelease[]> {
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'GYTV-Release-Sync',
  };
  if (TOKEN) headers.Authorization = `Bearer ${TOKEN}`;

  const url = `${API_BASE}/repos/${REPO}/releases?per_page=20`;
  let lastError: unknown = null;
  // 轻量重试：GitHub API 偶发连接超时，重试一次基本就过。
  // 超时给 8 秒、最多两次，避免「本地无包时检查更新」被拖到反向代理超时。
  for (let i = 0; i < 2; i += 1) {
    try {
      const res = await fetch(url, {
        headers,
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
        cache: 'no-store',
      });
      if (!res.ok) throw new Error(`GitHub API ${res.status}`);
      return (await res.json()) as GithubRelease[];
    } catch (error) {
      lastError = error;
      if (i === 0) await sleep(800);
    }
  }
  throw lastError instanceof Error ? lastError : new Error('GitHub API 请求失败');
}

/**
 * 只读缓存，不发起网络请求。
 * update 接口在「本地已经有包」时用它做快速判断，避免每次检查更新都等 GitHub。
 */
export function peekRemotePackages(): Map<ReleasePlatform, RemotePackage> | null {
  if (cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.map;
  return null;
}

/**
 * 拉取所有平台的可用包（按 versionCode 取最大）。
 * 结果缓存 5 分钟，避免匿名 API 60 次/小时的限流。
 */
export async function listRemotePackages(): Promise<
  Map<ReleasePlatform, RemotePackage>
> {
  if (cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.map;

  const map = new Map<ReleasePlatform, RemotePackage>();
  try {
    const releases = (await fetchReleases()).filter(
      (r) => !r.draft && !r.prerelease,
    );

    for (const release of releases) {
      for (const asset of release.assets || []) {
        const platform = detectPlatform(asset.name, release.tag_name);
        if (!platform) continue;

        const body = release.body || '';
        const versionCode = detectVersionCode(asset.name, body, release.tag_name);
        if (!versionCode || versionCode <= 0) continue;

        const previous = map.get(platform);
        if (previous && previous.versionCode >= versionCode) continue;

        map.set(platform, {
          platform,
          versionCode,
          versionName: detectVersionName(
            asset.name,
            body,
            release.tag_name,
            platform,
          ),
          notes: parseNotes(body),
          assetName: asset.name,
          url: withMirror(asset.browser_download_url),
          size: asset.size,
          publishedAt: release.published_at,
        });
      }
    }
  } catch (error) {
    console.error('读取 GitHub Release 失败', error);
    // 失败不缓存，下次请求立即重试
    return cache?.map ?? new Map();
  }

  cache = { at: Date.now(), map };
  return map;
}

/**
 * 下载安装包。NAS 到 GitHub 的连接经常超时，单次失败就放弃太脆，
 * 这里重试 3 次（间隔递增），仍然失败才抛出。
 */
async function download(
  remote: RemotePackage,
  attempts = 3,
): Promise<Buffer> {
  let lastError: unknown = null;
  for (let i = 0; i < attempts; i += 1) {
    try {
      const res = await fetch(remote.url, {
        headers: { 'User-Agent': 'GYTV-Release-Sync' },
        redirect: 'follow',
        signal: AbortSignal.timeout(120_000),
      });
      if (!res.ok) throw new Error(`下载失败 HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    } catch (error) {
      lastError = error;
      console.error(
        `下载 ${remote.assetName} 失败（第 ${i + 1}/${attempts} 次）`,
        error,
      );
      if (i < attempts - 1) await sleep(1500 * (i + 1));
    }
  }
  throw lastError instanceof Error ? lastError : new Error('下载安装包失败');
}

/**
 * 把 GitHub 上的包同步到本地 releases 目录（写盘 + 更新 releases.json）。
 * 同一平台并发调用会复用同一个 Promise。
 */
export function syncRemotePackage(
  remote: RemotePackage,
): Promise<ReleaseRecord | null> {
  const running = inflight.get(remote.platform);
  if (running) return running;

  const task = (async () => {
    try {
      const buffer = await download(remote);
      // 同步来的包保持该端原有推送开关（管理员关掉的端不会被 GitHub 同步偷偷打开），
      // 老 Release 可能是旧码段/旧版本名，跳过管理端的码段守卫。
      const config = await readReleaseConfig();
      const enabled = platformPushEnabled(config, remote.platform);
      const record = await saveRelease(
        {
          platform: remote.platform,
          buffer,
          versionName: remote.versionName,
          versionCode: remote.versionCode,
          notes: remote.notes,
          force: false,
          minSupportedCode: 0,
          originalName: remote.assetName,
        },
        { enabled, skipVersionGuard: true },
      );
      console.log(
        `已从 GitHub 同步 ${PLATFORM_LABELS[remote.platform]} ${remote.versionName}（${remote.versionCode}）`,
      );
      return record;
    } catch (error) {
      console.error('同步 GitHub 安装包失败', error);
      return null;
    } finally {
      inflight.delete(remote.platform);
    }
  })();

  inflight.set(remote.platform, task);
  return task;
}

/**
 * 本地没有该平台的包时，去 GitHub 找一份；
 * 找到就后台同步（不等下载完成），并返回元信息供 update 接口立刻响应。
 */
export async function resolveRemotePackage(
  platform: ReleasePlatform,
): Promise<RemotePackage | null> {
  const map = await listRemotePackages();
  return map.get(platform) ?? null;
}

/** 本地是否真的有一份可用的包（记录存在但文件丢了不算） */
async function hasLocalPackage(platform: ReleasePlatform): Promise<boolean> {
  const config = await readReleaseConfig();
  const record = config.releases[platform];
  if (!record) return false;
  const stat = await packageStat(record);
  return stat.exists && stat.size > 0;
}

async function withTimeout<T>(
  task: Promise<T>,
  ms: number,
): Promise<T | 'timeout'> {
  if (ms <= 0) return 'timeout';
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      task,
      new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export type EnsureResult = 'ready' | 'missing' | 'pending';

/**
 * 下载接口用：远端版本比本地新时，等待把新包同步覆盖到本地后再返回。
 * 与 update 接口触发的同步共用同一个 inflight Promise，不会重复下载。
 */
export async function ensureRemoteReady(
  platform: ReleasePlatform,
  remote: RemotePackage,
  waitMs = Number(process.env.GYTV_RELEASE_WAIT_MS || 20_000),
): Promise<EnsureResult> {
  const task = syncRemotePackage(remote).then((record) =>
    record ? ('ready' as const) : ('missing' as const),
  );
  const result = await withTimeout(task, waitMs);
  if (result === 'timeout') return 'pending';
  // 同步失败也不回退到旧包：版本对不上会让客户端下到损坏的安装包
  return result;
}

/**
 * 下载接口用：本地缺包时触发同步，最多阻塞 waitMs 毫秒。
 *
 * 之所以要有上限：NAS 到 GitHub 可能只有几百 KB/s，一个 9 MB 的包要几十秒，
 * 而前面的反向代理（Lucky / Nginx）通常 30–60 秒就 504，客户端只会看到
 * 「下载失败（HTTP 504）」这种没法解释的错。这里主动在超时前返回 pending，
 * 后台继续下载，客户端隔十几秒重试就能直接命中本地文件。
 */
export async function ensureLocalPackage(
  platform: ReleasePlatform,
  waitMs = Number(process.env.GYTV_RELEASE_WAIT_MS || 20_000),
): Promise<EnsureResult> {
  if (await hasLocalPackage(platform)) return 'ready';

  const remote = await resolveRemotePackage(platform);
  if (!remote) return 'missing';

  const task = syncRemotePackage(remote).then(
    (record) => (record ? ('ready' as const) : ('missing' as const)),
  );

  const result = await withTimeout(task, waitMs);
  return result === 'timeout' ? 'pending' : result;
}

/**
 * 预热：把 GitHub 上有、本地完全没有的平台的包提前拉到本地。
 *
 * 触发时机是「任意客户端检查更新」和「服务启动后」，这样用户点下载时
 * 包一般已经在本地，不会走到上面那段要等网络的路径。
 * 本地已有包（哪怕版本较旧）时不动它——后台手工上传的包优先级最高。
 */
export async function prewarmMissingReleases(): Promise<void> {
  try {
    const config = await readReleaseConfig();
    const map = await listRemotePackages();
    const targets: RemotePackage[] = [];
    for (const remote of map.values()) {
      if (config.releases[remote.platform]) continue;
      if (await hasLocalPackage(remote.platform)) continue;
      targets.push(remote);
    }
    if (!targets.length) return;
    // 串行下载：并发拉多个包更容易撞上连接超时，预热不在关键路径上，慢一点没关系
    for (const remote of targets) {
      await syncRemotePackage(remote);
    }
  } catch (error) {
    console.error('预热安装包失败', error);
  }
}
