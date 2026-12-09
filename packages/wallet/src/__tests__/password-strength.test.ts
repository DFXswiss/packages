import { PASSWORD_MIN_LENGTH, passwordStrength } from '../index';

describe('passwordStrength', () => {
  it.each([
    ['', 'too-short'],
    ['short', 'too-short'],
    ['a'.repeat(PASSWORD_MIN_LENGTH - 1), 'too-short'],
    // NFKC folds the ligature "ﬁ" into two characters, as checkNewPassword counts them: ten, not five.
    ['ﬁ'.repeat(5), 'weak'],
    ['ﬁ'.repeat(5) + 'x'.repeat(4), 'weak'],
    ['aaaaaaaaaaaaaaaaaaaa', 'weak'],
    ['abababababababab12', 'weak'],
    ['abcdefghij', 'weak'],
    ['abcdefghijklm', 'weak'],
    ['abcdefghijklmn', 'fair'],
    ['Abcdefghij', 'fair'],
    ['Abcdefgh1!', 'fair'],
    ['abcdefghijklmno1', 'strong'],
    ['Abcdefgh123!', 'strong'],
    ['correct horse battery', 'strong'],
    ['Grüezi Zürich 2026', 'strong'],
  ])('rates %j as %s', (password, strength) => {
    expect(passwordStrength(password)).toBe(strength);
  });

  it('rates a value that is not a string as too short', () => {
    expect(passwordStrength(undefined as unknown as string)).toBe('too-short');
    expect(passwordStrength(12345678901 as unknown as string)).toBe('too-short');
  });
});
