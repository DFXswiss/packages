# @dfx.swiss/waystone

BIP-360 Pay-to-Merkle-Root (P2MR) for regtest experiments with the output type of the Waystone proposal
([Delving Bitcoin](https://delvingbitcoin.org/t/waystone-bitcoin-cryptography-upgrade-proposal/3789)), and an
**experimental offline Waystone signing demo**. No part of this package claims consensus, relay or interoperability:
neither P2MR nor Waystone is active on any Bitcoin network, and nothing here broadcasts.

The package depends on no other DFX package and on no React (enforced by `.eslintrc.json` and
`src/__tests__/regtest-spend.test.ts`). `@dfx.swiss/wallet` uses it for the passkey wallet's experiment
(`WaystoneRegtestExperiment`, `runWaystoneOfflineDemo`); an app uses those through `@dfx.swiss/wallet`.

## Specified: BIP-360 P2MR

Pinned to BIP-360 version 0.13.0 at `bitcoin/bips@01b72c1d9261c9c8fef2708387824180c217ee4f` (`P2MR_SPEC`).

- `p2mrTree`, `p2mrOutput`, `p2mrLeafHash`, `p2mrScriptPubKey`, `p2mrAddress`, `decodeP2mrAddress`,
  `verifyP2mrControlBlock`: leaf and branch hashes, Merkle root, control blocks (`leafVersion | 1` and the Merkle path,
  no internal key), `OP_2 <32 bytes>`, bech32m witness version 2 (`bc1z`, `tb1z`, `bcrt1z`).
- `parseRawTx`, `serializeRawTx`: a minimal BIP-144 codec that refuses what it does not understand.
- `p2mrSigMsg`, `p2mrSigHash`, `signP2mrChecksigLeaf`: the BIP-341 signature message with the BIP-342 extension, as
  BIP-360 prescribes, and BIP-340 signing.
- `checkP2mrInput`: BIP-360 "Script Validation" step by step. It executes only `OP_PUSHBYTES_32 <key> OP_CHECKSIG` under
  leaf version 0xc0; any other leaf version or script is refused (`unsupported-leaf-version`, `unsupported-script`)
  instead of judged. `checkP2mrWitness` takes another leaf executor.
- `waystoneRegtestSpend`, `syntheticRegtestSpend`: the synthetic regtest spend of the wallet experiment (a prevout on no
  chain, 100000 sats; 99000 back to the same output and an OP_RETURN marker). wallet-api builds the same spend.

Not specified, so refused on this path (`WAYSTONE_UNSUPPORTED`): the Waystone leaf type and its key-type prefix bytes,
secp521r1 Schnorr, SHRINCS, hybrid keys, consensus.

## Experimental offline signing demo (assumptions, not Waystone)

`signWaystoneDemo({ keyType, secp256k1SecretKey, secp521r1SecretKey })` shows the shape of a Waystone spend where the
proposal has no rules yet. Its report is labelled `experimental-offline-demo` with `interoperable: false` and
`consensus: false`: it agrees only with itself. It makes no request and builds regtest addresses only; it takes synthetic
keys from its caller and neither stores nor changes them. Key types `secp521r1` and `secp256k1+secp521r1`; SHRINCS is not
part of it. The assumptions are listed in `WAYSTONE_DEMO_ASSUMPTIONS`:

- leaf version 0xc2 (the CHECKSIGMUX draft, pqc-workgroup/CHECKSIGMUX@81bcdb21, which defines no scheme flag);
- placeholder prefix bytes 0xa1 (secp521r1) and 0xa3 (secp256k1 + secp521r1);
- `p521DemoSign` / `p521DemoVerify`: BIP-340 transferred to P-521 with SHAKE256 tagged hashes (98 bytes, reduced
  modulo n), 66-byte x-only keys and `r || s` packed into 131 bytes; no standard;
- a hybrid signature is the BIP-340 signature followed by the P-521 one, both over the same signature hash;
- `key_version` of the signature message is the prefix byte; every signature ends with an explicit hash type.

The same signing serves any transaction: `waystoneDemoPublicKey(keys)`, `waystoneDemoLeaves(keyType, publicKey)` (leaf 0
the demo leaf, leaf 1 the same after `144 OP_CHECKSEQUENCEVERIFY OP_DROP`, both 0xc2), `waystoneDemoSignature(keys,
sigHash)` and `signWaystoneDemoInput({ tx, inputIndex, prevouts, script, keys })` (the signature of one input through a
demo leaf, SIGHASH_ALL, `key_version` = prefix byte). The wallet's live regtest path (`WaystoneLiveWallet` of
`@dfx.swiss/wallet`) and the node harness sign with them.

Each run checks its own witness and changed witnesses (tampered signatures, another hash type, a truncated signature, a
tampered Merkle path), which must all be refused.

## Experimental regtest node (opt-in)

[`harness/regtest-node/`](harness/regtest-node/README.md) builds Bitcoin Core 31.3 with a patch that makes one isolated,
ephemeral regtest node enforce exactly these rules (BIP-360 P2MR with leaf 0xc0, the demo leaf 0xc2), and proves on it
that a valid spend of each key type is mined and the same block with a tampered signature is rejected by block
validation, while vanilla rules would accept it. Its `getblockchaininfo` answers `waystone_experimental` (true only while
the rules are on). Experimental rules, not Bitcoin consensus; not part of `npm test` and
not published (`files` holds only `dist`).

## Live end-to-end harness and explorer snapshot (opt-in)

[`harness/live/`](harness/live/README.md) runs the whole passkey wallet path on one disposable machine, every listener
on 127.0.0.1: the patched node and the local explorer, wallet-api and its sync service, front-api and the app, driven
by Playwright in Chromium; its [operator guide](harness/live/OPERATOR.md) covers setup, health checks, use, reset and
teardown. [`harness/explorer-snapshot/`](harness/explorer-snapshot/README.md) is a static, offline copy of the blocks
and transactions of one run. Experimental rules, regtest only; neither is part of `npm test` or published.

## Tests and vectors

```bash
npm ci
cd packages/waystone && npm test        # 100 % coverage gate
python3 -I scripts/kat/waystone-regtest.py   # recomputes the known-answer vector from the reference implementations
```

- `src/__tests__/fixtures/bip360/`: the BIP-360 vectors, unchanged (SHA-256 pinned, kept out of Prettier by
  `.prettierignore`).
- `src/__tests__/fixtures/waystone-regtest-kat.json`: a known-answer vector of the synthetic regtest spend computed by
  `scripts/kat/waystone-regtest.py` with the BIP-340 and BIP-360 reference implementations at the pinned commit.
- The demo is covered by local round-trip and negative tests (`src/__tests__/demo.test.ts`); it has no external vectors.
