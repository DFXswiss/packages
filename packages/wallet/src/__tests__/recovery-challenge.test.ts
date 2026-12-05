import {
  RECOVERY_CHALLENGE_SIZE,
  RECOVERY_OPTION_COUNT,
  checkRecoveryWord,
  pickRecoveryChallenge,
  recoveryWordOptions,
  secureRandomIndex,
} from '../index';
import * as random from '../util/random';

const WORDS = [
  'abandon',
  'ability',
  'able',
  'about',
  'above',
  'absent',
  'absorb',
  'abstract',
  'absurd',
  'abuse',
  'access',
  'accident',
];

afterEach(() => jest.restoreAllMocks());

describe('pickRecoveryChallenge', () => {
  it('asks for three distinct positions in ascending order by default', () => {
    expect(RECOVERY_CHALLENGE_SIZE).toBe(3);
    for (let run = 0; run < 200; run++) {
      const positions = pickRecoveryChallenge(WORDS);
      expect(positions).toHaveLength(3);
      expect(new Set(positions).size).toBe(3);
      expect([...positions].sort((a, b) => a - b)).toEqual(positions);
      positions.forEach((position) => {
        expect(Number.isInteger(position)).toBe(true);
        expect(position).toBeGreaterThanOrEqual(1);
        expect(position).toBeLessThanOrEqual(12);
      });
    }
  });

  it('reaches every position with the secure random source', () => {
    const seen = new Set<number>();
    for (let run = 0; run < 400 && seen.size < 12; run++) pickRecoveryChallenge(WORDS).forEach((p) => seen.add(p));
    expect([...seen].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  });

  it('follows the injected random source (partial Fisher-Yates)', () => {
    const bounds: number[] = [];
    const source = jest.fn((bound: number) => {
      bounds.push(bound);
      return bound - 1;
    });
    // Swaps: 0<->11, 1<->11 (now holding 0), 2<->11 (now holding 1) -> indices 11, 0, 1.
    expect(pickRecoveryChallenge(WORDS, 3, source)).toEqual([1, 2, 12]);
    expect(bounds).toEqual([12, 11, 10]);
    expect(pickRecoveryChallenge(WORDS, 3, () => 0)).toEqual([1, 2, 3]);
  });

  it('can ask for every word, never twice', () => {
    expect(pickRecoveryChallenge(WORDS, 12)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(pickRecoveryChallenge(['solo'], 1)).toEqual([1]);
  });

  it('refuses a missing or invalid word list', () => {
    expect(() => pickRecoveryChallenge([])).toThrow(RangeError);
    expect(() => pickRecoveryChallenge(undefined as unknown as string[])).toThrow(RangeError);
    expect(() => pickRecoveryChallenge(['one', ''])).toThrow(RangeError);
    expect(() => pickRecoveryChallenge(['one', 2 as unknown as string])).toThrow(RangeError);
  });

  it('refuses a size that is not a whole number between 1 and the number of words', () => {
    expect(() => pickRecoveryChallenge(WORDS, 0)).toThrow('Invalid challenge size 0 for 12 words');
    expect(() => pickRecoveryChallenge(WORDS, 13)).toThrow(RangeError);
    expect(() => pickRecoveryChallenge(WORDS, 1.5)).toThrow(RangeError);
    expect(() => pickRecoveryChallenge(WORDS, Number.NaN)).toThrow(RangeError);
  });

  it('refuses a random source that leaves its range', () => {
    expect(() => pickRecoveryChallenge(WORDS, 3, () => 12)).toThrow('Random source returned 12 outside [0, 12)');
    expect(() => pickRecoveryChallenge(WORDS, 3, () => -1)).toThrow(RangeError);
    expect(() => pickRecoveryChallenge(WORDS, 3, () => 0.5)).toThrow(RangeError);
  });
});

describe('secureRandomIndex', () => {
  it('returns integers inside the bound', () => {
    for (let run = 0; run < 200; run++) {
      const value = secureRandomIndex(12);
      expect(Number.isInteger(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(12);
    }
    expect(secureRandomIndex(1)).toBe(0);
    expect(secureRandomIndex(2 ** 32)).toBeLessThan(2 ** 32);
  });

  it('draws again above the largest multiple of the bound, so no value is favoured', () => {
    const draws = [
      Uint8Array.of(0xff, 0xff, 0xff, 0xff), // 4294967295 >= limit for bound 12 (4294967292): rejected
      Uint8Array.of(0x00, 0x00, 0x00, 0x0e), // 14 % 12 = 2
    ];
    const spy = jest.spyOn(random, 'randomBytes').mockImplementation(() => draws.shift() as Uint8Array);
    expect(secureRandomIndex(12)).toBe(2);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy).toHaveBeenCalledWith(4);
  });

  it('reads the four bytes big-endian', () => {
    jest.spyOn(random, 'randomBytes').mockReturnValue(Uint8Array.of(0x80, 0x00, 0x01, 0x02));
    expect(secureRandomIndex(2 ** 32)).toBe(0x80000102);
  });

  it('refuses a bound that is not a positive safe integer up to 2^32', () => {
    expect(() => secureRandomIndex(0)).toThrow('Invalid random bound: 0');
    expect(() => secureRandomIndex(-3)).toThrow(RangeError);
    expect(() => secureRandomIndex(2.5)).toThrow(RangeError);
    expect(() => secureRandomIndex(2 ** 32 + 1)).toThrow(RangeError);
  });
});

describe('recoveryWordOptions', () => {
  it('offers the asked word and three other words of the list, each once', () => {
    expect(RECOVERY_OPTION_COUNT).toBe(4);
    for (let run = 0; run < 200; run++) {
      const options = recoveryWordOptions(WORDS, 4);
      expect(options).toHaveLength(4);
      expect(new Set(options).size).toBe(4);
      expect(options).toContain('about');
      options.forEach((option) => expect(WORDS).toContain(option));
    }
  });

  it('puts the asked word in every place with the secure random source', () => {
    const places = new Set<number>();
    for (let run = 0; run < 400 && places.size < 4; run++) places.add(recoveryWordOptions(WORDS, 1).indexOf('abandon'));
    expect([...places].sort()).toEqual([0, 1, 2, 3]);
  });

  it('follows the injected random source', () => {
    const bounds: number[] = [];
    const source = (bound: number) => {
      bounds.push(bound);
      return 0;
    };
    // Decoys: first remaining other word each time (ability, able, about); each is inserted at the front.
    expect(recoveryWordOptions(WORDS, 1, 4, source)).toEqual(['about', 'able', 'ability', 'abandon']);
    expect(bounds).toEqual([11, 10, 9, 2, 3, 4]);
    expect(recoveryWordOptions(WORDS, 12, 3, (bound) => bound - 1)).toEqual(['accident', 'access', 'abuse']);
  });

  it('offers a repeated word once and returns fewer choices when the list has fewer distinct words', () => {
    const repeated = ['wolf', 'wolf', 'moon', 'wolf'];
    for (let run = 0; run < 50; run++) {
      const options = recoveryWordOptions(repeated, 2);
      expect([...options].sort()).toEqual(['moon', 'wolf']);
    }
    expect(recoveryWordOptions(['wolf', 'wolf'], 1)).toEqual(['wolf']);
    expect(recoveryWordOptions(WORDS, 5, 1)).toEqual(['above']);
  });

  it('refuses an invalid list, position, size or random source', () => {
    expect(() => recoveryWordOptions([], 1)).toThrow(RangeError);
    expect(() => recoveryWordOptions(WORDS, 0)).toThrow('Invalid position 0 for 12 words');
    expect(() => recoveryWordOptions(WORDS, 13)).toThrow(RangeError);
    expect(() => recoveryWordOptions(WORDS, 2.5)).toThrow(RangeError);
    expect(() => recoveryWordOptions(WORDS, 1, 0)).toThrow('Invalid option count 0');
    expect(() => recoveryWordOptions(WORDS, 1, 1.5)).toThrow(RangeError);
    expect(() => recoveryWordOptions(WORDS, 1, 4, () => 11)).toThrow('Random source returned 11 outside [0, 11)');
    expect(() => recoveryWordOptions(WORDS, 1, 2, (bound) => (bound === 2 ? 2 : 0))).toThrow(
      'Random source returned 2 outside [0, 2)',
    );
  });
});

describe('checkRecoveryWord', () => {
  it('accepts the word at the 1-based position, ignoring case and surrounding spaces', () => {
    expect(checkRecoveryWord(WORDS, 1, 'abandon')).toBe(true);
    expect(checkRecoveryWord(WORDS, 4, '  About ')).toBe(true);
    expect(checkRecoveryWord(WORDS, 12, 'ACCIDENT')).toBe(true);
  });

  it('compares NFKD-normalised words, as BIP-39 does', () => {
    const composed = 'café';
    const decomposed = 'café';
    const fullwidth = 'ａｂｏｕｔ';
    expect(composed).not.toBe(decomposed);
    expect(checkRecoveryWord([composed], 1, decomposed)).toBe(true);
    expect(checkRecoveryWord([decomposed], 1, composed)).toBe(true);
    expect(checkRecoveryWord(WORDS, 4, fullwidth)).toBe(true);
    expect(checkRecoveryWord([composed], 1, 'cafe')).toBe(false);
  });

  it('rejects another word, a word of another position and an empty answer', () => {
    expect(checkRecoveryWord(WORDS, 4, 'above')).toBe(false);
    expect(checkRecoveryWord(WORDS, 4, 'abou')).toBe(false);
    expect(checkRecoveryWord(WORDS, 4, 'ab out')).toBe(false);
    expect(checkRecoveryWord(WORDS, 4, '')).toBe(false);
    expect(checkRecoveryWord(WORDS, 4, '   ')).toBe(false);
    expect(checkRecoveryWord(WORDS, 4, undefined as unknown as string)).toBe(false);
  });

  it('rejects a position outside the list and an invalid list', () => {
    expect(checkRecoveryWord(WORDS, 0, 'abandon')).toBe(false);
    expect(checkRecoveryWord(WORDS, 13, 'abandon')).toBe(false);
    expect(checkRecoveryWord(WORDS, 1.5, 'abandon')).toBe(false);
    expect(checkRecoveryWord([], 1, 'abandon')).toBe(false);
    expect(checkRecoveryWord(null as unknown as string[], 1, 'abandon')).toBe(false);
  });
});
