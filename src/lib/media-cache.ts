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
 * - 元数据 TTL 7 天，过期后仍返回旧数据并在后台刷新（stale-while-revalidate）
 * - 图片永久缓存（海报 URL 变更极少），命中即不发起外网请求
 * - 所有 IO 失败都降级为“未命中”，绝不阻断页面渲染
 */

const CACHE_ROOT =
  process.env.GYTV_CACHE_DIR ||
  path.join(process.cwd(), 'data', 'cache', 'douban');

export const SUBJECT_DIR = path.join(CACHE_ROOT, 'subjects');
export const IMAGE_DIR = path.join(CACHE_ROOT, 'images');

/** 元数据有效期：7 天 */
export const SUBJECT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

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
    return parsed;
  } catch {
    return null;
  }
}

/** 写入元数据缓存 */
export async function writeSubjectCache(
  subjectId: string,
  data: unknown,
): Promise<void> {
  ensureDirs();
  const file = subjectFile(subjectId);
  const tmp = `${file}.${process.pid}.tmp`;
  const payload: SubjectCacheRecord = { savedAt: Date.now(), data };
  try {
    await fsp.writeFile(tmp, JSON.stringify(payload), 'utf8');
    await fsp.rename(tmp, file);
  } catch (error) {
    console.warn('[MediaCache] 写入元数据缓存失败:', subjectId, error);
    try {
      await fsp.unlink(tmp);
    } catch {
      /* ignore */
    }
  }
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
// 图片缓存
// ---------------------------------------------------------------------------

export function imageCacheKey(url: string): string {
  return createHash('sha1').update(url).digest('hex');
}

/** 图片缓存上限（文件数），约 3~6 GB，防止磁盘被刷满 */
const MAX_IMAGE_FILES = 30000;
let imageCountCache: number | null = null;
let capacityWarned = false;

async function ensureImageCount(): Promise<number> {
  if (imageCountCache !== null) return imageCountCache;
  try {
    const files = await fsp.readdir(IMAGE_DIR);
    imageCountCache = files.filter((f) => !f.endsWith('.tmp')).length;
  } catch {
    imageCountCache = 0;
  }
  return imageCountCache;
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

  // 容量保护：图片目录文件数超过上限后不再写入，避免被恶意刷爆磁盘
  const count = await ensureImageCount();
  if (count >= MAX_IMAGE_FILES) {
    if (!capacityWarned) {
      capacityWarned = true;
      console.warn(
        `[MediaCache] 图片缓存已达上限 ${MAX_IMAGE_FILES} 个文件，停止写入新图片`,
      );
    }
    return;
  }

  const type = detectImageType(buffer);
  if (!type) return;
  const file = path.join(IMAGE_DIR, `${key}.${type.ext}`);
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    await fsp.writeFile(tmp, buffer);
    await fsp.rename(tmp, file);
    imageCountCache = count + 1;
  } catch (error) {
    console.warn('[MediaCache] 写入图片缓存失败:', key, error);
    try {
      await fsp.unlink(tmp);
    } catch {
      /* ignore */
    }
  }
}

/** 缓存占用统计 */
export async function getCacheStats(): Promise<{
  subjectCount: number;
  imageCount: number;
  imageBytes: number;
  root: string;
}> {
  ensureDirs();
  let subjectCount = 0;
  let imageCount = 0;
  let imageBytes = 0;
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
  return { subjectCount, imageCount, imageBytes, root: CACHE_ROOT };
}
