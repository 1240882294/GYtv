/* eslint-disable @typescript-eslint/no-explicit-any, no-console */
'use client';

import {
  ArrowLeft,
  CheckCircle2,
  RefreshCw,
  Smartphone,
  Trash2,
  Tv,
  Upload,
} from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useMemo, useState } from 'react';

import { getAuthInfoFromBrowserCookie } from '@/lib/auth';

interface ReleaseRecord {
  platform: string;
  versionName: string;
  versionCode: number;
  notes: string[];
  fileName: string;
  size: number;
  sizeText: string;
  sha256: string;
  enabled: boolean;
  force: boolean;
  minSupportedCode: number;
  publishedAt: string;
  fileExists: boolean;
}

interface ReleaseData {
  enabled: boolean;
  updatedAt: string;
  releases: ReleaseRecord[];
}

const PLATFORMS = [
  {
    key: 'android-phone',
    name: '安卓手机端',
    hint: 'APK · Android 5.0+ · P 开头 / 2xxx',
    icon: Smartphone,
    prefix: 'P',
    codeBase: 2001,
  },
  {
    key: 'android-tv',
    name: '安卓 TV 端',
    hint: 'APK · Android 4.0+ 单包 · T 开头 / 3xxx',
    icon: Tv,
    prefix: 'T',
    codeBase: 3001,
  },
  {
    key: 'harmony-phone',
    name: '鸿蒙手机端',
    hint: 'HAP · HarmonyOS 6.0（需签名）· H 开头 / 4xxx',
    icon: Smartphone,
    prefix: 'H',
    codeBase: 4001,
  },
] as const;

const inputClass =
  'w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 outline-none transition focus:border-blue-500 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100';

function fmtDate(iso: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('zh-CN', { hour12: false });
}

export default function AppReleasePage() {
  const router = useRouter();
  const [allowed, setAllowed] = useState(false);
  const [data, setData] = useState<ReleaseData | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(
    null,
  );
  const [editing, setEditing] = useState<string | null>(null);

  useEffect(() => {
    const info = getAuthInfoFromBrowserCookie();
    if (!info || (info.role !== 'owner' && info.role !== 'admin')) {
      router.replace('/login');
      return;
    }
    setAllowed(true);
  }, [router]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/admin/app-release', { cache: 'no-store' });
      const json = await res.json();
      if (!json.success) throw new Error(json.error || '读取失败');
      setData(json.data);
    } catch (e) {
      setMsg({ type: 'err', text: e instanceof Error ? e.message : '读取失败' });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (allowed) load();
  }, [allowed, load]);

  const releaseMap = useMemo(() => {
    const map: Record<string, ReleaseRecord> = {};
    data?.releases.forEach((r) => {
      map[r.platform] = r;
    });
    return map;
  }, [data]);

  return (
    <div className='min-h-screen bg-gray-50 text-gray-900 dark:bg-gray-950 dark:text-gray-100'>
      <div className='mx-auto max-w-5xl px-4 py-8 sm:px-6'>
        <div className='mb-6 flex items-center gap-3'>
          <Link
            href='/admin'
            className='rounded-lg p-2 text-gray-500 transition hover:bg-gray-200 dark:hover:bg-gray-800'
          >
            <ArrowLeft className='h-5 w-5' />
          </Link>
          <div>
            <h1 className='text-2xl font-bold'>客户端发布中心</h1>
            <p className='mt-1 text-sm text-gray-500 dark:text-gray-400'>
              上传安装包即可让已装客户端远程更新，无需重建镜像、无需重启容器
            </p>
          </div>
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
          <b>三端独立发布：</b>手机 <code>P1.x.x / 2xxx</code>、TV{' '}
          <code>T1.x.x / 3xxx</code>、鸿蒙{' '}
          <code>H1.x.x / 4xxx</code>，版本号与 versionCode 完全隔离。
          每个平台各自一个推送开关、各自一个 GitHub Release，互不影响、各修各的。
        </div>

        {loading ? (
          <div className='flex items-center justify-center py-20 text-gray-500'>
            <RefreshCw className='mr-2 h-5 w-5 animate-spin' />
            正在读取发布信息…
          </div>
        ) : (
          <div className='space-y-5'>
            {PLATFORMS.map((p) => (
              <PlatformCard
                key={p.key}
                platform={p}
                record={releaseMap[p.key]}
                expanded={editing === p.key}
                onExpand={() =>
                  setEditing(editing === p.key ? null : p.key)
                }
                onChanged={(next) => {
                  setData(next);
                  setEditing(null);
                }}
                onMessage={setMsg}
              />
            ))}
          </div>
        )}

        <div className='mt-8 rounded-xl border border-blue-200 bg-blue-50 p-4 text-sm leading-6 text-blue-800 dark:border-blue-900 dark:bg-blue-900/20 dark:text-blue-200'>
          <b>使用说明：</b>
          <br />
          1. 三端版本号固定隔离：手机以 <b>P</b> 开头、versionCode 用 <b>2xxx</b>；TV 以{' '}
          <b>T</b> 开头、用 <b>3xxx</b>；鸿蒙以 <b>H</b> 开头、用 <b>4xxx</b>。填错会被拦下，物理上杜绝撞号。
          <br />
          2. 每个平台卡片右上角有<b>独立推送开关</b>，关掉某端不影响其他两端；上传新包时 versionCode 必须大于该端已装客户端。
          <br />
          3. 勾选「强制更新」后，客户端弹窗无法跳过；设置「最低支持版本」可让过旧客户端被强制升级。
          <br />
          4. 安装包保存在容器 <code>/app/data/releases</code>，对应 NAS 的{' '}
          <code>/volume1/docker/gytv/app/releases</code>，重建容器不会丢。
          <br />
          5. 鸿蒙 HAP 受系统限制不能静默安装，客户端会引导用户用浏览器下载后手动安装。
        </div>
      </div>
    </div>
  );
}

