/* eslint-disable no-console */

import { NextRequest, NextResponse } from 'next/server';

import { persistAdminConfigMutation } from '@/lib/admin-config-mutation';
import { getConfig, refineConfig } from '@/lib/config';
import { db } from '@/lib/db';
import { fetchVideoDetail } from '@/lib/fetchVideoDetail';
import {
  enforceCacheLimit,
  getCacheStats,
  isSubjectStale,
  listCachedSubjects,
} from '@/lib/media-cache';
import {
  cleanExpiredCache,
  enforceLongCacheLimit,
  getLongCacheStats,
} from '@/lib/long-cache';
import { SearchResult } from '@/lib/types';

export const runtime = 'nodejs';

/** 单次 cron 最多刷新多少条豆瓣缓存，避免长时间占用 */
const DOUBAN_REFRESH_BATCH = 60;

export async function GET(request: NextRequest) {
  console.log(request.url);
  try {
    console.log('Cron job triggered:', new Date().toISOString());

    cronJob(request);

    return NextResponse.json({
      success: true,
      message: 'Cron job executed successfully',
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    console.error('Cron job failed:', error);

    return NextResponse.json(
      {
        success: false,
        message: 'Cron job failed',
        error: error instanceof Error ? error.message : 'Unknown error',
        timestamp: new Date().toISOString(),
      },
      { status: 500 },
    );
  }
}

async function cronJob(request: NextRequest) {
  await refreshConfig();
  await refreshRecordAndFavorites();
  await refreshDoubanCache(request);
  await trimDoubanCache();
  await trimLongCache();
}

/**
 * 每小时检查一次缓存占用，超出上限时按 LRU 淘汰旧文件
 */
async function trimDoubanCache() {
  try {
    await enforceCacheLimit();
    const stats = await getCacheStats();
    console.log(
      `[Cron] 缓存占用 ${(stats.totalBytes / 1024 / 1024).toFixed(1)} MB / 上限 ${(
        stats.limitBytes /
        1024 /
        1024
      ).toFixed(0)} MB（${stats.usagePercent}%），条目 ${stats.subjectCount}，图片 ${stats.imageCount}`,
    );
  } catch (error) {
    console.warn(
      '[Cron] 缓存容量检查失败:',
      error instanceof Error ? error.message : error,
    );
  }
}

/**
 * 统一长久缓存：定时清除超期(>30天)条目，并按 LRU 淘汰到容量水位线。
 * 每次 cron 都跑，保证「超期自动清 + 最远缓存自动淘汰」不依赖访问触发。
 */
async function trimLongCache() {
  try {
    const expired = await cleanExpiredCache();
    const trimmed = await enforceLongCacheLimit();
    const stats = await getLongCacheStats();
    console.log(
      `[Cron] 长久缓存：清除超期 ${expired.removed} 条 / LRU 淘汰 ${trimmed.removed} 条，` +
        `现存 ${stats.textCount} 文本 + ${stats.binaryCount} 分片，` +
        `占用 ${(stats.totalBytes / 1024 / 1024).toFixed(1)} MB / 上限 ${(
          stats.maxBytes /
          1024 /
          1024
        ).toFixed(0)} MB（${stats.usagePercent}%），新鲜期 ${stats.ttlDays} 天`,
    );
  } catch (error) {
    console.warn(
      '[Cron] 长久缓存清理失败:',
      error instanceof Error ? error.message : error,
    );
  }
}

/**
 * 内部请求自己，需要带上认证 cookie
 */
async function getInternalAuthCookie(origin: string): Promise<string | null> {
  const username = process.env.USERNAME;
  const password = process.env.PASSWORD;
  if (!username || !password) return null;
  try {
    const res = await fetch(`${origin}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return null;
    const raw = res.headers.get('set-cookie') || '';
    const matched = raw.match(/auth=([^;]+)/);
    return matched ? `auth=${matched[1]}` : null;
  } catch {
    return null;
  }
}

/**
 * 每周刷新豆瓣缓存
 * 遍历磁盘缓存目录，把超过 7 天的条目重新抓取一遍。
 * 在豆瓣限流之前就完成更新，保证任何时候都有可用数据。
 */
async function refreshDoubanCache(request: NextRequest) {
  try {
    const entries = await listCachedSubjects();
    if (entries.length === 0) {
      console.log('[Cron] 豆瓣缓存为空，跳过刷新');
      return;
    }

    const stale = entries.filter((item) => isSubjectStale(item.savedAt));
    if (stale.length === 0) {
      console.log(`[Cron] 豆瓣缓存 ${entries.length} 条，全部在有效期内`);
      return;
    }

    const batch = stale.slice(0, DOUBAN_REFRESH_BATCH);
    console.log(
      `[Cron] 豆瓣缓存过期 ${stale.length}/${entries.length} 条，本次刷新 ${batch.length} 条`,
    );

    const origin = new URL(request.url).origin;
    const cookie = await getInternalAuthCookie(origin);
    if (!cookie) {
      console.warn('[Cron] 无法获取内部认证 cookie，跳过豆瓣缓存刷新');
      return;
    }

    let ok = 0;
    let failed = 0;

    for (const item of batch) {
      try {
        const target = `${origin}/api/douban/proxy?path=${encodeURIComponent(
          `/movie/subject/${item.id}/`,
        )}&refresh=1`;
        const res = await fetch(target, {
          headers: { Cookie: cookie },
          signal: AbortSignal.timeout(45000),
        });
        if (res.ok) {
          ok += 1;
        } else {
          failed += 1;
          console.warn(`[Cron] 刷新失败 ${res.status}: ${item.id}`);
        }
      } catch (error) {
        failed += 1;
        console.warn(
          `[Cron] 刷新异常: ${item.id}`,
          error instanceof Error ? error.message : error,
        );
      }
      // 节流：避免短时间内大量请求触发豆瓣风控
      await new Promise((resolve) => setTimeout(resolve, 800));
    }

    console.log(
      `[Cron] 豆瓣缓存刷新完成: 成功 ${ok} / 失败 ${failed} / 剩余待刷新 ${
        stale.length - batch.length
      }`,
    );
  } catch (error) {
    console.warn(
      '[Cron] 豆瓣缓存刷新任务异常:',
      error instanceof Error ? error.message : error,
    );
  }
}

async function refreshConfig() {
  let config = await getConfig();
  if (
    config &&
    config.ConfigSubscribtion &&
    config.ConfigSubscribtion.URL &&
    config.ConfigSubscribtion.AutoUpdate
  ) {
    try {
      const response = await fetch(config.ConfigSubscribtion.URL);

      if (!response.ok) {
        throw new Error(`请求失败: ${response.status} ${response.statusText}`);
      }

      const configContent = await response.text();

      // 对 configContent 进行 base58 解码
      let decodedContent;
      try {
        const bs58 = (await import('bs58')).default;
        const decodedBytes = bs58.decode(configContent);
        decodedContent = new TextDecoder().decode(decodedBytes);
      } catch (decodeError) {
        console.warn('Base58 解码失败:', decodeError);
        throw decodeError;
      }

      try {
        JSON.parse(decodedContent);
      } catch {
        throw new Error('配置文件格式错误，请检查 JSON 语法');
      }
      config.ConfigFile = decodedContent;
      config.ConfigSubscribtion.LastCheck = new Date().toISOString();
      config = refineConfig(config);
      await persistAdminConfigMutation(config);
    } catch (e) {
      console.error('刷新配置失败:', e);
    }
  } else {
    console.log('跳过刷新：未配置订阅地址或自动更新');
  }
}

async function refreshRecordAndFavorites() {
  try {
    const users = await db.getAllUsers();
    if (process.env.USERNAME && !users.includes(process.env.USERNAME)) {
      users.push(process.env.USERNAME);
    }
    // 函数级缓存：key 为 `${source}+${id}`，值为 Promise<VideoDetail | null>
    const detailCache = new Map<string, Promise<SearchResult | null>>();

    // 获取详情 Promise（带缓存和错误处理）
    const getDetail = async (
      source: string,
      id: string,
      fallbackTitle: string,
    ): Promise<SearchResult | null> => {
      const key = `${source}+${id}`;
      let promise = detailCache.get(key);
      if (!promise) {
        promise = fetchVideoDetail({
          source,
          id,
          fallbackTitle: fallbackTitle.trim(),
        })
          .then((detail) => {
            // 成功时才缓存结果
            const successPromise = Promise.resolve(detail);
            detailCache.set(key, successPromise);
            return detail;
          })
          .catch((err) => {
            console.error(`获取视频详情失败 (${source}+${id}):`, err);
            return null;
          });
      }
      return promise;
    };

    for (const user of users) {
      console.log(`开始处理用户: ${user}`);

      // 播放记录
      try {
        const playRecords = await db.getAllPlayRecords(user);
        const totalRecords = Object.keys(playRecords).length;
        let processedRecords = 0;

        for (const [key, record] of Object.entries(playRecords)) {
          try {
            const [source, id] = key.split('+');
            if (!source || !id) {
              console.warn(`跳过无效的播放记录键: ${key}`);
              continue;
            }

            const detail = await getDetail(source, id, record.title);
            if (!detail) {
              console.warn(`跳过无法获取详情的播放记录: ${key}`);
              continue;
            }

            const episodeCount = detail.episodes?.length || 0;
            if (episodeCount > 0 && episodeCount !== record.total_episodes) {
              await db.savePlayRecord(user, source, id, {
                title: detail.title || record.title,
                source_name: record.source_name,
                cover: detail.poster || record.cover,
                index: record.index,
                total_episodes: episodeCount,
                play_time: record.play_time,
                year: detail.year || record.year,
                total_time: record.total_time,
                save_time: record.save_time,
                search_title: record.search_title,
              });
              console.log(
                `更新播放记录: ${record.title} (${record.total_episodes} -> ${episodeCount})`,
              );
            }

            processedRecords++;
          } catch (err) {
            console.error(`处理播放记录失败 (${key}):`, err);
            // 继续处理下一个记录
          }
        }

        console.log(`播放记录处理完成: ${processedRecords}/${totalRecords}`);
      } catch (err) {
        console.error(`获取用户播放记录失败 (${user}):`, err);
      }

      // 收藏
      try {
        let favorites = await db.getAllFavorites(user);
        favorites = Object.fromEntries(
          Object.entries(favorites).filter(([_, fav]) => fav.origin !== 'live'),
        );
        const totalFavorites = Object.keys(favorites).length;
        let processedFavorites = 0;

        for (const [key, fav] of Object.entries(favorites)) {
          try {
            const [source, id] = key.split('+');
            if (!source || !id) {
              console.warn(`跳过无效的收藏键: ${key}`);
              continue;
            }

            const favDetail = await getDetail(source, id, fav.title);
            if (!favDetail) {
              console.warn(`跳过无法获取详情的收藏: ${key}`);
              continue;
            }

            const favEpisodeCount = favDetail.episodes?.length || 0;
            if (favEpisodeCount > 0 && favEpisodeCount !== fav.total_episodes) {
              await db.saveFavorite(user, source, id, {
                title: favDetail.title || fav.title,
                source_name: fav.source_name,
                cover: favDetail.poster || fav.cover,
                year: favDetail.year || fav.year,
                total_episodes: favEpisodeCount,
                save_time: fav.save_time,
                search_title: fav.search_title,
              });
              console.log(
                `更新收藏: ${fav.title} (${fav.total_episodes} -> ${favEpisodeCount})`,
              );
            }

            processedFavorites++;
          } catch (err) {
            console.error(`处理收藏失败 (${key}):`, err);
            // 继续处理下一个收藏
          }
        }

        console.log(`收藏处理完成: ${processedFavorites}/${totalFavorites}`);
      } catch (err) {
        console.error(`获取用户收藏失败 (${user}):`, err);
      }
    }

    console.log('刷新播放记录/收藏任务完成');
  } catch (err) {
    console.error('刷新播放记录/收藏任务启动失败', err);
  }
}
