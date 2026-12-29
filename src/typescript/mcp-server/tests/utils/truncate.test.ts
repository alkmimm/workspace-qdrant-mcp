import { describe, expect, it } from 'vitest';

import { truncateChars } from '../../src/utils/truncate.js';

describe('truncateChars', () => {
  it('returns text that fits as it is', () => {
    expect(truncateChars('abc', 3)).toBe('abc');
    expect(truncateChars('', 3)).toBe('');
    expect(truncateChars('ab🚀', 4)).toBe('ab🚀');
  });

  it('cuts at the limit', () => {
    expect(truncateChars('abcdef', 3)).toBe('abc');
    expect(truncateChars('ação', 3)).toBe('açã');
    expect(truncateChars('ab🚀cd', 4)).toBe('ab🚀');
    expect(truncateChars('abc', 0)).toBe('');
  });

  it('drops a surrogate pair the limit would split', () => {
    expect(truncateChars('ab🚀cd', 3)).toBe('ab');
    expect(truncateChars('🚀', 1)).toBe('');
  });
});