function PlatformCard({
  platform,
  record,
  expanded,
  onExpand,
  onChanged,
  onMessage,
}: {
  platform: (typeof PLATFORMS)[number];
  record?: ReleaseRecord;
  expanded: boolean;
  onExpand: () => void;
  onChanged: (data: ReleaseData) => void;
  onMessage: (m: { type: 'ok' | 'err'; text: string }) => void;
}) {
  const Icon = platform.icon;
  const [file, setFile] = useState<File | null>(null);
  const [versionName, setVersionName] = useState('');
  const [versionCode, setVersionCode] = useState('');
  const [notes, setNotes] = useState('');
  const [force, setForce] = useState(false);
  const [minCode, setMinCode] = useState('0');
  const [saving, setSaving] = useState(false);
  const [toggling, setToggling] = useState(false);

  useEffect(() => {
    if (!expanded) return;
    setVersionName(record?.versionName || `${platform.prefix}1.0.0`);
    setVersionCode(record ? String(record.versionCode + 1) : String(platform.codeBase));
    setNotes((record?.notes || []).join('\n'));
    setForce(record?.force || false);
    setMinCode(String(record?.minSupportedCode || 0));
    setFile(null);
  }, [expanded, record]);

  const upload = async () => {
    if (!file) {
      onMessage({ type: 'err', text: '请先选择安装包文件' });
      return;
    }
    setSaving(true);
    try {
      const form = new FormData();
      form.append('platform', platform.key);
      form.append('versionName', versionName);
      form.append('versionCode', versionCode);
      form.append('notes', notes);
      form.append('force', String(force));
      form.append('minSupportedCode', minCode);
      form.append('file', file);

      const res = await fetch('/api/admin/app-release/upload', {
        method: 'POST',
        body: form,
      });
      const json = await res.json();
      if (!json.success) throw new Error(json.error || '上传失败');

      const fresh = await fetch('/api/admin/app-release', {
        cache: 'no-store',
      }).then((r) => r.json());
      if (fresh.success) onChanged(fresh.data);
      onMessage({
        type: 'ok',
        text: `${platform.name} ${json.message}${json.data?.sha256 ? ` · SHA256 ${String(json.data.sha256).slice(0, 12)}…` : ''}`,
      });
    } catch (e) {
      onMessage({
        type: 'err',
        text: e instanceof Error ? e.message : '上传失败',
      });
    } finally {
      setSaving(false);
    }
  };

  const saveMeta = async () => {
    setSaving(true);
    try {
      const res = await fetch('/api/admin/app-release', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          platform: platform.key,
          meta: {
            versionName,
            notes: notes
              .split('\n')
              .map((s) => s.trim())
              .filter(Boolean),
            force,
            minSupportedCode: Number(minCode) || 0,
          },
        }),
      });
      const json = await res.json();
      if (!json.success) throw new Error(json.error || '保存失败');
      onChanged(json.data);
      onMessage({ type: 'ok', text: `${platform.name} 更新说明已保存` });
    } catch (e) {
      onMessage({
        type: 'err',
        text: e instanceof Error ? e.message : '保存失败',
      });
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!window.confirm(`确定下架 ${platform.name} 的安装包？客户端将收不到更新。`))
      return;
    setSaving(true);
    try {
      const res = await fetch(
        `/api/admin/app-release?platform=${platform.key}`,
        { method: 'DELETE' },
      );
      const json = await res.json();
      if (!json.success) throw new Error(json.error || '删除失败');
      onChanged(json.data);
      onMessage({ type: 'ok', text: `${platform.name} 安装包已下架` });
    } catch (e) {
      onMessage({
        type: 'err',
        text: e instanceof Error ? e.message : '删除失败',
      });
    } finally {
      setSaving(false);
    }
  };

  const togglePush = async () => {
    if (!record) return;
    setToggling(true);
    try {
      const res = await fetch('/api/admin/app-release', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ platform: platform.key, enabled: !record.enabled }),
      });
      const json = await res.json();
      if (!json.success) throw new Error(json.error || '保存失败');
      const updated = json.data.releases.find(
        (r: ReleaseRecord) => r.platform === platform.key,
      );
      onChanged(json.data);
      onMessage({
        type: 'ok',
        text: `${platform.name} 推送已${updated?.enabled ? '开启' : '关闭'}，仅影响本端`,
      });
    } catch (e) {
      onMessage({ type: 'err', text: e instanceof Error ? e.message : '保存失败' });
    } finally {
      setToggling(false);
    }
  };

  const downloadUrl =
    typeof window !== 'undefined'
      ? `${window.location.origin}/api/app/download?platform=${platform.key}`
      : '';

  return (
    <div className='overflow-hidden rounded-2xl border border-gray-200 bg-white dark:border-gray-800 dark:bg-gray-900'>
      <div className='flex flex-wrap items-start justify-between gap-3 p-5'>
        <div className='flex items-start gap-3'>
          <div className='rounded-xl bg-gray-100 p-2.5 text-gray-700 dark:bg-gray-800 dark:text-gray-200'>
            <Icon className='h-5 w-5' />
          </div>
          <div>
            <div className='flex flex-wrap items-center gap-2'>
              <span className='text-base font-semibold'>{platform.name}</span>
              {record ? (
                <span className='rounded-full bg-green-100 px-2 py-0.5 text-xs font-medium text-green-700 dark:bg-green-900/30 dark:text-green-300'>
                  v{record.versionName} · {record.versionCode}
                </span>
              ) : (
                <span className='rounded-full bg-gray-100 px-2 py-0.5 text-xs text-gray-500 dark:bg-gray-800 dark:text-gray-400'>
                  未发布
                </span>
              )}
              {record && !record.enabled && (
                <span className='rounded-full bg-gray-200 px-2 py-0.5 text-xs font-medium text-gray-600 dark:bg-gray-700 dark:text-gray-300'>
                  已暂停推送
                </span>
              )}
              {record?.force && (
                <span className='rounded-full bg-red-100 px-2 py-0.5 text-xs font-medium text-red-700 dark:bg-red-900/30 dark:text-red-300'>
                  强制更新
                </span>
              )}
              {record && !record.fileExists && (
                <span className='rounded-full bg-yellow-100 px-2 py-0.5 text-xs text-yellow-700 dark:bg-yellow-900/30 dark:text-yellow-300'>
                  文件缺失
                </span>
              )}
            </div>
            <p className='mt-1 text-xs text-gray-500 dark:text-gray-400'>
              {platform.hint}
              {record && ` · ${record.sizeText} · 发布于 ${fmtDate(record.publishedAt)}`}
            </p>
            {record && (
              <p className='mt-1 break-all font-mono text-[11px] text-gray-400'>
                {downloadUrl}
              </p>
            )}
          </div>
        </div>
        <div className='flex items-center gap-3'>
          {record && (
            <button
              onClick={togglePush}
              disabled={toggling}
              title={`${record.enabled ? '关闭' : '开启'}${platform.name}推送（不影响其他端）`}
              className={`relative h-7 w-12 shrink-0 rounded-full transition disabled:opacity-50 ${
                record.enabled
                  ? 'bg-green-600'
                  : 'bg-gray-300 dark:bg-gray-700'
              }`}
            >
              <span
                className={`absolute top-1 h-5 w-5 rounded-full bg-white shadow transition-all ${
                  record.enabled ? 'left-6' : 'left-1'
                }`}
              />
            </button>
          )}
          <button
            onClick={onExpand}
            className='rounded-lg bg-blue-600 px-3 py-2 text-sm font-medium text-white transition hover:bg-blue-700'
          >
            {expanded ? '收起' : record ? '发布新版本' : '上传安装包'}
          </button>
        </div>
      </div>

      {record && !expanded && record.notes.length > 0 && (
        <ul className='mx-5 mb-4 list-disc space-y-0.5 rounded-lg bg-gray-50 px-8 py-2 text-xs text-gray-600 dark:bg-gray-800/60 dark:text-gray-300'>
          {record.notes.slice(0, 4).map((n, i) => (
            <li key={i}>{n}</li>
          ))}
        </ul>
      )}

      {expanded && (
        <div className='border-t border-gray-100 bg-gray-50/60 p-5 dark:border-gray-800 dark:bg-gray-950/40'>
          <div className='grid gap-4 sm:grid-cols-2'>
            <label className='text-sm'>
              <span className='mb-1 block text-gray-600 dark:text-gray-300'>
                版本名称
              </span>
              <input
                className={inputClass}
                value={versionName}
                onChange={(e) => setVersionName(e.target.value)}
                placeholder={`例如 ${platform.prefix}1.0.0`}
              />
            </label>
            <label className='text-sm'>
              <span className='mb-1 block text-gray-600 dark:text-gray-300'>
                versionCode（必须递增）
              </span>
              <input
                className={inputClass}
                value={versionCode}
                onChange={(e) => setVersionCode(e.target.value)}
                inputMode='numeric'
                placeholder={`例如 ${platform.codeBase}`}
              />
            </label>
          </div>

          <label className='mt-4 block text-sm'>
            <span className='mb-1 block text-gray-600 dark:text-gray-300'>
              更新说明（每行一条）
            </span>
            <textarea
              className={`${inputClass} h-24 resize-y`}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder={'新增远程更新功能\n修复播放进度回写问题'}
            />
          </label>

          <div className='mt-4 flex flex-wrap items-center gap-6'>
            <label className='flex items-center gap-2 text-sm text-gray-700 dark:text-gray-300'>
              <input
                type='checkbox'
                checked={force}
                onChange={(e) => setForce(e.target.checked)}
                className='h-4 w-4'
              />
              强制更新（客户端不可跳过）
            </label>
            <label className='flex items-center gap-2 text-sm text-gray-700 dark:text-gray-300'>
              最低支持 versionCode
              <input
                className='w-24 rounded-lg border border-gray-300 bg-white px-2 py-1 text-sm dark:border-gray-700 dark:bg-gray-900'
                value={minCode}
                onChange={(e) => setMinCode(e.target.value)}
                inputMode='numeric'
              />
            </label>
          </div>

          <div className='mt-4 flex flex-wrap items-center gap-3'>
            <label className='flex cursor-pointer items-center gap-2 rounded-lg border border-dashed border-gray-300 bg-white px-4 py-2 text-sm text-gray-600 transition hover:border-blue-400 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-300'>
              <Upload className='h-4 w-4' />
              {file ? `${file.name}（${(file.size / 1024 / 1024).toFixed(1)} MB）` : '选择 APK / HAP'}
              <input
                type='file'
                accept='.apk,.hap'
                className='hidden'
                onChange={(e) => setFile(e.target.files?.[0] || null)}
              />
            </label>

            <button
              onClick={upload}
              disabled={saving}
              className='flex items-center gap-1.5 rounded-lg bg-green-600 px-4 py-2 text-sm font-medium text-white transition hover:bg-green-700 disabled:opacity-50'
            >
              <CheckCircle2 className='h-4 w-4' />
              {saving ? '处理中…' : '上传并发布'}
            </button>

            {record && (
              <>
                <button
                  onClick={saveMeta}
                  disabled={saving}
                  className='rounded-lg bg-gray-700 px-4 py-2 text-sm font-medium text-white transition hover:bg-gray-800 disabled:opacity-50'
                >
                  仅保存说明
                </button>
                <button
                  onClick={remove}
                  disabled={saving}
                  className='flex items-center gap-1.5 rounded-lg bg-red-600 px-4 py-2 text-sm font-medium text-white transition hover:bg-red-700 disabled:opacity-50'
                >
                  <Trash2 className='h-4 w-4' />
                  下架
                </button>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
