import { redirect } from 'next/navigation';

/**
 * Web 端已瘦身为「纯管理后台」：不再在浏览器里看视频。
 * 根路径直接跳转到管理总览。视频播放数据仍由 /api/* 提供给手机/TV/鸿蒙三端 App。
 */
export default function Home() {
  redirect('/admin/overview');
}
