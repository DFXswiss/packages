import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeSegwitAddress, encodeSegwitAddress, encodeWords, segwitScript } from '../lib/bech32.mjs';

const hex = (bytes) => Buffer.from(bytes).toString('hex');

test('BIP-350 valid addresses decode to their output scripts', () => {
  const vectors = [
    ['BC1QW508D6QEJXTDG4Y5R3ZARVARY0C5XW7KV8F3T4', 'bc', '0014751e76e8199196d454941c45d1b3a323f1433bd6'],
    [
      'tb1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3q0sl5k7',
      'tb',
      '00201863143c14c5166804bd19203356da136c985678cd4d27a1b8c6329604903262',
    ],
    [
      'bc1pw508d6qejxtdg4y5r3zarvary0c5xw7kw508d6qejxtdg4y5r3zarvary0c5xw7kt5nd6y',
      'bc',
      '5128751e76e8199196d454941c45d1b3a323f1433bd6751e76e8199196d454941c45d1b3a323f1433bd6',
    ],
    ['BC1SW50QGDZ25J', 'bc', '6002751e'],
    ['bc1zw508d6qejxtdg4y5r3zarvaryvaxxpcs', 'bc', '5210751e76e8199196d454941c45d1b3a323'],
    [
      'bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0',
      'bc',
      '512079be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798',
    ],
  ];
  for (const [address, hrp, script] of vectors) {
    const decoded = decodeSegwitAddress(address, hrp);
    assert.ok(decoded, address);
    assert.equal(hex(segwitScript(decoded.version, decoded.program)), script);
    assert.equal(encodeSegwitAddress(hrp, decoded.version, decoded.program), address.toLowerCase());
  }
});

test('invalid addresses are refused', () => {
  const invalid = [
    ['tc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vq5zuyut', 'bc'], // wrong hrp
    ['bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqh2y7hd', 'bc'], // bech32 checksum for v1
    ['tb1z0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqglt7rf', 'tb'], // bech32 checksum for v2
    ['BC1S0XLXVLHEMJA6C4DQV22UAPCTQUPFHLXM9H8Z3K2E72Q4K9HCZ7VQ54WELL', 'bc'], // bech32 checksum for v16
    ['bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kemeawh', 'bc'], // bech32m checksum for v0
    ['tb1q0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vq24jc47', 'tb'], // bech32m checksum for v0
    ['bc1rw5uspcuh', 'bc'], // program too short
    ['bc10w508d6qejxtdg4y5r3zarvary0c5xw7kw508d6qejxtdg4y5r3zarvary0c5xw7kw5rljs90', 'bc'], // program too long
    ['BC1QR508D6QEJXTDG4Y5R3ZARVARYV98GJ9P', 'bc'], // v0 with 16 bytes
    ['bc1p38j9r5y49hruaue7wxjce0updqjuyyx0kh56v8s25huc6995vvpql3jow4', 'bc'], // invalid character
    ['BC130XLXVLHEMJA6C4DQV22UAPCTQUPFHLXM9H8Z3K2E72Q4K9HCZ7VQ7ZWS8R', 'bc'], // version 17
    ['bc1pw5dgrnzv', 'bc'], // too short
    ['bc1gmk9yu', 'bc'], // empty data
    ['bc1QW508D6QEJXTDG4Y5R3ZARVARY0C5XW7KV8F3T4', 'bc'], // mixed case
    [42, 'bc'],
    ['bc1' + 'q'.repeat(90), 'bc'],
  ];
  for (const [address, hrp] of invalid) assert.equal(decodeSegwitAddress(address, hrp), undefined, String(address));
});

test('padding: non-zero bits or a whole extra group are refused even with a valid checksum', () => {
  const words = [...Buffer.alloc(32, 1)].reduce(
    (acc, byte) => {
      acc.bits = (acc.bits << 8) | byte;
      acc.n += 8;
      while (acc.n >= 5) {
        acc.n -= 5;
        acc.out.push((acc.bits >> acc.n) & 31);
      }
      acc.bits &= (1 << acc.n) - 1;
      return acc;
    },
    { bits: 0, n: 0, out: [] },
  ).out;
  // 32 bytes are 51 words and 1 bit (here 1), padded with 4 zero bits: the last word is 0b10000.
  const good = encodeWords('bcrt', [2, ...words, 16]);
  assert.equal(good, encodeSegwitAddress('bcrt', 2, Buffer.alloc(32, 1)));
  assert.ok(decodeSegwitAddress(good, 'bcrt'));
  assert.equal(decodeSegwitAddress(encodeWords('bcrt', [2, ...words, 17]), 'bcrt'), undefined);
  assert.equal(decodeSegwitAddress(encodeWords('bcrt', [2, ...words, 16, 0, 0]), 'bcrt'), undefined);
});

test('regtest addresses: P2MR (version 2) round trip', () => {
  const program = new Uint8Array(32).fill(7);
  const address = encodeSegwitAddress('bcrt', 2, program);
  assert.match(address, /^bcrt1z/);
  const decoded = decodeSegwitAddress(address, 'bcrt');
  assert.equal(decoded.version, 2);
  assert.deepEqual(decoded.program, program);
  assert.equal(decodeSegwitAddress(address, 'bc'), undefined);
  assert.equal(hex(segwitScript(0, new Uint8Array(20))), `0014${'00'.repeat(20)}`);
});
