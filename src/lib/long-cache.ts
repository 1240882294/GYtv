/* eslint-disable no-console */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

/**
 * 统一长久缓存引擎（磁盘持久层）
 *
 * 目标：
 * - 长久保存：逻辑新鲜期默认 14 天，可用 GYTV_CACHE_TTL_DAYS 调整，强制落在 [7, 30] 天；
 * - 超期自动清除：超过物理保留上限(30天)的条目在读取时立即删除，并由定时任务定期扫描清理；
 * - 自动淘汰最远缓存：容量超上限时按最久未使用(LRU/mtime)删除到水位线；
 * - 多层级：文本缓存(JSON)+二进制缓存(分片/图片)两套，配合 api-cache 的内存+Redis 形成三级缓存；
 * - 断点可用：所有 IO 失败一律降级为「未命中」，绝不阻断业务。
 *
 * 目录（默认 data/cache/long，随容器 data 卷持久化）：
 *   long/<ns>/<hash>.json          文本  { v, savedAt, data }
 *   long/<ns>/<hash>.bin           二进制数据
 *   long/<ns>/<hash>.meta.json     二进制元信息 { v, savedAt, contentType, bytes }
 */

const DAY = 24 * 60 * 60 * 1000;

function clampDays(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(30, Math.max(7, n));
}

/** 逻辑新鲜期天数（可配，7~30，默认 14） */
export const CACHE_TTL_DAYS = clampDays(process.env.GYTV_CACHE_TTL_DAYS, 14);
export const CACHE_TTL_MS = CACHE_TTL_DAYS * DAY;
/** stale 窗口：过期后仍可返回旧数据并后台刷新的时长（7 天） */
export const STALE_MS = 7 * DAY;
/** 物理保留上限：无论如何 30 天后强制删除 */
export const RETAIN_MS = 30 * DAY;

const CACHE_ROOT =
  process.env.GYTV_LONG_CACHE_DIR ||
  path.join(process.cwd(), 'data', 'cache', 'long');

/** 总容量上限，默认 2GB */
export const MAX_CACHE_BYTES = (() => {
  const n = Number(process.env.GYTV_LONG_CACHE_MAX_GB);
  const gb = Number.isFinite(n) && n > 0 ? n : 2;
  return Math.floor(gb * 1024 * 1024 * 1024);
})();

/** 淘汰水位：删到上限的 80% 即停止，避免每次写入都触发淘汰 */
const EVICT_TARGET_RATIO = 0.8;
/** 命中后多久刷新一次 mtime（减少磁盘写入） */
const TOUCH_INTERVAL_MS = 12 * 60 * 60 * 1000;

type EntryKind = 'text' | 'binary' | 'meta';
type IndexEntry = { size: number; mtime: number; ns: string; kind: EntryKind };

let index: Map<string, IndexEntry> | null = null;
let indexLoading: Promise<void> | null = null;
let totalBytes = 0;
let opQueue: Promise<void> = Promise.resolve();

function runExclusive<T>(task: () => Promise<T>): Promise<T> {
  const result = opQueue.then(task, task);
  opQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

function safeNs(namespace: string): string {
  return namespace.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48) || 'default';
}

function hashKey(namespace: string, key: string): string {
  return createHash('sha1')
    .update(`${namespace}|${key}`)
    .digest('hex');
}

function nsDir(namespace: string): string {
  return path.join(CACHE_ROOT, safeNs(namespace));
}

function textFile(namespace: string, key: string): string {
  return path.join(nsDir(namespace), `${hashKey(namespace, key)}.json`);
}

function binaryFile(namespace: string, key: string): string {
  return path.join(nsDir(namespace), `${hashKey(namespace, key)}.bin`);
}

function metaFile(namespace: string, key: string): string {
  return path.join(nsDir(namespace), `${hashKey(namespace, key)}.meta.json`);
}

function ensureDirs(): boolean {
  try {
    fs.mkdirSync(CACHE_ROOT, { recursive: true });
    for (const ns of ['api', 'seg', 'asset', 'image', 'misc']) {
      fs.mkdirSync(nsDir(ns), { recursive: true });
    }
    return true;
  } catch (error) {
    console.warn('[LongCache] 创建缓存目录失败:', error instanceof Error ? error.message : error);
    return false;
  }
}

