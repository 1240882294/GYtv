/* global afterEach, beforeAll, describe, expect, it, jest, global, require, AbortSignal, AbortController */
// 验证三端独立 GitHub Release（不同 tag）能被正确发现与解析

const releases = [
  {
    tag_name: 'phone-v2001',
    name: '手机端 P1.0.0',
    body: 'versionName: P1.0.0\nversionCode: 2001\n- 手机独立版本',
    published_at: '2026-12-12T10:00:00Z',
    draft: false,
    prerelease: false,
    assets: [{ name: 'gytv-android-phone-2001.apk', size: 100, browser_download_url: 'https://x/phone.apk' }],
  },
  {
    tag_name: 'tv-v3001',
    name: 'TV端 T1.0.0',
    body: 'versionName: T1.0.0\nversionCode: 3001\n- TV独立版本',
    published_at: '2026-12-12T11:00:00Z',
    draft: false,
    prerelease: false,
    assets: [{ name: 'gytv-android-tv-3001.apk', size: 200, browser_download_url: 'https://x/tv.apk' }],
  },
  {
    tag_name: 'harmony-v4001',
    name: '鸿蒙端 H1.0.0',
    body: 'versionName: H1.0.0\nversionCode: 4001\n- 鸿蒙独立版本',
    published_at: '2026-12-12T12:00:00Z',
    draft: false,
    prerelease: false,
    assets: [{ name: 'gytv-harmony-4001.hap', size: 300, browser_download_url: 'https://x/harmony.hap' }],
  },
];

describe('三端独立 GitHub Release 解析', () => {
  beforeAll(() => {
    if (typeof AbortSignal !== 'undefined' && !AbortSignal.timeout) {
      AbortSignal.timeout = () => new AbortController().signal;
    }
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.resetModules();
  });

  it('三个独立 tag 解析出三个平台、各自版本号、各自前缀', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => releases,
    });
    const { listRemotePackages } = require('@/lib/github-release');
    const map = await listRemotePackages();

    expect(map.size).toBe(3);
    const phone = map.get('android-phone');
    const tv = map.get('android-tv');
    const harmony = map.get('harmony-phone');

    expect(phone.versionCode).toBe(2001);
    expect(phone.versionName).toBe('P1.0.0');
    expect(tv.versionCode).toBe(3001);
    expect(tv.versionName).toBe('T1.0.0');
    expect(harmony.versionCode).toBe(4001);
    expect(harmony.versionName).toBe('H1.0.0');

    console.log('解析结果:', JSON.stringify({
      phone: [phone.versionName, phone.versionCode],
      tv: [tv.versionName, tv.versionCode],
      harmony: [harmony.versionName, harmony.versionCode],
    }));
  });

  it('老格式单 Release 三 asset 仍按平台识别', async () => {
    const legacy = [
      {
        tag_name: 'app-v1.1.6',
        name: 'old',
        body: 'versionCode: 8',
        published_at: '2026-01-01T00:00:00Z',
        draft: false,
        prerelease: false,
        assets: [
          { name: 'GYTV-手机端-v1.1.6.apk', size: 1, browser_download_url: 'https://x/1' },
          { name: 'GYTV-TV端-v1.1.6.apk', size: 1, browser_download_url: 'https://x/2' },
          { name: 'gytv-harmony-8.hap', size: 1, browser_download_url: 'https://x/3' },
        ],
      },
    ];
    global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => legacy });
    jest.resetModules();
    const { listRemotePackages } = require('@/lib/github-release');
    const map = await listRemotePackages();
    expect(map.has('android-phone')).toBe(true);
    expect(map.has('android-tv')).toBe(true);
    expect(map.has('harmony-phone')).toBe(true);
  });
});
