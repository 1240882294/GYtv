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

/**
 * 三端完全独立的版本规则：prefix + 码段双重隔离。
 *
 * - 版本名前缀：手机 P / TV T / 鸿蒙 H，即使数字相同也能一眼区分
 * - versionCode 码段：2xxx / 3xxx / 4xxx 互不重叠，物理上不可能撞号
 * - GitHub tag：phone-v* / tv-v* / harmony-v*，每端一个独立 Release
 *
 * 这是「从根源上杜绝版本号一样」的强制约定：管理后台上传时按码段校验，
 * 传错平台或写成别端的码段会被直接拦下。
 */
export const PLATFORM_VERSION_RULES: Record<
  ReleasePlatform,
  {
    prefix: string;
    codeRange: [number, number];
    tagPrefix: string;
    ext: '.apk' | '.hap';
  }
> = {
  'android-phone': {
    prefix: 'P',
    codeRange: [2000, 2999],
    tagPrefix: 'phone',
    ext: '.apk',
  },
  'android-tv': {
    prefix: 'T',
    codeRange: [3000, 3999],
    tagPrefix: 'tv',
    ext: '.apk',
  },
  'harmony-phone': {
    prefix: 'H',
    codeRange: [4000, 4999],
    tagPrefix: 'harmony',
    ext: '.hap',
  },
};

export function versionCodeInPlatformRange(
  platform: ReleasePlatform,
  code: number,
): boolean {
  const [min, max] = PLATFORM_VERSION_RULES[platform].codeRange;
  return Number.isInteger(code) && code >= min && code <= max;
}

export interface ReleaseRecord {
  platform: ReleasePlatform;
  versionName: string;
  versionCode: number;
  notes: string[];
  fileName: string;
  size: number;
  sha256: string;
  /** 该端独立的推送开关：false 时只影响本端，其他端照常推送 */
  enabled: boolean;
  /** 强制更新：客户端不允许跳过 */
  force: boolean;
  /** 低于该 versionCode 的客户端即使 skip 也会被强制更新（0 表示不限制） */
  minSupportedCode: number;
  publishedAt: string;
}

export interface ReleaseConfig {
  /**
   * @deprecated 全局开关已被每端 ReleaseRecord.enabled 取代。
   * 仅为兼容旧清单保留；读取时会迁移到各端，写入后不再作为推送依据。
   */
  enabled?: boolean;
  updatedAt: string;
  releases: Partial<Record<ReleasePlatform, ReleaseRecord>>;
}

export const RELEASE_ROOT =
  process.env.GYTV_RELEASE_DIR || path.join(process.cwd(), 'data', 'releases');

const CONFIG_PATH = path.join(RELEASE_ROOT, 'releases.json');
const MAX_PACKAGE_BYTES = 400 * 1024 * 1024; // 400 MB

const EMPTY_CONFIG: ReleaseConfig = {
  updatedAt: '',
  releases: {},
};

export function isReleasePlatform(value: string): value is ReleasePlatform {
  return (RELEASE_PLATFORMS as readonly string[]).includes(value);
}

function normalizeConfig(raw: unknown): ReleaseConfig {
  const data = (raw ?? {}) as Partial<ReleaseConfig>;
  const releases: Partial<Record<ReleasePlatform, ReleaseRecord>> = {};
  // 旧清单只有一个全局 enabled。迁移时用它作为「未标注单端开关」的兜底，
  // 这样从旧版本升级上来，各端推送状态保持原样，不会突然全开或全关。
  const legacyEnabled = data.enabled !== false;

  for (const platform of RELEASE_PLATFORMS) {
    const item = data.releases?.[platform];
    if (!item || typeof item !== 'object') continue;
    if (!item.fileName || !Number.isFinite(item.versionCode)) continue;
    const record = item as Partial<ReleaseRecord> & { enabled?: boolean };
    releases[platform] = {
      platform,
      versionName: String(record.versionName || ''),
      versionCode: Number(record.versionCode) || 0,
      notes: Array.isArray(record.notes)
        ? record.notes.map((n) => String(n)).filter(Boolean)
        : [],
      fileName: String(record.fileName),
      size: Number(record.size) || 0,
      sha256: String(record.sha256 || ''),
      // 新清单用单端 enabled；旧清单没有该字段时继承全局开关
      enabled:
        typeof record.enabled === 'boolean' ? record.enabled : legacyEnabled,
      force: Boolean(record.force),
      minSupportedCode: Number(record.minSupportedCode) || 0,
      publishedAt: String(record.publishedAt || ''),
    };
  }

  return {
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

export async function saveRelease(
  input: UploadInput,
  options?: { enabled?: boolean; skipVersionGuard?: boolean },
): Promise<ReleaseRecord> {
  if (input.buffer.length === 0) throw new Error('安装包为空');
  if (input.buffer.length > MAX_PACKAGE_BYTES) {
    throw new Error('安装包超过 400 MB 限制');
  }
  if (!Number.isFinite(input.versionCode) || input.versionCode <= 0) {
    throw new Error('版本号（versionCode）必须为正整数');
  }
  if (!input.versionName.trim()) throw new Error('版本名称不能为空');

  // 码段守卫：三端各自用 2xxx/3xxx/4xxx，从源头杜绝版本号相同/传错平台。
  // GitHub 自动同步走 skipVersionGuard（老 Release 可能是旧码段），但管理后台手动上传强制校验。
  if (!options?.skipVersionGuard && !versionCodeInPlatformRange(input.platform, input.versionCode)) {
    const rule = PLATFORM_VERSION_RULES[input.platform];
    throw new Error(
      `versionCode ${input.versionCode} 不属于「${PLATFORM_LABELS[input.platform]}」` +
        `的专属码段 ${rule.codeRange[0]}–${rule.codeRange[1]}，` +
        `请用 ${rule.prefix} 开头的版本名（如 ${rule.prefix}1.0.0）并填写该段内的 versionCode。` +
        `这样三端版本号物理上不可能相同。`,
    );
  }
  // 版本名前缀守卫：手机 P / TV T / 鸿蒙 H
  if (!options?.skipVersionGuard) {
    const rule = PLATFORM_VERSION_RULES[input.platform];
    if (!input.versionName.trim().toUpperCase().startsWith(rule.prefix)) {
      throw new Error(
        `版本名「${input.versionName}」应以 ${rule.prefix} 开头（如 ${rule.prefix}1.0.0），` +
          `这是「${PLATFORM_LABELS[input.platform]}」的专属前缀，用于和其他端区分。`,
      );
    }
  }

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
    // 上传后该端独立开启推送；不影响其他任何端的开关状态
    enabled: options?.enabled !== false,
    force: input.force,
    minSupportedCode: Math.max(0, Math.floor(input.minSupportedCode || 0)),
    publishedAt: new Date().toISOString(),
  };

  config.releases[input.platform] = record;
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

/**
 * 只切换某一个端的推送开关，其他端完全不受影响。
 * 该端尚未发布包时无需开关（没包本来就不推送），此时静默返回。
 */
export async function setReleaseEnabled(
  platform: ReleasePlatform,
  enabled: boolean,
): Promise<ReleaseConfig> {
  const config = await readReleaseConfig();
  const record = config.releases[platform];
  if (record) record.enabled = enabled;
  await writeReleaseConfig(config);
  return config;
}

/** 读取某端推送开关；没记录/没配置时默认开启（有包就推） */
export function platformPushEnabled(
  config: ReleaseConfig,
  platform: ReleasePlatform,
): boolean {
  return config.releases[platform]?.enabled ?? true;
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
