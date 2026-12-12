import { bech32 } from '@scure/base';
import { BOLT11_MAX_LENGTH, BOLT11_MIN_DATA_WORDS, decodeBolt11, msatToSats } from '../../spark/device/bolt11';
import { WalletError } from '../../util/errors';
import { BOLT11_250K, BOLT11_DONATION, invoiceWithPrefix as withPrefix } from './bolt11-vectors';

function expectInvalid(text: unknown): void {
  let error: unknown;
  try {
    decodeBolt11(text as string);
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(WalletError);
  expect((error as WalletError).code).toBe('invalid-bolt11');
}

describe('BOLT11 amount on the device', () => {
  it('reads an invoice without amount', () => {
    expect(decodeBolt11(BOLT11_DONATION)).toEqual({ invoice: BOLT11_DONATION });
  });

  it('reads the amount of the 2500u example (250000 sats)', () => {
    const info = decodeBolt11(BOLT11_250K);
    expect(info.amountMsat).toBe(BigInt(250_000_000));
    expect(msatToSats(info.amountMsat as bigint)).toBe(250_000);
  });

  it('accepts upper case and a lightning: prefix and returns the normalized invoice', () => {
    expect(decodeBolt11(`  LIGHTNING:${BOLT11_250K.toUpperCase()} `).invoice).toBe(BOLT11_250K);
  });

  it.each([
    ['lnbc1', BigInt(100_000_000_000)],
    ['lnbc20m', BigInt(2_000_000_000)],
    ['lnbc7u', BigInt(700_000)],
    ['lnbc15n', BigInt(1_500)],
    ['lnbc10p', BigInt(1)],
  ])('converts the amount of %s to millisatoshis', (prefix, msat) => {
    expect(decodeBolt11(withPrefix(prefix)).amountMsat).toBe(msat);
  });

  it.each([
    ['regtest', 'lnbcrt10u'],
    ['testnet', 'lntb10u'],
    ['signet', 'lntbs10u'],
    ['a sub-millisatoshi amount', 'lnbc11p'],
    ['a zero amount', 'lnbc0u'],
    ['a leading zero', 'lnbc01u'],
    ['an unknown multiplier', 'lnbc10k'],
    ['a multiplier without amount', 'lnbcu'],
  ])('refuses %s', (_label, prefix) => {
    expectInvalid(withPrefix(prefix));
  });

  it('refuses a broken checksum, text that is not bech32, a non-string and an overlong invoice', () => {
    expectInvalid(`${BOLT11_DONATION.slice(0, -1)}q`);
    expectInvalid('not an invoice');
    expectInvalid(42);
    expectInvalid(`lnbc1${'q'.repeat(BOLT11_MAX_LENGTH)}`);
  });

  it('accepts the longest invoice wallet-api accepts and refuses one character more', () => {
    const atLimit = bech32.encode('lnbc', Array(BOLT11_MAX_LENGTH - 'lnbc1'.length - 6).fill(0), false);
    expect(atLimit).toHaveLength(BOLT11_MAX_LENGTH);
    expect(decodeBolt11(atLimit).invoice).toBe(atLimit);
    expectInvalid(bech32.encode('lnbc', Array(BOLT11_MAX_LENGTH - 'lnbc1'.length - 5).fill(0), false));
  });

  it('refuses a checksum-valid invoice with fewer data words than wallet-api requires', () => {
    const words = (count: number) => Array(count).fill(0);
    const shortest = bech32.encode('lnbc', words(BOLT11_MIN_DATA_WORDS - 6), BOLT11_MAX_LENGTH);
    expect(decodeBolt11(shortest).invoice).toBe(shortest);
    expectInvalid(bech32.encode('lnbc', words(BOLT11_MIN_DATA_WORDS - 7), BOLT11_MAX_LENGTH));
  });

  it('rounds a fraction of a sat up and refuses amounts beyond safe integers', () => {
    expect(msatToSats(BigInt(1))).toBe(1);
    expect(msatToSats(BigInt(1000))).toBe(1);
    expect(msatToSats(BigInt(1001))).toBe(2);
    expect(() => msatToSats(BigInt(Number.MAX_SAFE_INTEGER) * BigInt(1000) + BigInt(1000))).toThrow(WalletError);
  });
});
