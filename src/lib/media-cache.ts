/* eslint-disable no-console */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

/**
 * 豆瓣数据本地持久缓存
 *
 * 目录结构（默认 /app/data/cache/douban，随容器挂载持久化）：
 *   subjects/{subjectId}.json   影片详情元数据
 *   images/{sha1}.{ext}         海报/剧照/头像二进制
 *
 * 设计要点：
 * - 读优先：内存 → 磁盘 → 才回源豆瓣，磁盘命中不发任何外网请求
 * - 元数据 TTL 7 天，过期后仍返回旧数据并在后台刷新（stale-while-revalidate）
 * - 图片按 LRU 长期保留，命中即刷新时间戳
 * - 总容量上限（默认 4 GB），写满后按“最久未使用”自动淘汰旧文件
 * - 所有 IO 失败都降级为“未命中”，绝不阻断页面渲染
 */

const CACHE_ROOT =
  process.env.GYTV_CACHE_DIR ||
  path.join(process.cwd(), 'data', 'cache', 'douban');

export const SUBJECT_DIR = path.join(CACHE_ROOT, 'subjects');
export const IMAGE_DIR = path.join(CACHE_ROOT, 'images');

/** 元数据有效期：7 天 */
export const SUBJECT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * 缓存总容量上限（字节）
 * 默认 4 GB，可用 GYTV_CACHE_MAX_GB 调整（如 2.5）
 */
export const MAX_CACHE_BYTES = (() => {
  const raw = Number(process.env.GYTV_CACHE_MAX_GB);
  const gb = Number.isFinite(raw) && raw > 0 ? raw : 4;
  return Math.floor(gb * 1024 * 1024 * 1024);
})();

/** 淘汰水位：低于上限的 80% 才停止删除，避免每次写入都触发淘汰 */
const EVICT_TARGET_RATIO = 0.8;
/** 命中后多久才刷新 mtime，减少磁盘写入 */
const TOUCH_INTERVAL_MS = 12 * 60 * 60 * 1000;

let dirsReady = false;
let lastMkdirAttempt = 0;

function ensureDirs(): void {
  if (dirsReady) return;
  // 失败后 60 秒内不重复尝试，避免日志刷屏
  const now = Date.now();
  if (lastMkdirAttempt && now - lastMkdirAttempt < 60000) return;
  lastMkdirAttempt = now;
  try {
    fs.mkdirSync(SUBJECT_DIR, { recursive: true });
    fs.mkdirSync(IMAGE_DIR, { recursive: true });
    dirsReady = true;
  } catch (error) {
    console.warn(
      '[MediaCache] 创建缓存目录失败（将降级为不缓存）:',
      error instanceof Error ? error.message : error,
    );
  }
}

function safeSubjectId(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
}

function subjectFile(id: string): string {
  return path.join(SUBJECT_DIR, `${safeSubjectId(id)}.json`);
}

export type SubjectCacheRecord<T = unknown> = {
  savedAt: number;
  data: T;
};

// ---------------------------------------------------------------------------
// 容量索引（LRU）：记录每个文件的大小与最后使用时间
// ---------------------------------------------------------------------------

type Entry = { size: number; mtime: number; kind: 'image' | 'subject' };

let index: Map<string, Entry> | null = null;
let indexLoading: Promise<void> | null = null;
let totalBytes = 0;
/** 串行化写入与淘汰，避免并发下重复删/超限 */
let opQueue: Promise<void> = Promise.resolve();

