import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DRAFTS, GENESIS_HASH, NETWORK_NAME, RULES_VERSION } from '../lib/network.mjs';
import { WrongNodeError, nextSubsidySats, requireNetworkNode } from '../lib/node-check.mjs';
import { KEY_TYPES } from '../lib/wayscript.mjs';

const REGTEST_GENESIS = '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206';
const node = (info, genesis = GENESIS_HASH) => {
  const chain = { chain: 'regtest', waystone_rules_version: 3, blocks: 7, ...info };
  return async (method, params) => {
    if (method === 'getblockchaininfo') return chain;
    assert.deepEqual([method, params], ['getblockhash', [0]]);
    return genesis;
  };
};

test('requireNetworkNode: this network passes; every other node is refused and each difference named', async () => {
  assert.equal((await requireNetworkNode(node())).blocks, 7);
  const refused = (rpc, message) => assert.rejects(requireNetworkNode(rpc), { constructor: WrongNodeError, message });
  // the earlier network: standard regtest genesis, no rules version in the answer
  await refused(
    node({ waystone_rules_version: undefined, waystone_experimental: true }, REGTEST_GENESIS),
    `wrong node: waystone_rules_version undefined instead of 3, genesis ${REGTEST_GENESIS} instead of ${GENESIS_HASH}`,
  );
  await refused(node({ waystone_rules_version: 0 }), 'wrong node: waystone_rules_version 0 instead of 3');
  await refused(node({ chain: 'main' }), 'wrong node: chain main instead of regtest');
  await assert.rejects(
    requireNetworkNode(async () => {
      throw new Error('connect ECONNREFUSED');
    }),
    (error) => !(error instanceof WrongNodeError) && /ECONNREFUSED/.test(error.message),
  );
});

test('nextSubsidySats: the outputs of the coinbase of a block that is assembled, not submitted', async () => {
  const rpc = (values) => async (method, params) => {
    if (method === 'generateblock') {
      assert.deepEqual(params, ['addr', [], false]);
      return { hash: 'h', hex: `${'00'.repeat(80)}01c0ffee` };
    }
    assert.deepEqual([method, params], ['decoderawtransaction', ['c0ffee']]);
    return { vout: values.map((value) => ({ value })) };
  };
  assert.equal(await nextSubsidySats(rpc([50, 0]), 'addr'), 5_000_000_000);
  assert.equal(await nextSubsidySats(rpc([0.00000001, 0]), 'addr'), 1);
  assert.equal(await nextSubsidySats(rpc([0, 0]), 'addr'), 0);
});

test('the network and its drafts are those of ../sources.json', () => {
  const sources = JSON.parse(readFileSync(new URL('../../sources.json', import.meta.url), 'utf8'));
  assert.equal(sources.network, NETWORK_NAME);
  assert.equal(sources.rulesVersion, RULES_VERSION);
  assert.deepEqual(
    Object.entries(DRAFTS).map(([name, { title, commit, url }]) => [name, title, commit, url]),
    Object.entries(sources.drafts).map(([name, { title, repository, commit, file }]) => [
      name,
      title,
      commit,
      `https://github.com/${repository}/blob/${commit}/${file}`,
    ]),
  );
});

test('the seven key types of Wayscript with their sizes', () => {
  assert.deepEqual(
    KEY_TYPES.map((key) => [key.type, key.components, key.publicKeyBytes, key.signatureBytes]),
    [
      ['0x01', 'secp256k1', 33, 65],
      ['0x02', 'secp521r1', 67, 132],
      ['0x03', 'secp256k1 + secp521r1', 99, 196],
      ['0x40', 'SHRINCS', 49, 5778],
      ['0x41', 'secp256k1 + SHRINCS', 81, 5842],
      ['0x42', 'secp521r1 + SHRINCS', 115, 5909],
      ['0x43', 'secp256k1 + secp521r1 + SHRINCS', 147, 5973],
    ],
  );
});
