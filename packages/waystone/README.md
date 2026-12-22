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

## Waystone v2: the DFX test network v2 (secp256k1 + secp521r1 + SHRINCS)

The one key type of the DFX test network v2 (experimental encoding, not Bitcoin consensus), `WAYSTONE_TRIPLE_KEY_TYPE`
= `secp256k1+secp521r1+shrincs`, flag and `key_version` 0xa7:

- P2MR output of a single leaf 0xc2, control block `c3`; the leaf script (150 bytes) is
  `4c 93 a7 || x-only secp256k1 (32) || x-only secp521r1 (66) || SHRINCS (48) || ac` (`waystoneTripleLeafScript`,
  `waystoneTripleOutput`, `parseWaystoneTripleLeaf`).
- Witness exactly `[signature, script, c3]`, no annex. Signature 5973 bytes: BIP-340 (64) || secp521r1 Schnorr (131,
  `p521DemoSign`) || SHRINCS stateless (5777) || `01`. The first two sign the BIP-341/342 signature hash with
  SIGHASH_ALL and `key_version` 0xa7 (`waystoneTripleSigHash`); SHRINCS signs `sighash || BIP-340 signature || secp521r1
  signature` with the context `DFX/Waystone/v2`, which binds both. All three are required
  (`signWaystoneTripleInput`, `checkWaystoneTripleInput`); there is no other path. At most 8 inputs per payment of the
  wallet (`WAYSTONE_TRIPLE_MAX_INPUTS`; 49 466 bytes, 12 685 vB).

SHRINCS (draft BIP 363 0.2.0) is one pinned implementation: shrincs-c of 21 Fruits at
`34992dc17533c29c7f61d58eebd37ee740e4ab3a` (MIT), vendored unchanged in [`shrincs/vendor/shrincs-c`](shrincs/), with a
thin wrapper (`shrincs/waystone_shrincs.c`) compiled by `shrincs/build-wasm.sh` (wasi-sdk 25.0, pinned by SHA-256) into
a WebAssembly module without imports, embedded as `src/shrincs/shrincs-wasm.ts` (33 KB; `--check` rebuilds it and
compares byte for byte). `loadShrincs()` instantiates it once after checking its SHA-256; nothing is fetched. Keys use
the FXMSS structure {0x00, 0x01} and only the stateless path signs, so no signing state exists. Each call wipes the
module's input buffer and stack. In a browser, a Content Security Policy that sets `script-src` must allow
`'wasm-unsafe-eval'`. The node patch compiles the same files, so the browser and the node run the same code.

It is checked against the authors' published vectors (`src/__tests__/fixtures/shrincs/`, their upstream SHA-256
fingerprints pinned), which the pinned reference `SHRINCS/bips@19e39029f73ff8a1b096ec67798d8d9675955406`
(`bip-0363/impl/shrincs.py`) regenerates byte for byte.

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
- `src/__tests__/fixtures/shrincs/`: the SHRINCS authors' `keygen.csv` and `signatures_valid.csv`, unchanged.
- `src/__tests__/fixtures/waystone-v2-triple-kat.json`: the shared known-answer file of Waystone v2 for this package,
  wallet-api and the app (keys, scripts, addresses, spends of 1 to 8 inputs with signature hashes, sizes and signed
  transactions, and every negative case with its expected refusal), written by `scripts/kat/waystone-v2-triple.mjs`.
  `python3 -I scripts/kat/shrincs-crosscheck.py <bips>/bip-0363/impl src/__tests__/fixtures/waystone-v2-triple-kat.json`
  checks every SHRINCS key and signature in it with the pinned reference; the node harness mines its spends and
  refuses its negative cases.
- `src/__tests__/fixtures/waystone-v2-triple-isolated-kat.json`: a valid control and, for each of the secp256k1,
  secp521r1 and SHRINCS checks, cases that break only that check while the other two stay valid (a changed secp256k1
  or secp521r1 signature carries a SHRINCS signature over it), as witnesses of input 0 of the one-input spend of the
  shared file, written by the same script with the same test keys. The node harness refuses the same constructions.
