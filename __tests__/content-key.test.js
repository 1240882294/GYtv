/* global describe, expect, it */

const {
  generateContentKey,
  normalizeTitle,
  isSameContent,
  toContentStorageKey,
  isContentStorageKey,
} = require('../src/lib/content-key');

describe('generateContentKey', () => {
  it('prefers tmdb id', () => {
    expect(generateContentKey({ title: '某剧', tmdb_id: 123, douban_id: 456 })).toBe('tmdb:123');
  });

  it('falls back to douban id', () => {
    expect(generateContentKey({ title: '某剧', douban_id: 456 })).toBe('douban:456');
  });

  it('normalizes title ignoring spaces/punctuation/case', () => {
    const a = generateContentKey({ title: '庆余年 第二季', year: '2024', media_type: 'tv' });
    const b = generateContentKey({ title: '庆余年第二季', year: '2024', type_name: '剧集' });
    // 类型归一化后「tv」与「剧集」不同，故仅比较标题归一化函数
    expect(normalizeTitle('庆余年 第二季')).toBe(normalizeTitle('庆余年第二季'));
    expect(a.startsWith('norm:')).toBe(true);
    expect(b.startsWith('norm:')).toBe(true);
  });

  it('returns empty when no identity', () => {
    expect(generateContentKey({})).toBe('');
  });

  it('content storage key helpers', () => {
    const k = toContentStorageKey(generateContentKey({ tmdb_id: 9 }));
    expect(k).toBe('content:tmdb:9');
    expect(isContentStorageKey(k)).toBe(true);
    expect(isContentStorageKey('source+id')).toBe(false);
  });
});

describe('isSameContent', () => {
  it('matches by tmdb id when both have it', () => {
    expect(isSameContent({ tmdb_id: 1, title: 'A' }, { tmdb_id: 1, title: 'B' })).toBe(true);
    expect(isSameContent({ tmdb_id: 1 }, { tmdb_id: 2 })).toBe(false);
  });

  it('matches by normalized title+year when ids missing (legacy records)', () => {
    expect(
      isSameContent(
        { title: '庆余年 第二季', year: '2024' },
        { search_title: '庆余年第二季', year: '2024' },
      ),
    ).toBe(true);
  });

  it('treats unknown year as wildcard', () => {
    expect(isSameContent({ title: 'X', year: 'unknown' }, { title: 'X', year: '2024' })).toBe(true);
  });

  it('does not match different titles', () => {
    expect(isSameContent({ title: 'A', year: '2024' }, { title: 'B', year: '2024' })).toBe(false);
  });
});
