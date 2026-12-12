/* eslint-disable no-console, @typescript-eslint/no-explicit-any */
import type { RedisClientType } from 'redis';

import { CACHE_TTL_MS, readTextCache, writeTextCache } from './long-cache';

/**
 * 接口数据缓存（三级）
 *
 * 为什么需要：NAS 上的服务端每次请求都实时打豆瓣 / 资源站，一次 1~3 秒，
 * 客户端首页要发好几个请求，叠加起来就是「转圈很久」。这里把结果缓存下来，
 * 并支持 stale-while-revalidate：过期后先把旧数据返回给客户端，后台再刷新，
 * 用户永远不用等网络。
 *
 * 三级结构：
 * - 第一级：进程内 LRU（~0ms）
 * - 第二级：Redis（跨重启、多实例共享；没配 Redis 时自动跳过）
 * - 第三级：磁盘持久（long-cache，默认 14 天，localstorage 模式也能跨重启保留）
 *
 * 缓存 key 统一前缀 gytv:cache:（Redis 侧），磁盘侧用 api 命名空间。
 * 可用 invalidateCache('douban:') 批量清。
 */

const PREFIX = 'gytv:cache:';
const MEM_MAX = 500;
/** Redis 里比逻辑 TTL 多存一段时间，用来兜底返回 stale 数据 */
const REDIS_SLACK_SECONDS = 24 * 3600;

interface Entry<T> {
  data: T;
  at: number;
}

export type CacheHit = 'memory' | 'redis' | 'disk' | 'stale' | 'miss';

export interface CacheMeta {
  hit: CacheHit;
  /** 数据写入缓存的时间戳 */
  at: number;
  ageSeconds: number;
}

const MEM = new Map<string, Entry<unknown>>();
const INFLIGHT = new Map<string, Promise<unknown>>();

function getRedis(): RedisClientType | null {
  const type = process.env.NEXT_PUBLIC_STORAGE_TYPE || 'localstorage';
  if (type !== 'redis') return null;
  const client = (global as any)[Symbol.for('__DECOTV_REDIS_CLIENT__')] as
    | RedisClientType
    | undefined;
  return client?.isOpen ? client : null;
}

function memGet<T>(key: string): Entry<T> | null {
  const entry = MEM.get(key);
  if (!entry) return null;
  // LRU：命中后挪到末尾
  MEM.delete(key);
  MEM.set(key, entry);
  return entry as Entry<T>;
}

function memSet<T>(key: string, entry: Entry<T>): void {
  if (MEM.size >= MEM_MAX) {
    const oldest = MEM.keys().next().value;
    if (oldest) MEM.delete(oldest);
  }
  MEM.set(key, entry);
}