async function loadIndex(): Promise<void> {
  if (index) return;
  if (!indexLoading) {
    indexLoading = (async () => {
      ensureDirs();
      const map = new Map<string, IndexEntry>();
      let sum = 0;
      let dirs: string[] = [];
      try {
        dirs = await fsp.readdir(CACHE_ROOT);
      } catch {
        /* ignore */
      }
      for (const dir of dirs) {
        let names: string[] = [];
        try {
          names = await fsp.readdir(path.join(CACHE_ROOT, dir));
        } catch {
          continue;
        }
        for (const name of names) {
          if (name.endsWith('.tmp')) continue;
          const full = path.join(CACHE_ROOT, dir, name);
          try {
            const st = await fsp.stat(full);
            if (!st.isFile()) continue;
            const kind: EntryKind = name.endsWith('.meta.json')
              ? 'meta'
              : name.endsWith('.bin')
                ? 'binary'
                : 'text';
            map.set(full, { size: st.size, mtime: st.mtimeMs, ns: dir, kind });
            sum += st.size;
          } catch {
            /* ignore */
          }
        }
      }
      index = map;
      totalBytes = sum;
    })().finally(() => {
      indexLoading = null;
    });
  }
  return indexLoading;
}

async function touch(file: string): Promise<void> {
  try {
    const st = await fsp.stat(file);
    if (Date.now() - st.mtimeMs < TOUCH_INTERVAL_MS) return;
    const now = new Date();
    await fsp.utimes(file, now, now);
    const cached = index?.get(file);
    if (cached) cached.mtime = Date.now();
  } catch {
    /* ignore */
  }
}

/** 容量不足时按最久未使用删除，直到降到水位线；返回删除数量 */
async function ensureCapacity(incoming: number): Promise<number> {
  await loadIndex();
  if (!index) return 0;
  if (totalBytes + incoming <= MAX_CACHE_BYTES) return 0;

  const target = Math.floor(MAX_CACHE_BYTES * EVICT_TARGET_RATIO);
  // 二进制数据才是体积大头；淘汰时按 LRU 删除，但跳过体积很小的 meta 文件，
  // 它们会随对应 .bin 一起被清理（见 evictOne）。
  const candidates = Array.from(index.entries())
    .filter(([, info]) => info.kind !== 'meta')
    .sort((a, b) => a[1].mtime - b[1].mtime);
  let removed = 0;
  for (const [file, info] of candidates) {
    if (totalBytes + incoming <= target) break;
    removed += await evictOne(file, info.ns);
  }
  if (removed > 0) {
    console.log(
      `[LongCache] LRU 淘汰 ${removed} 个最久未使用条目，当前 ${formatBytes(totalBytes)} / ${formatBytes(MAX_CACHE_BYTES)}`,
    );
  }
  return removed;
}

