/* eslint-disable no-console */
/**
 * 运维支撑模块（Web 瘦身后的服务器管理核心）：
 *  - 系统运行日志落盘 + 读取/过滤/清空
 *  - 各功能接口开关（存 JSON，默认全开，关闭后对应接口返回提示）
 *
 * 数据放 data/ops/，随容器挂载持久化，重建镜像不丢。
 * 仅 nodejs runtime 使用。
 */
import { promises as fsp } from 'fs';
import path from 'path';

const OPS_DIR = path.join(process.cwd(), 'data', 'ops');
const LOG_FILE = path.join(OPS_DIR, 'server.log');
const TOGGLE_FILE = path.join(OPS_DIR, 'api-toggles.json');
const MAX_LOG_BYTES = 512 * 1024; // 单文件上限 512KB，超出裁剪最旧部分

export type LogLevel = 'INFO' | 'WARN' | 'ERROR' | 'DEBUG';

export interface LogEntry {
  time: string;
  level: LogLevel;
  scope: string;
  message: string;
}

/**
 * 受控功能接口（对应可开关的能力）。
 * 仅列出可安全开关的内容类接口。视频代理、观看记录、收藏、下载属于三端 App
 * 强依赖的基础服务，不纳入可开关范围，避免误关导致全端无法播放/更新。
 */
export const API_FEATURES = {
  search: '搜索',
  detail: '详情解析',
  lines: '线路聚合',
  douban: '豆瓣数据',
} as const;

export type ApiFeature = keyof typeof API_FEATURES;

const DEFAULT_TOGGLES: Record<ApiFeature, boolean> = {
  search: true,
  detail: true,
  lines: true,
  douban: true,
};

async function ensureDir() {
  await fsp.mkdir(OPS_DIR, { recursive: true });
}

// ---------- 日志 ----------

/** 写一条运行日志（同步落盘，fire-and-forget，不影响主流程） */
export function logLine(level: LogLevel, scope: string, message: string): void {
  const entry: LogEntry = {
    time: new Date().toISOString(),
    level,
    scope,
    message: String(message).slice(0, 1000),
  };
  const line = JSON.stringify(entry) + '\n';
  void (async () => {
    try {
      await ensureDir();
      await fsp.appendFile(LOG_FILE, line, 'utf8');
      // 超过上限时裁剪：保留后半段，并从整行开始
      const stat = await fsp.stat(LOG_FILE);
      if (stat.size > MAX_LOG_BYTES) {
        const buf = await fsp.readFile(LOG_FILE);
        const keep = buf.subarray(buf.length - Math.floor(MAX_LOG_BYTES * 0.8));
        const nl = keep.indexOf(0x0a);
        const trimmed = nl >= 0 ? keep.subarray(nl + 1) : keep;
        await fsp.writeFile(LOG_FILE, trimmed);
      }
    } catch {
      // 日志失败绝不影响业务
    }
  })();
}

/** 读取日志，支持按级别过滤与条数上限 */
export async function readLogs(options?: {
  level?: LogLevel | 'ALL';
  limit?: number;
}): Promise<{ entries: LogEntry[]; total: number; sizeBytes: number }> {
  const level = options?.level || 'ALL';
  const limit = Math.max(1, Math.min(options?.limit || 200, 1000));
  try {
    await ensureDir();
    const text = await fsp.readFile(LOG_FILE, 'utf8');
    const all: LogEntry[] = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line) as LogEntry;
        if (e && e.time && e.level) all.push(e);
      } catch {
        // 跳过坏行
      }
    }
    const filtered =
      level === 'ALL' ? all : all.filter((e) => e.level === level);
    return {
      entries: filtered.slice(-limit).reverse(), // 最新在前
      total: filtered.length,
      sizeBytes: Buffer.byteLength(text, 'utf8'),
    };
  } catch {
    return { entries: [], total: 0, sizeBytes: 0 };
  }
}

/** 清空日志 */
export async function clearLogs(): Promise<void> {
  try {
    await ensureDir();
    await fsp.writeFile(LOG_FILE, '', 'utf8');
  } catch (e) {
    console.error('清空日志失败', e);
  }
}

// ---------- 接口开关 ----------

async function readToggles(): Promise<Record<ApiFeature, boolean>> {
  try {
    const text = await fsp.readFile(TOGGLE_FILE, 'utf8');
    const obj = JSON.parse(text) as Partial<Record<ApiFeature, boolean>>;
    const result = { ...DEFAULT_TOGGLES };
    for (const key of Object.keys(DEFAULT_TOGGLES) as ApiFeature[]) {
      if (typeof obj[key] === 'boolean') result[key] = obj[key]!;
    }
    return result;
  } catch {
    return { ...DEFAULT_TOGGLES };
  }
}

/** 进程内缓存开关，避免每个请求都读文件 */
let toggleCache: Record<ApiFeature, boolean> | null = null;

export async function getToggles(): Promise<Record<ApiFeature, boolean>> {
  if (!toggleCache) toggleCache = await readToggles();
  return toggleCache;
}

export function getTogglesSync(): Record<ApiFeature, boolean> {
  return toggleCache ?? { ...DEFAULT_TOGGLES };
}

/** 判断某功能是否开启（同步读缓存，供路由入口调用） */
export function isApiEnabled(feature: ApiFeature): boolean {
  return getTogglesSync()[feature] !== false;
}

/** 更新开关 */
export async function setToggles(
  patch: Partial<Record<ApiFeature, boolean>>,
): Promise<Record<ApiFeature, boolean>> {
  const current = await getToggles();
  const next = { ...current };
  for (const key of Object.keys(patch) as ApiFeature[]) {
    if (typeof patch[key] === 'boolean') next[key] = patch[key]!;
  }
  await ensureDir();
  await fsp.writeFile(TOGGLE_FILE, JSON.stringify(next, null, 2), 'utf8');
  toggleCache = next;
  logLine('INFO', 'ops', `接口开关已更新: ${JSON.stringify(patch)}`);
  return next;
}
