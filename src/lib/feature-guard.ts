import { NextResponse } from 'next/server';

import { API_FEATURES, isApiEnabled, type ApiFeature } from './ops-config';

/**
 * 功能接口开关守卫。
 * 在 API 路由入口调用：若该能力被管理员在后台关闭，返回 503 提示，否则返回 null。
 *
 * 用法：
 *   const disabled = featureGuard('search');
 *   if (disabled) return disabled;
 */
export function featureGuard(feature: ApiFeature): NextResponse | null {
  if (isApiEnabled(feature)) return null;
  const label = API_FEATURES[feature];
  return NextResponse.json(
    {
      error: '该功能已被管理员关闭',
      details: `「${label}」接口已在管理后台关闭，如需启用请到 /admin/overview 打开对应开关。`,
      feature,
    },
    { status: 503, headers: { 'Cache-Control': 'no-store' } },
  );
}
