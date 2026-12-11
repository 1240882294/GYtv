/**
 * GYtv 定制版功能开关
 *
 * 这里集中控制三条与「直播」相关的链路：
 * - live    直播（频道列表 /live、侧栏入口、直播源配置）
 * - tvbox   TVBox 订阅生成（管理台配置入口）
 * - danmaku 弹幕（播放器插件、弹幕配置、弹幕状态悬浮条）
 *
 * 需要恢复时把对应值改为 true 并重新构建镜像即可，无需改业务代码。
 */
export const FEATURES = {
  /** 直播功能总开关 */
  live: false,
  /** TVBox 订阅配置入口 */
  tvbox: false,
  /** 弹幕功能总开关 */
  danmaku: false,
} as const;

export type FeatureKey = keyof typeof FEATURES;

export function isFeatureEnabled(key: FeatureKey): boolean {
  return FEATURES[key];
}
