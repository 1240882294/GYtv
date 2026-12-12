/* eslint-disable no-console */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

/**
 * 客户端远程更新（OTA）发布中心
 *
 * 目录结构（默认 /app/data/releases，随容器挂载持久化，重建镜像不丢包）：
 *   releases.json          发布清单（总开关 + 各端最新版本）
 *   gytv-phone-1.1.1.apk   安装包本体
 *
 * 设计要点：
 * - 安装包不放进 public，避免每次发版都重建镜像；管理员页面上传即可生效
 * - 客户端只拿“版本号 + 下载地址 + 更新说明”，是否提示由客户端自行决定
 * - 清单写入使用临时文件 + rename，避免并发读到半截 JSON
 */

export const RELEASE_PLATFORMS = [
  'android-phone',
  'android-tv',
  'harmony-phone',
] as const;

export type ReleasePlatform = (typeof RELEASE_PLATFORMS)[number];

export const PLATFORM_LABELS: Record<ReleasePlatform, string> = {
  'android-phone': '安卓手机端',
  'android-tv': '安卓 TV 端',
  'harmony-phone': '鸿蒙手机端',
};

export interface ReleaseRecord {
  platform: ReleasePlatform;
  versionName: string;
  versionCode: number;
  notes: string[];
  fileName: string;
  size: number;
  sha256: string;
  /** 强制更新：客户端不允许跳过 */
  force: boolean;
  /** 低于该 versionCode 的客户端即使 skip 也会被强制更新（0 表示不限制） */
  minSupportedCode: number;
  publishedAt: string;
}

export interface ReleaseConfig {
  enabled: boolean;
  updatedAt: string;
  releases: Partial<Record<ReleasePlatform, ReleaseRecord>>;
}

export const RELEASE_ROOT =
  process.env.GYTV_RELEASE_DIR || path.join(process.cwd(), 'data', 'releases');

const CONFIG_PATH = path.join(RELEASE_ROOT, 'releases.json');
const MAX_PACKAGE_BYTES = 400 * 1024 * 1024; // 400 MB

const EMPTY_CONFIG: ReleaseConfig = {
  enabled: false,
  updatedAt: '',
  releases: {},
};

export function isReleasePlatform(value: string): value is ReleasePlatform {
  return (RELEASE_PLATFORMS as readonly string[]).includes(value);
}

function normalizeConfig(raw: unknown): ReleaseConfig {
  const data = (raw ?? {}) as Partial<ReleaseConfig>;
  const releases: Partial<Record<ReleasePlatform, ReleaseRecord>> = {};

  for (const platform of RELEASE_PLATFORMS) {
    const item = data.releases?.[platform];
    if (!item || typeof item !== 'object') continue;
    if (!item.fileName || !Number.isFinite(item.versionCode)) continue;
    releases[platform] = {
      platform,
      versionName: String(item.versionName || ''),
      versionCode: Number(item.versionCode) || 0,
      notes: Array.isArray(item.notes)
        ? item.notes.map((n) => String(n)).filter(Boolean)
        : [],
      fileName: String(item.fileName),
      size: Number(item.size) || 0,
      sha256: String(item.sha256 || ''),
      force: Boolean(item.force),
      minSupportedCode: Number(item.minSupportedCode) || 0,
      publishedAt: String(item.publishedAt || ''),
    };
  }

  return {
    enabled: Boolean(data.enabled),
    updatedAt: String(data.updatedAt || ''),
    releases,
  };
}

export async function readReleaseConfig(): Promise<ReleaseConfig> {
  try {
    const text = await fsp.readFile(CONFIG_PATH, 'utf-8');
    return normalizeConfig(JSON.parse(text));
  } catch {
    return { ...EMPTY_CONFIG, releases: {} };
  }
}