async function redisGet<T>(key: string): Promise<Entry<T> | null> {
  const client = getRedis();
  if (!client) return null;
  try {
    const raw = await client.get(PREFIX + key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Entry<T>;
    if (!parsed || typeof parsed.at !== 'number') return null;
    return parsed;
  } catch (error) {
    console.warn('读取 Redis 缓存失败', key, error);
    return null;
  }
}

async function redisSet<T>(key: string, entry: Entry<T>, ttl: number): Promise<void> {
  const client = getRedis();
  if (!client) return;
  try {
    await client.setEx(
      PREFIX + key,
      Math.max(60, Math.ceil(ttl + REDIS_SLACK_SECONDS)),
      JSON.stringify(entry),
    );
  } catch (error) {
    console.warn('写入 Redis 缓存失败', key, error);
  }
}

/** 磁盘持久层：long-cache 的 api 命名空间 */
async function diskGet<T>(key: string): Promise<Entry<T> | null> {
  const rec = await readTextCache<Entry<T>>('api', key);
  if (!rec || !rec.value || typeof rec.value.at !== 'number') return null;
  return rec.value;
}

async function diskSet<T>(key: string, entry: Entry<T>): Promise<void> {
  try {
    await writeTextCache('api', key, entry);
  } catch (error) {
    console.warn('写入磁盘缓存失败', key, error);
  }
}

export interface CacheOptions {
  /** 新鲜期（秒）。这段时间内直接返回缓存，不刷新。默认取全局长久缓存时长 */
  ttl?: number;
  /** 过期后仍可返回旧数据的时间（秒），同时后台刷新 */
  stale?: number;
}

/**
 * 读取/加载缓存（三级 + stale-while-revalidate）。
 * 返回的 meta.hit 可以透出到响应头，方便排查「到底有没有命中」。
 */
export async function cachedJson<T>(
  key: string,
  options: CacheOptions,
  loader: () => Promise<T>,
): Promise<{ data: T; meta: CacheMeta }> {
  // 长久缓存策略：
  // - 新鲜期 ttl 沿用调用方语义（15 分钟~6 小时），保证数据能周期性刷新；
  // - stale 窗口至少覆盖全局长久缓存时长（默认 14 天）：窗口内命中一律先秒回旧数据、
  //   再后台刷新，刷新后 at 归零重新进入新鲜期。这样既满足「7 天以上不阻塞」，
  //   又不会长期停留在旧数据（任一请求都会把它刷新成最新）。
  // - 磁盘物理保留 30 天（long-cache 的 RETAIN_MS），超期自动删除。
  const longSeconds = Math.round(CACHE_TTL_MS / 1000);
  const ttl = options.ttl && options.ttl > 0 ? options.ttl : longSeconds;
  const stale = Math.max(options.stale ?? 0, longSeconds);
  const now = Date.now();

  // ---- L1 内存 ----
  const fromMem = memGet<T>(key);
  if (fromMem && now - fromMem.at < ttl * 1000) {
    return {
      data: fromMem.data,
      meta: {
        hit: 'memory',
        at: fromMem.at,
        ageSeconds: Math.round((now - fromMem.at) / 1000),
      },
    };
  }

  // ---- L2 Redis ----
  const fromRedis = await redisGet<T>(key);
  if (fromRedis) {
    const ageSeconds = (now - fromRedis.at) / 1000;
    if (ageSeconds < ttl) {
      memSet(key, fromRedis);
      return {
        data: fromRedis.data,
        meta: { hit: 'redis', at: fromRedis.at, ageSeconds: Math.round(ageSeconds) },
      };
    }
    if (ageSeconds < ttl + stale) {
      refreshInBackground(key, ttl, loader);
      return {
        data: fromRedis.data,
        meta: { hit: 'stale', at: fromRedis.at, ageSeconds: Math.round(ageSeconds) },
      };
    }
  }

  // ---- L3 磁盘持久 ----
  const fromDisk = await diskGet<T>(key);
  if (fromDisk) {
    const ageSeconds = (now - fromDisk.at) / 1000;
    if (ageSeconds < ttl) {
      memSet(key, fromDisk);
      // 回填 Redis，让多实例共享
      void redisSet(key, fromDisk, ttl);
      return {
        data: fromDisk.data,
        meta: { hit: 'disk', at: fromDisk.at, ageSeconds: Math.round(ageSeconds) },
      };
    }
    if (ageSeconds < ttl + stale) {
      refreshInBackground(key, ttl, loader);
      return {
        data: fromDisk.data,
        meta: { hit: 'stale', at: fromDisk.at, ageSeconds: Math.round(ageSeconds) },
      };
    }
  }

  // ---- 回源 ----
  const data = await loadOnce(key, ttl, loader);
  return {
    data,
    meta: { hit: 'miss', at: Date.now(), ageSeconds: 0 },
  };
}

function refreshInBackground<T>(
  key: string,
  ttl: number,
  loader: () => Promise<T>,
): void {
  if (INFLIGHT.has(key)) return;
  loadOnce(key, ttl, loader).catch((error) => {
    console.warn('后台刷新缓存失败', key, error);
  });
}

async function loadOnce<T>(
  key: string,
  ttl: number,
  loader: () => Promise<T>,
): Promise<T> {
  const running = INFLIGHT.get(key);
  if (running) return running as Promise<T>;

  const task = (async () => {
    const data = await loader();
    const entry: Entry<T> = { data, at: Date.now() };
    memSet(key, entry);
    await Promise.all([redisSet(key, entry, ttl), diskSet(key, entry)]);
    return data;
  })();

  INFLIGHT.set(key, task);
  try {
    return await task;
  } finally {
    INFLIGHT.delete(key);
  }
}

/** 批量失效：清内存 + Redis 前缀 + 磁盘 api 命名空间内匹配前缀的 key */
export async function invalidateCache(prefix: string): Promise<void> {
  Array.from(MEM.keys()).forEach((key) => {
    if (key.startsWith(prefix)) MEM.delete(key);
  });

  const client = getRedis();
  if (client) {
    try {
      for await (const key of client.scanIterator({
        MATCH: `${PREFIX}${prefix}*`,
        COUNT: 100,
      })) {
        await client.del(key as string);
      }
    } catch (error) {
      console.warn('清理 Redis 缓存失败', prefix, error);
    }
  }

  // 磁盘：long-cache 提供按命名空间整体清空；这里按前缀删除需逐 key，
  // 采用内存索引里已知的 key 集合（磁盘 key 与内存 key 同源）。
  const { deleteCacheEntry } = await import('./long-cache');
  const touched = new Set<string>();
  for (const key of Array.from(MEM.keys())) {
    if (key.startsWith(prefix)) touched.add(key);
  }
  for (const key of touched) {
    await deleteCacheEntry('api', key);
  }
}

/** 诊断用：缓存里有多少条、Redis / 磁盘是否可用 */
export function cacheStats(): {
  memoryEntries: number;
  redis: boolean;
  disk: true;
} {
  return { memoryEntries: MEM.size, redis: Boolean(getRedis()), disk: true };
}