/** 删除一个主文件，并连带删除它的伴生 meta 文件；返回实际删除的主文件数 */
async function evictOne(file: string, ns: string): Promise<number> {
  let companions: string[] = [];
  if (file.endsWith('.bin')) {
    companions = [`${file.replace(/\.bin$/, '')}.meta.json`];
  }
  await unlinkTracked(file);
  for (const c of companions) await unlinkTracked(c);
  void ns;
  return 1;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

async function registerFile(file: string, ns: string, kind: EntryKind, size: number): Promise<void> {
  await loadIndex();
  if (!index) return;
  const prev = index.get(file);
  if (prev) totalBytes = Math.max(0, totalBytes - prev.size);
  index.set(file, { size, mtime: Date.now(), ns, kind });
  totalBytes += size;
}

async function unlinkTracked(file: string): Promise<void> {
  try {
    await fsp.unlink(file);
  } catch {
    /* ignore */
  }
  if (index) {
    const info = index.get(file);
    if (info) totalBytes = Math.max(0, totalBytes - info.size);
    index.delete(file);
  }
}

// ---------------------------------------------------------------------------
// 文本缓存
// ---------------------------------------------------------------------------

type TextRecord<T> = { v: number; savedAt: number; data: T };

export async function readTextCache<T>(
  namespace: string,
  key: string,
): Promise<{ value: T; savedAt: number } | null> {
  const file = textFile(namespace, key);
  try {
    const raw = await fsp.readFile(file, 'utf8');
    const parsed = JSON.parse(raw) as TextRecord<T>;
    if (!parsed || typeof parsed.savedAt !== 'number' || parsed.data === undefined) {
      await unlinkTracked(file);
      return null;
    }
    if (Date.now() - parsed.savedAt > RETAIN_MS) {
      await unlinkTracked(file);
      return null;
    }
    touch(file).catch(() => undefined);
    return { value: parsed.data, savedAt: parsed.savedAt };
  } catch {
    return null;
  }
}

export async function writeTextCache<T>(
  namespace: string,
  key: string,
  value: T,
): Promise<void> {
  if (!ensureDirs()) return;
  const file = textFile(namespace, key);
  const body = Buffer.from(
    JSON.stringify({ v: 1, savedAt: Date.now(), data: value } as TextRecord<T>),
    'utf8',
  );
  const tmp = `${file}.${process.pid}.tmp`;
  await runExclusive(async () => {
    await ensureCapacity(body.byteLength);
    try {
      await fsp.writeFile(tmp, body);
      await fsp.rename(tmp, file);
      await registerFile(file, safeNs(namespace), 'text', body.byteLength);
    } catch (error) {
      console.warn('[LongCache] 写文本缓存失败:', error instanceof Error ? error.message : error);
      try { await fsp.unlink(tmp); } catch { /* ignore */ }
    }
  });
}

// ---------------------------------------------------------------------------
// 二进制缓存（分片 / 图片）
// ---------------------------------------------------------------------------

type MetaRecord = {
  v: number;
  savedAt: number;
  contentType?: string;
  bytes: number;
  status?: number;
  headers?: Record<string, string>;
};

export interface BinaryCacheRecord {
  buffer: Buffer;
  savedAt: number;
  contentType?: string;
  status?: number;
  headers?: Record<string, string>;
}

export async function readBinaryCache(
  namespace: string,
  key: string,
): Promise<BinaryCacheRecord | null> {
  const bin = binaryFile(namespace, key);
  const meta = metaFile(namespace, key);
  let record: Partial<MetaRecord> = {};
  try {
    const rawMeta = await fsp.readFile(meta, 'utf8');
    record = JSON.parse(rawMeta) as MetaRecord;
  } catch {
    /* 兼容无 meta 的历史文件，按文件 mtime 处理 */
  }
  try {
    const st = await fsp.stat(bin);
    const savedAt = typeof record.savedAt === 'number' ? record.savedAt : st.mtimeMs;
    if (Date.now() - savedAt > RETAIN_MS) {
      await unlinkTracked(bin);
      await unlinkTracked(meta);
      return null;
    }
    const buffer = await fsp.readFile(bin);
    touch(bin).catch(() => undefined);
    return {
      buffer,
      savedAt,
      contentType: typeof record.contentType === 'string' ? parsedContentType(record.contentType) : undefined,
      status: typeof record.status === 'number' ? record.status : undefined,
      headers: record.headers && typeof record.headers === 'object' ? record.headers : undefined,
    };
  } catch {
    return null;
  }
}

function parsedContentType(value: string): string {
  return value.slice(0, 120);
}

export interface BinaryCacheInput {
  contentType?: string;
  status?: number;
  headers?: Record<string, string>;
}

export async function writeBinaryCache(
  namespace: string,
  key: string,
  buffer: Buffer,
  input: BinaryCacheInput | string = {},
): Promise<void> {
  if (!ensureDirs()) return;
  // 过大的单个分片不缓存（默认单文件上限 64MB）
  if (buffer.byteLength > 64 * 1024 * 1024) return;
  const meta = typeof input === 'string' ? { contentType: input } : input;
  const bin = binaryFile(namespace, key);
  const metaPath = metaFile(namespace, key);
  const tmpBin = `${bin}.${process.pid}.tmp`;
  const metaBody = Buffer.from(
    JSON.stringify({
      v: 1,
      savedAt: Date.now(),
      contentType: meta.contentType || 'application/octet-stream',
      bytes: buffer.byteLength,
      status: meta.status,
      headers: meta.headers,
    }),
    'utf8',
  );
  const tmpMeta = `${metaPath}.${process.pid}.tmp`;
  await runExclusive(async () => {
    await ensureCapacity(buffer.byteLength + metaBody.byteLength);
    try {
      await fsp.writeFile(tmpBin, buffer);
      await fsp.rename(tmpBin, bin);
      await registerFile(bin, safeNs(namespace), 'binary', buffer.byteLength);
      await fsp.writeFile(tmpMeta, metaBody);
      await fsp.rename(tmpMeta, metaPath);
      await registerFile(metaPath, safeNs(namespace), 'meta', await metaFileSize(metaPath, metaBody.byteLength));
    } catch (error) {
      console.warn('[LongCache] 写入二进制缓存失败:', error instanceof Error ? error.message : error);
      await fsp.unlink(tmpBin).catch(() => undefined);
      await fsp.unlink(tmpMeta).catch(() => undefined);
    }
  });
}

async function metaFileSize(file: string, fallback: number): Promise<number> {
  try {
    const st = await fsp.stat(file);
    return st.size;
  } catch {
    return fallback;
  }
}

export async function deleteCacheEntry(namespace: string, key: string): Promise<void> {
  await runExclusive(async () => {
    await unlinkTracked(textFile(namespace, key));
    await unlinkTracked(binaryFile(namespace, key));
    await unlinkTracked(metaFile(namespace, key));
  });
}

// ---------------------------------------------------------------------------
// 清理与统计
// ---------------------------------------------------------------------------

/** 删除所有超过物理保留上限的条目，返回删除数量 */
export async function cleanExpiredCache(): Promise<{ removed: number }> {
  await loadIndex();
  if (!index) return { removed: 0 };
  let removed = 0;
  const now = Date.now();

  // 逐个主文件检查保存时间（text 的 savedAt 在内容里，binary 的在 meta 里）
  const mainFiles = Array.from(index.entries()).filter(
    ([, info]) => info.kind !== 'meta',
  );
  for (const [file, info] of mainFiles) {
    let savedAt: number | null = null;
    try {
      if (info.kind === 'text') {
        const parsed = JSON.parse(await fsp.readFile(file, 'utf8')) as TextRecord<unknown>;
        savedAt = typeof parsed?.savedAt === 'number' ? parsed.savedAt : null;
      } else {
        const metaPath = `${file.replace(/\.bin$/, '')}.meta.json`;
        const meta = JSON.parse(await fsp.readFile(metaPath, 'utf8')) as MetaRecord;
        savedAt = typeof meta?.savedAt === 'number' ? meta.savedAt : null;
      }
    } catch {
      savedAt = null;
    }
    if (savedAt === null || now - savedAt > RETAIN_MS) {
      await unlinkTracked(file);
      if (info.kind === 'binary') {
        await unlinkTracked(`${file.replace(/\.bin$/, '')}.meta.json`);
      }
      removed += 1;
    }
  }
  if (removed > 0) {
    console.log(`[LongCache] 过期清理删除 ${removed} 个超过 ${RETAIN_MS / DAY} 天的条目`);
  }
  return { removed };
}

/** 容量检查 + LRU 淘汰，供 cron 调用 */
export async function enforceLongCacheLimit(): Promise<{ removed: number }> {
  await loadIndex();
  const removed = await runExclusive(() => ensureCapacity(0));
  return { removed };
}

/** 清空某个命名空间的缓存，返回删除数量 */
export async function clearNamespace(namespace: string): Promise<number> {
  await loadIndex();
  const dir = nsDir(namespace);
  let removed = 0;
  try {
    const names = await fsp.readdir(dir);
    for (const name of names) {
      if (name.endsWith('.tmp')) continue;
      await unlinkTracked(path.join(dir, name));
      removed += 1;
    }
  } catch {
    /* ignore */
  }
  return removed;
}

export interface LongCacheStats {
  root: string;
  ttlDays: number;
  staleDays: number;
  retainDays: number;
  maxBytes: number;
  totalBytes: number;
  usagePercent: number;
  textCount: number;
  binaryCount: number;
  byNamespace: Record<string, number>;
}

export async function getLongCacheStats(): Promise<LongCacheStats> {
  await loadIndex();
  let textCount = 0;
  let binaryCount = 0;
  const byNamespace: Record<string, number> = {};
  if (index) {
    for (const info of index.values()) {
      if (info.kind === 'text') textCount += 1;
      if (info.kind === 'binary') binaryCount += 1;
      if (info.kind !== 'meta') {
        byNamespace[info.ns] = (byNamespace[info.ns] || 0) + 1;
      }
    }
  }
  return {
    root: CACHE_ROOT,
    ttlDays: CACHE_TTL_DAYS,
    staleDays: Math.round(STALE_MS / DAY),
    retainDays: Math.round(RETAIN_MS / DAY),
    maxBytes: MAX_CACHE_BYTES,
    totalBytes,
    usagePercent: MAX_CACHE_BYTES
      ? Math.round((totalBytes / MAX_CACHE_BYTES) * 1000) / 10
      : 0,
    textCount,
    binaryCount,
    byNamespace,
  };
}

// ---------------------------------------------------------------------------
// 定时清理（惰性启动，多实例安全，unref 不阻断退出）
// ---------------------------------------------------------------------------

const CLEAN_INTERVAL = 30 * 60 * 1000;
const timerKey = Symbol.for('__GYTV_LONG_CACHE_CLEAN_TIMER__');

export function ensureCleanupTimer(): void {
  const g = global as unknown as Record<symbol, NodeJS.Timeout | undefined>;
  if (g[timerKey]) return;
  const timer = setInterval(() => {
    void (async () => {
      try {
        await cleanExpiredCache();
        await runExclusive(() => ensureCapacity(0));
      } catch (error) {
        console.warn('[LongCache] 定时清理异常:', error instanceof Error ? error.message : error);
      }
    })();
  }, CLEAN_INTERVAL);
  if (typeof timer.unref === 'function') timer.unref();
  g[timerKey] = timer;
}

// 首次读写即启动定时清理
void ensureCleanupTimer();
