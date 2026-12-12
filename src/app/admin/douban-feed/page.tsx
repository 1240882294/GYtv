/* eslint-disable no-console */
'use client';

import {
  ArrowLeft,
  CalendarClock,
  CheckCircle2,
  Database,
  RefreshCw,
} from 'lucide-react';
import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';

interface ChannelStatus {
  channel: string;
  label: string;
  count: number;
  fetchedAt: string | null;
  expiresAt: string | null;
  expired: boolean;
}

interface RefreshItem {
  channel: string;
  label: string;
  count: number;
  ok: boolean;
  error?: string;
  durationMs: number;
}

function fmtTime(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function daysLeft(iso: string | null): string {
  if (!iso) return '';
  const left = Date.parse(iso) - Date.now();
  if (!Number.isFinite(left)) return '';
  if (left <= 0) return '已过期';
  return `剩 ${Math.ceil(left / 86400000)} 天`;
}

export default function DoubanFeedPage() {
  const [channels, setChannels] = useState<ChannelStatus[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(
    null,
  );

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/admin/douban/feed', { cache: 'no-store' });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      setChannels(data.channels || []);
    } catch (e) {
      setMsg({ type: 'err', text: (e as Error).message });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const refresh = async (channel?: string) => {
    const key = channel || 'all';
    setBusy(key);
    setMsg(null);
    try {
      const res = await fetch('/api/admin/douban/feed', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(channel ? { channels: [channel] } : {}),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      const items: RefreshItem[] = data.results || [];
      const failed = items.filter((i) => !i.ok);
      const summary = items
        .map((i) => `${i.label} ${i.ok ? i.count + ' 条' : '失败'}`)
        .join('，');
      setMsg({
        type: failed.length ? 'err' : 'ok',
        text: failed.length
          ? `部分频道失败：${summary}`
          : `拉取完成：${summary}`,
      });
      await load();
    } catch (e) {
      setMsg({ type: 'err', text: (e as Error).message });
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className='min-h-screen bg-gray-50 text-gray-900 dark:bg-gray-950 dark:text-gray-100'>
      <div className='mx-auto max-w-4xl px-4 py-8 sm:px-6'>
        <div className='mb-6 flex items-center gap-3'>
          <Link
            href='/admin'
            className='rounded-lg p-2 text-gray-500 transition hover:bg-gray-200 dark:hover:bg-gray-800'
          >
            <ArrowLeft className='h-5 w-5' />
          </Link>
          <div className='flex-1'>
            <h1 className='text-2xl font-bold'>豆瓣首页数据</h1>
            <p className='mt-1 text-sm text-gray-500 dark:text-gray-400'>
              服务端统一从豆瓣拉取热播/综艺/动漫/榜单，缓存 7 天，四端只读这里的缓存
            </p>
          </div>
          <button
            onClick={() => refresh()}
            disabled={busy !== null}
            className='inline-flex items-center gap-2 rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white transition hover:bg-blue-700 disabled:opacity-50'
          >
            <RefreshCw
              className={`h-4 w-4 ${busy === 'all' ? 'animate-spin' : ''}`}
            />
            立即拉取全部
          </button>
        </div>

        {msg && (
          <div
            className={`mb-5 rounded-lg border px-4 py-3 text-sm ${
              msg.type === 'ok'
                ? 'border-green-200 bg-green-50 text-green-700 dark:border-green-900 dark:bg-green-900/20 dark:text-green-300'
                : 'border-red-200 bg-red-50 text-red-700 dark:border-red-900 dark:bg-red-900/20 dark:text-red-300'
            }`}
          >
            {msg.text}
          </div>
        )}

        <div className='mb-6 rounded-xl border border-blue-200 bg-blue-50 p-4 text-sm leading-6 text-blue-800 dark:border-blue-900 dark:bg-blue-900/20 dark:text-blue-200'>
          <b>缓存规则：</b>每个频道缓存 7 天。点「立即拉取」会强制刷新；
          不点也没关系——任意一次客户端访问发现超过 7 天，服务端会在后台自动重新拉取一次。
          数据存放在容器 <code>/app/data/douban-feed</code>，重建容器不丢。
        </div>

        {loading ? (
          <div className='flex items-center justify-center py-20 text-gray-500'>
            <RefreshCw className='mr-2 h-5 w-5 animate-spin' />
            正在读取缓存状态…
          </div>
        ) : (
          <div className='space-y-3'>
            {channels.map((c) => (
              <div
                key={c.channel}
                className='flex flex-wrap items-center gap-4 rounded-xl border border-gray-200 bg-white p-4 dark:border-gray-800 dark:bg-gray-900'
              >
                <div className='flex h-10 w-10 items-center justify-center rounded-lg bg-gray-100 dark:bg-gray-800'>
                  <Database className='h-5 w-5 text-gray-500' />
                </div>
                <div className='min-w-0 flex-1'>
                  <div className='flex items-center gap-2'>
                    <span className='font-medium'>{c.label}</span>
                    <span className='rounded bg-gray-100 px-1.5 py-0.5 text-xs text-gray-500 dark:bg-gray-800'>
                      {c.channel}
                    </span>
                    {c.count > 0 && !c.expired ? (
                      <span className='inline-flex items-center gap-1 text-xs text-green-600 dark:text-green-400'>
                        <CheckCircle2 className='h-3.5 w-3.5' />
                        有效
                      </span>
                    ) : (
                      <span className='text-xs text-amber-600 dark:text-amber-400'>
                        {c.count > 0 ? '已过期' : '暂无数据'}
                      </span>
                    )}
                  </div>
                  <div className='mt-1 flex flex-wrap gap-x-4 gap-y-1 text-xs text-gray-500 dark:text-gray-400'>
                    <span>条目 {c.count}</span>
                    <span className='inline-flex items-center gap-1'>
                      <CalendarClock className='h-3.5 w-3.5' />
                      拉取于 {fmtTime(c.fetchedAt)}
                    </span>
                    <span>
                      到期 {fmtTime(c.expiresAt)}{' '}
                      {c.expiresAt ? `（${daysLeft(c.expiresAt)}）` : ''}
                    </span>
                  </div>
                </div>
                <button
                  onClick={() => refresh(c.channel)}
                  disabled={busy !== null}
                  className='inline-flex items-center gap-1.5 rounded-lg border border-gray-300 px-3 py-1.5 text-sm transition hover:bg-gray-100 disabled:opacity-50 dark:border-gray-700 dark:hover:bg-gray-800'
                >
                  <RefreshCw
                    className={`h-3.5 w-3.5 ${busy === c.channel ? 'animate-spin' : ''}`}
                  />
                  刷新
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