async function writeReleaseConfig(config: ReleaseConfig): Promise<void> {
  config.updatedAt = new Date().toISOString();
  await fsp.mkdir(RELEASE_ROOT, { recursive: true });
  const tmp = `${CONFIG_PATH}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(config, null, 2), 'utf-8');
  await fsp.rename(tmp, CONFIG_PATH);
}

export function releaseFilePath(record: Pick<ReleaseRecord, 'fileName'>): string {
  // 只取 basename，杜绝路径穿越
  return path.join(RELEASE_ROOT, path.basename(record.fileName));
}

export async function packageStat(
  record: ReleaseRecord,
): Promise<{ exists: boolean; size: number }> {
  try {
    const stat = await fsp.stat(releaseFilePath(record));
    return { exists: stat.isFile(), size: stat.size };
  } catch {
    return { exists: false, size: 0 };
  }
}

export interface UploadInput {
  platform: ReleasePlatform;
  buffer: Buffer;
  versionName: string;
  versionCode: number;
  notes: string[];
  force: boolean;
  minSupportedCode: number;
  originalName?: string;
}

function safeExt(name: string | undefined, platform: ReleasePlatform): string {
  const ext = path.extname(name || '').toLowerCase();
  if (ext === '.apk' || ext === '.hap') return ext;
  return platform === 'harmony-phone' ? '.hap' : '.apk';
}

export async function saveRelease(input: UploadInput): Promise<ReleaseRecord> {
  if (input.buffer.length === 0) throw new Error('安装包为空');
  if (input.buffer.length > MAX_PACKAGE_BYTES) {
    throw new Error('安装包超过 400 MB 限制');
  }
  if (!Number.isFinite(input.versionCode) || input.versionCode <= 0) {
    throw new Error('版本号（versionCode）必须为正整数');
  }
  if (!input.versionName.trim()) throw new Error('版本名称不能为空');

  const config = await readReleaseConfig();
  const previous = config.releases[input.platform];

  const ext = safeExt(input.originalName, input.platform);
  const fileName = `gytv-${input.platform}-${input.versionCode}${ext}`;
  await fsp.mkdir(RELEASE_ROOT, { recursive: true });
  await fsp.writeFile(releaseFilePath({ fileName }), input.buffer);

  const record: ReleaseRecord = {
    platform: input.platform,
    versionName: input.versionName.trim(),
    versionCode: Math.floor(input.versionCode),
    notes: input.notes,
    fileName,
    size: input.buffer.length,
    sha256: createHash('sha256').update(input.buffer).digest('hex'),
    force: input.force,
    minSupportedCode: Math.max(0, Math.floor(input.minSupportedCode || 0)),
    publishedAt: new Date().toISOString(),
  };

  config.releases[input.platform] = record;
  // 「上传并发布」就该真的对外发布：否则管理员传完包却收不到推送，
  // 客户端只会显示「已是最新版本」，很难看出是总开关没开。
  config.enabled = true;
  await writeReleaseConfig(config);

  // 旧包删除放到清单落盘之后，失败不影响本次发布
  if (previous?.fileName && previous.fileName !== fileName) {
    try {
      await fsp.unlink(releaseFilePath(previous));
    } catch {
      /* 旧文件可能已被清理 */
    }
  }

  return record;
}

export async function setReleaseEnabled(enabled: boolean): Promise<ReleaseConfig> {
  const config = await readReleaseConfig();
  config.enabled = enabled;
  await writeReleaseConfig(config);
  return config;
}

export async function updateReleaseMeta(
  platform: ReleasePlatform,
  patch: Partial<
    Pick<
      ReleaseRecord,
      'versionName' | 'notes' | 'force' | 'minSupportedCode'
    >
  >,
): Promise<ReleaseConfig> {
  const config = await readReleaseConfig();
  const current = config.releases[platform];
  if (!current) throw new Error('该端尚未发布任何版本');

  if (patch.versionName !== undefined) {
    if (!patch.versionName.trim()) throw new Error('版本名称不能为空');
    current.versionName = patch.versionName.trim();
  }
  if (patch.notes !== undefined) current.notes = patch.notes.filter(Boolean);
  if (patch.force !== undefined) current.force = Boolean(patch.force);
  if (patch.minSupportedCode !== undefined) {
    current.minSupportedCode = Math.max(0, Math.floor(patch.minSupportedCode));
  }

  await writeReleaseConfig(config);
  return config;
}

export async function deleteRelease(
  platform: ReleasePlatform,
): Promise<ReleaseConfig> {
  const config = await readReleaseConfig();
  const current = config.releases[platform];
  if (current) {
    delete config.releases[platform];
    await writeReleaseConfig(config);
    try {
      await fsp.unlink(releaseFilePath(current));
    } catch {
      /* 忽略 */
    }
  }
  return config;
}

export function countNotes(raw: string | null | undefined): string[] {
  return String(raw || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 50);
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value.toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
}

/** 供路由判断文件是否可下载时使用 */
export function existsSyncSafe(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}
