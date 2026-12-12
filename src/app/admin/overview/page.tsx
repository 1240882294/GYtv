/* eslint-disable @typescript-eslint/no-explicit-any */
'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';

interface LogEntry {
  time: string;
  level: string;
  scope: string;
  message: string;
}

interface OverviewData {
  overview: {
    version: string;
    uptimeSeconds: number;
    nodeVersion: string;
    platform: string;
    storageType: string;
    sourceCount: number;
    enabledSourceCount: number;
    userCount: number;
    adminCount: number;
    publicMode: boolean;
  };
  features: Record<string, string>;
  toggles: Record<string, boolean>;
  logs: { entries: LogEntry[]; total: number; sizeBytes: number };
  cache: {
    ttlDays: number;
    staleDays: number;
    retainDays: number;
    textCount: number;
    binaryCount: number;
    totalMB: number;
    maxMB: number;
    usagePercent: number;
    byNamespace: Record<string, number>;
  };
}

const LEVEL_COLOR: Record<string, string> = {
  ERROR: 'text-red-600 dark:text-red-400',
  WARN: 'text-amber-600 dark:text-amber-400',
  INFO: 'text-emerald-600 dark:text-emerald-400',
  DEBUG: 'text-gray-500',
};

function fmtUptime(sec: number) {
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return `${d ? d + '天' : ''}${h}小时${m}分`;
}