function runExclusive<T>(task: () => Promise<T>): Promise<T> {
  const result = opQueue.then(task, task);
  opQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

async function loadIndex(): Promise<void> {
  if (index) return;
  if (!indexLoading) {
    indexLoading = (async () => {
      ensureDirs();
      const map = new Map<string, Entry>();
      let sum = 0;
      for (const [dir, kind] of [
        [IMAGE_DIR, 'image'],
        [SUBJECT_DIR, 'subject'],
      ] as const) {
        let names: string[] = [];
        try {
          names = await fsp.readdir(dir);
        } catch {
          continue;
        }
        for (const name of names) {
          if (name.endsWith('.tmp')) continue;
          const full = path.join(dir, name);
          try {
            const st = await fsp.stat(full);
            if (!st.isFile()) continue;
            map.set(full, { size: st.size, mtime: st.mtimeMs, kind });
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

/**
 * 确保再有 incoming 字节空间。不足时按最久未使用顺序删除，
 * 优先淘汰图片（体积大），图片清完仍不够才动元数据。
 */
async function ensureCapacity(incoming: number): Promise<void> {
  await loadIndex();
  if (!index) return;
  if (totalBytes + incoming <= MAX_CACHE_BYTES) return;

  const target = Math.floor(MAX_CACHE_BYTES * EVICT_TARGET_RATIO);
  const images: [string, Entry][] = [];
  const subjects: [string, Entry][] = [];
  for (const item of index.entries()) {
    (item[1].kind === 'image' ? images : subjects).push(item);
  }
  images.sort((a, b) => a[1].mtime - b[1].mtime);
  subjects.sort((a, b) => a[1].mtime - b[1].mtime);

  let removed = 0;
  for (const [file, info] of [...images, ...subjects]) {
    if (totalBytes + incoming <= target) break;
    try {
      await fsp.unlink(file);
      index.delete(file);
      totalBytes -= info.size;
      removed += 1;
    } catch {
      // 文件已不存在或删除失败，从索引剔除避免反复尝试
      index.delete(file);
      totalBytes = Math.max(0, totalBytes - info.size);
    }
  }

  if (removed > 0) {
    console.log(
      `[MediaCache] 缓存超出上限，已淘汰 ${removed} 个最久未使用文件，当前占用 ${formatBytes(
        totalBytes,
      )} / 上限 ${formatBytes(MAX_CACHE_BYTES)}`,
    );
  }
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
  }
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

/** 外部可见的容量检查（cron 定期调用，清理历史超限数据） */
export async function enforceCacheLimit(): Promise<void> {
  await runExclusive(() => ensureCapacity(0));
}

// ---------------------------------------------------------------------------
// 元数据
// ---------------------------------------------------------------------------

/** 读取元数据缓存（不判断过期，由调用方决定是否 stale） */
export async function readSubjectCache<T = unknown>(
  subjectId: string,
): Promise<SubjectCacheRecord<T> | null> {
  ensureDirs();
  const file = subjectFile(subjectId);
  try {
    const raw = await fsp.readFile(file, 'utf8');
    const parsed = JSON.parse(raw) as SubjectCacheRecord<T>;
    if (!parsed || typeof parsed.savedAt !== 'number' || !parsed.data) {
      return null;
    }
    touch(file).catch(() => undefined);
    return parsed;
  } catch {
    return null;
  }
}

/** 更新使用时间，作为 LRU 依据；间隔不足则跳过，减少写盘 */
async function touch(file: string): Promise<void> {
  try {
    const st = await fsp.stat(file);
    if (Date.now() - st.mtimeMs < TOUCH_INTERVAL_MS) return;
    await fsp.utimes(file, new Date(), new Date());
    const cached = index?.get(file);
    if (cached) cached.mtime = Date.now();
  } catch {
    /* ignore */
  }
}

/** 写入元数据缓存 */
export async function writeSubjectCache(
  subjectId: string,
  data: unknown,
): Promise<void> {
  ensureDirs();
  const payload: SubjectCacheRecord = { savedAt: Date.now(), data };
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const file = subjectFile(subjectId);
  const tmp = `${file}.${process.pid}.tmp`;
  await runExclusive(async () => {
    await ensureCapacity(body.byteLength);
    try {
      await fsp.writeFile(tmp, body);
      await fsp.rename(tmp, file);
      if (index) {
        const prev = index.get(file);
        if (prev) totalBytes -= prev.size;
        index.set(file, {
          size: body.byteLength,
          mtime: Date.now(),
          kind: 'subject',
        });
        totalBytes += body.byteLength;
      }
    } catch (error) {
      console.warn('[MediaCache] 写入元数据缓存失败:', subjectId, error);
      try {
        await fsp.unlink(tmp);
      } catch {
        /* ignore */
      }
    }
  });
}

/** 是否已过期（超过 7 天） */
export function isSubjectStale(savedAt: number): boolean {
  return Date.now() - savedAt >= SUBJECT_TTL_MS;
}

/** 列出所有已缓存的条目及保存时间 */
export async function listCachedSubjects(): Promise<
  { id: string; savedAt: number }[]
> {
  ensureDirs();
  try {
    const files = await fsp.readdir(SUBJECT_DIR);
    const result: { id: string; savedAt: number }[] = [];
    for (const name of files) {
      if (!name.endsWith('.json')) continue;
      const id = name.slice(0, -5);
      try {
        const raw = await fsp.readFile(path.join(SUBJECT_DIR, name), 'utf8');
        const parsed = JSON.parse(raw) as SubjectCacheRecord;
        if (typeof parsed?.savedAt === 'number') {
          result.push({ id, savedAt: parsed.savedAt });
        }
      } catch {
        /* 跳过损坏文件 */
      }
    }
    return result;
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// 图片
// ---------------------------------------------------------------------------

export function imageCacheKey(url: string): string {
  return createHash('sha1').update(url).digest('hex');
}

type ImageType = { ext: string; mime: string };

/** 通过文件头判断图片类型，避免依赖上游 content-type */
export function detectImageType(buf: Uint8Array): ImageType | null {
  if (buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: 'jpg', mime: 'image/jpeg' };
  }
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    return { ext: 'png', mime: 'image/png' };
  }
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) {
    return { ext: 'gif', mime: 'image/gif' };
  }
  // RIFF....WEBP
  if (
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return { ext: 'webp', mime: 'image/webp' };
  }
  return null;
}

function findImageFile(key: string): string | null {
  ensureDirs();
  const exts = ['jpg', 'png', 'gif', 'webp'];
  for (const ext of exts) {
    const file = path.join(IMAGE_DIR, `${key}.${ext}`);
    try {
      if (fs.existsSync(file)) return file;
    } catch {
      /* ignore */
    }
  }
  return null;
}

export async function readImageCache(
  key: string,
): Promise<{ buffer: Buffer; mime: string } | null> {
  const file = findImageFile(key);
  if (!file) return null;
  try {
    const buffer = await fsp.readFile(file);
    const type = detectImageType(buffer);
    touch(file).catch(() => undefined);
    return { buffer, mime: type?.mime || 'image/jpeg' };
  } catch {
    return null;
  }
}

export async function writeImageCache(
  key: string,
  buffer: Uint8Array,
): Promise<void> {
  ensureDirs();
  const type = detectImageType(buffer);
  if (!type) return;
  const file = path.join(IMAGE_DIR, `${key}.${type.ext}`);
  const tmp = `${file}.${process.pid}.tmp`;
  await runExclusive(async () => {
    await ensureCapacity(buffer.byteLength);
    try {
      await fsp.writeFile(tmp, buffer);
      await fsp.rename(tmp, file);
      if (index) {
        const prev = index.get(file);
        if (prev) totalBytes -= prev.size;
        index.set(file, {
          size: buffer.byteLength,
          mtime: Date.now(),
          kind: 'image',
        });
        totalBytes += buffer.byteLength;
      }
    } catch (error) {
      console.warn('[MediaCache] 写入图片缓存失败:', key, error);
      try {
        await fsp.unlink(tmp);
      } catch {
        /* ignore */
      }
    }
  });
}

/** 缓存占用统计 */
export async function getCacheStats(): Promise<{
  subjectCount: number;
  imageCount: number;
  imageBytes: number;
  totalBytes: number;
  limitBytes: number;
  usagePercent: number;
  root: string;
}> {
  ensureDirs();
  let subjectCount = 0;
  let imageCount = 0;
  let imageBytes = 0;
  let total = 0;
  try {
    subjectCount = (await fsp.readdir(SUBJECT_DIR)).filter((f) =>
      f.endsWith('.json'),
    ).length;
  } catch {
    /* ignore */
  }
  try {
    const files = await fsp.readdir(IMAGE_DIR);
    for (const name of files) {
      if (name.endsWith('.tmp')) continue;
      try {
        const st = await fsp.stat(path.join(IMAGE_DIR, name));
        if (st.isFile()) {
          imageCount += 1;
          imageBytes += st.size;
        }
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
  try {
    const names = await fsp.readdir(SUBJECT_DIR);
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      try {
        total += (await fsp.stat(path.join(SUBJECT_DIR, name))).size;
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
  total += imageBytes;

  return {
    subjectCount,
    imageCount,
    imageBytes,
    totalBytes: total,
    limitBytes: MAX_CACHE_BYTES,
    usagePercent: MAX_CACHE_BYTES
      ? Math.round((total / MAX_CACHE_BYTES) * 1000) / 10
      : 0,
    root: CACHE_ROOT,
  };
}
