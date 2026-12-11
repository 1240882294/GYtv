/* global afterEach, describe, expect, it, jest */

jest.mock('@/lib/config', () => ({
  getConfig: jest.fn(),
}));

const {
  shouldUseServerSideEpisodeProxy,
} = require('../src/lib/episode-rewriter');

function makeRequest(adfilter, options = {}) {
  const searchParams = new URLSearchParams();
  if (adfilter !== undefined) {
    searchParams.set('adfilter', adfilter);
  }
  if (options.client) {
    searchParams.set('client', options.client);
  }

  return {
    nextUrl: {
      searchParams,
    },
    headers: {
      get: (name) =>
        name.toLowerCase() === 'user-agent' ? options.userAgent : undefined,
    },
  };
}

describe('shouldUseServerSideEpisodeProxy', () => {
  const originalEnv = {
    ENABLE_AD_FILTER: process.env.ENABLE_AD_FILTER,
    ENABLE_M3U8_SERVER_PROXY: process.env.ENABLE_M3U8_SERVER_PROXY,
    M3U8_SERVER_PROXY: process.env.M3U8_SERVER_PROXY,
  };

  afterEach(() => {
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  it('uses server-side filtering by default for browser playback', () => {
    delete process.env.ENABLE_AD_FILTER;
    delete process.env.ENABLE_M3U8_SERVER_PROXY;
    delete process.env.M3U8_SERVER_PROXY;

    expect(shouldUseServerSideEpisodeProxy(null, makeRequest())).toBe(true);
  });

  it('allows legacy env to disable server-side filtering', () => {
    process.env.ENABLE_AD_FILTER = 'false';

    expect(shouldUseServerSideEpisodeProxy(null, makeRequest())).toBe(false);
  });

  it('lets explicit proxy env override admin defaults', () => {
    process.env.M3U8_SERVER_PROXY = 'false';

    expect(
      shouldUseServerSideEpisodeProxy(
        { AdFilterConfig: { enabled: true } },
        makeRequest(),
      ),
    ).toBe(false);
  });

  it('lets the request force proxy or direct mode', () => {
    expect(shouldUseServerSideEpisodeProxy(null, makeRequest('server'))).toBe(
      true,
    );
    expect(
      shouldUseServerSideEpisodeProxy(
        { AdFilterConfig: { enabled: true } },
        makeRequest('direct'),
      ),
    ).toBe(false);
  });

  it('does NOT bypass proxy based on UA/client (explicit config only)', () => {
    // UA / client 参数不再隐式跳过代理：原生 TV 与网页端行为一致。
    expect(
      shouldUseServerSideEpisodeProxy(
        { AdFilterConfig: { enabled: true } },
        makeRequest(undefined, { userAgent: 'OrionTV okhttp' }),
      ),
    ).toBe(true);

    // 只有 ?adfilter=direct 显式指定时才直连。
    expect(
      shouldUseServerSideEpisodeProxy(
        { AdFilterConfig: { enabled: true } },
        makeRequest('direct', { userAgent: 'OrionTV okhttp', client: 'oriontv' }),
      ),
    ).toBe(false);
  });
});