export default function OverviewPage() {
  const [data, setData] = useState<OverviewData | null>(null);
  const [error, setError] = useState('');
  const [level, setLevel] = useState('ALL');
  const [busy, setBusy] = useState('');

  const load = useCallback(async (lv = level) => {
    setError('');
    try {
      const res = await fetch(`/api/admin/ops?level=${lv}&limit=200`, {
        cache: 'no-store',
      });
      const json = await res.json();
      if (!res.ok || !json.success) throw new Error(json.error || '加载失败');
      setData(json);
    } catch (e: any) {
      setError(e.message || '加载失败');
    }
  }, [level]);

  useEffect(() => {
    void load(level);
  }, [load, level]);

  const toggle = async (feature: string, value: boolean) => {
    setBusy(feature);
    try {
      const res = await fetch('/api/admin/ops', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ toggles: { [feature]: value } }),
      });
      const json = await res.json();
      if (!json.success) throw new Error(json.error || '保存失败');
      await load();
    } catch (e: any) {
      setError(e.message || '保存失败');
    } finally {
      setBusy('');
    }
  };

  const clearLogs = async () => {
    if (!confirm('确定清空所有系统日志？此操作不可恢复。')) return;
    setBusy('logs');
    try {
      const res = await fetch('/api/admin/ops?what=logs', { method: 'DELETE' });
      const json = await res.json();
      if (!json.success) throw new Error(json.error || '清空失败');
      await load();
    } catch (e: any) {
      setError(e.message || '清空失败');
    } finally {
      setBusy('');
    }
  };

  const trimCache = async () => {
    if (!confirm('确定清理缓存？将按 LRU 淘汰超出容量的最旧缓存。')) return;
    setBusy('cache');
    try {
      const res = await fetch('/api/admin/ops?what=cache', { method: 'DELETE' });
      const json = await res.json();
      if (!json.success) throw new Error(json.error || '清理失败');
      await load();
    } catch (e: any) {
      setError(e.message || '清理失败');
    } finally {
      setBusy('');
    }
  };

  const o = data?.overview;

  return (
    <div className='mx-auto max-w-5xl p-4 sm:p-6'>
      <div className='mb-6 flex items-center justify-between'>
        <div>
          <h1 className='text-2xl font-bold'>服务器总览</h1>
          <p className='mt-1 text-sm text-gray-500 dark:text-gray-400'>
            Web 端已瘦身为纯管理后台 · 视频播放由三端 App 使用服务端接口
          </p>
        </div>
        <div className='flex gap-2'>
          <Link
            href='/admin'
            className='rounded-lg bg-gray-200 px-3 py-2 text-sm font-medium dark:bg-gray-700'
          >
            配置管理
          </Link>
          <Link
            href='/admin/app-release'
            className='rounded-lg bg-gray-200 px-3 py-2 text-sm font-medium dark:bg-gray-700'
          >
            客户端发布
          </Link>
        </div>
      </div>

      {error && (
        <div className='mb-4 rounded-lg bg-red-50 p-3 text-sm text-red-700 dark:bg-red-900/30 dark:text-red-300'>
          {error}
        </div>
      )}

      {!data ? (
        <div className='rounded-2xl border border-gray-200 p-10 text-center text-gray-500 dark:border-gray-800'>
          加载中…
        </div>
      ) : (
        <>
          {/* 状态卡 */}
          <div className='grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4'>
            <StatCard label='服务端版本' value={`v${o!.version}`} />
            <StatCard label='运行时间' value={fmtUptime(o!.uptimeSeconds)} />
            <StatCard
              label='线路（启用/总数）'
              value={`${o!.enabledSourceCount} / ${o!.sourceCount}`}
              href='/admin'
            />
            <StatCard
              label='用户（管理/总数）'
              value={`${o!.adminCount} / ${o!.userCount}`}
              href='/admin'
            />
            <StatCard label='存储模式' value={o!.storageType} />
            <StatCard label='Node / 平台' value={`${o!.nodeVersion} · ${o!.platform}`} />
            <StatCard label='公开模式' value={o!.publicMode ? '开启' : '关闭'} />
            <StatCard
              label='日志大小'
              value={`${(data.logs.sizeBytes / 1024).toFixed(1)} KB`}
            />
          </div>

          {/* 长久缓存 */}
          <section className='mt-6 rounded-2xl border border-gray-200 bg-white p-5 dark:border-gray-800 dark:bg-gray-900'>
            <div className='mb-4 flex flex-wrap items-center justify-between gap-2'>
              <div>
                <h2 className='text-lg font-semibold'>长久缓存</h2>
                <p className='mt-1 text-xs text-gray-500 dark:text-gray-400'>
                  三级缓存（内存 + Redis + 磁盘）。数据有效期 {data.cache.ttlDays} 天，
                  超期自动清除，容量超限自动淘汰最旧缓存；过期期间先返回旧数据并后台刷新。
                </p>
              </div>
              <button
                onClick={trimCache}
                disabled={busy === 'cache'}
                className='rounded-lg bg-amber-600 px-3 py-2 text-sm font-medium text-white disabled:opacity-50'
              >
                {busy === 'cache' ? '清理中…' : '按 LRU 清理'}
              </button>
            </div>
            <div className='grid grid-cols-2 gap-3 sm:grid-cols-4'>
              <StatCard label='缓存条目' value={`${data.cache.textCount + data.cache.binaryCount}`} />
              <StatCard label='接口/分片' value={`${data.cache.textCount} / ${data.cache.binaryCount}`} />
              <StatCard label='占用' value={`${data.cache.totalMB} / ${data.cache.maxMB} MB`} />
              <StatCard label='容量占用' value={`${data.cache.usagePercent}%`} />
            </div>
          </section>

          {/* 接口开关 */}
          <section className='mt-6 rounded-2xl border border-gray-200 bg-white p-5 dark:border-gray-800 dark:bg-gray-900'>
            <h2 className='mb-1 text-lg font-semibold'>功能接口开关</h2>
            <p className='mb-4 text-xs text-gray-500 dark:text-gray-400'>
              关闭后对应接口返回「已被管理员关闭」。视频代理、观看记录、收藏、安装包下载属于三端
              App 依赖的基础服务，不在此列，始终开启。
            </p>
            <div className='space-y-2'>
              {Object.entries(data.features).map(([key, label]) => {
                const on = data.toggles[key] !== false;
                return (
                  <div
                    key={key}
                    className='flex items-center justify-between rounded-lg bg-gray-50 px-4 py-3 dark:bg-gray-800/50'
                  >
                    <div>
                      <div className='font-medium'>{label}</div>
                      <div className='font-mono text-xs text-gray-400'>/api/{key}</div>
                    </div>
                    <button
                      disabled={busy === key}
                      onClick={() => toggle(key, !on)}
                      className={`relative h-7 w-14 rounded-full transition ${
                        on ? 'bg-green-600' : 'bg-gray-300 dark:bg-gray-600'
                      } ${busy === key ? 'opacity-50' : ''}`}
                      aria-label={`切换${label}`}
                    >
                      <span
                        className={`absolute top-1 h-5 w-5 rounded-full bg-white shadow transition-all ${
                          on ? 'left-8' : 'left-1'
                        }`}
                      />
                    </button>
                  </div>
                );
              })}
            </div>
          </section>

          {/* 系统日志 */}
          <section className='mt-6 rounded-2xl border border-gray-200 bg-white p-5 dark:border-gray-800 dark:bg-gray-900'>
            <div className='mb-4 flex flex-wrap items-center justify-between gap-2'>
              <h2 className='text-lg font-semibold'>
                系统日志
                <span className='ml-2 text-xs font-normal text-gray-400'>
                  {data.logs.total} 条
                </span>
              </h2>
              <div className='flex items-center gap-2'>
                <select
                  value={level}
                  onChange={(e) => setLevel(e.target.value)}
                  className='rounded-lg border border-gray-300 bg-transparent px-2 py-1 text-sm dark:border-gray-600'
                >
                  <option value='ALL'>全部</option>
                  <option value='INFO'>INFO</option>
                  <option value='WARN'>WARN</option>
                  <option value='ERROR'>ERROR</option>
                  <option value='DEBUG'>DEBUG</option>
                </select>
                <button
                  onClick={() => void load()}
                  className='rounded-lg bg-gray-200 px-3 py-1 text-sm dark:bg-gray-700'
                >
                  刷新
                </button>
                <button
                  onClick={clearLogs}
                  disabled={busy === 'logs'}
                  className='rounded-lg bg-red-600 px-3 py-1 text-sm text-white disabled:opacity-50'
                >
                  清空
                </button>
              </div>
            </div>
            <div className='max-h-96 overflow-auto rounded-lg bg-gray-950 p-3 font-mono text-xs'>
              {data.logs.entries.length === 0 ? (
                <div className='text-gray-500'>暂无日志</div>
              ) : (
                data.logs.entries.map((e, i) => (
                  <div key={i} className='leading-relaxed'>
                    <span className='text-gray-500'>{e.time}</span>{' '}
                    <span className={LEVEL_COLOR[e.level] || ''}>[{e.level}]</span>{' '}
                    <span className='text-sky-400'>{e.scope}</span>{' '}
                    <span className='text-gray-300'>{e.message}</span>
                  </div>
                ))
              )}
            </div>
          </section>
        </>
      )}
    </div>
  );
}

function StatCard({
  label,
  value,
  href,
}: {
  label: string;
  value: string;
  href?: string;
}) {
  const inner = (
    <div className='rounded-xl border border-gray-200 bg-white p-4 dark:border-gray-800 dark:bg-gray-900'>
      <div className='text-xs text-gray-500 dark:text-gray-400'>{label}</div>
      <div className='mt-1 truncate text-lg font-semibold'>{value}</div>
    </div>
  );
  return href ? (
    <Link href={href} className='block hover:opacity-80'>
      {inner}
    </Link>
  ) : (
    inner
  );
}
