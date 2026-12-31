# @dfx.swiss/waystone

The three published Waystone BIP drafts in TypeScript: Pay-to-Merkle-Root outputs and spends, Wayscript, and Schnorr
signatures for secp521r1, with SHRINCS (BIP 363). **The drafts are not active on any Bitcoin network.** There a P2MR
output can be spent by anyone, so never send bitcoin to one. The only chain that enforces the rules is the DFX test
network v3, a regtest chain of patched nodes whose coins have no value. Nothing in this package broadcasts.

The package depends on no other DFX package and on no React (enforced by `.eslintrc.json` and
`src/__tests__/regtest-spend.test.ts`). `@dfx.swiss/wallet` builds its Waystone wallets on it.

## Sources

`src/sources.ts` is the one place that pins them (`WAYSTONE_SPECS`, `SHRINCS_C_SOURCE`):

| Draft                            | Commit                                                          | File                       |
| -------------------------------- | --------------------------------------------------------------- | -------------------------- |
| Waystone (P2MR)                  | `BitcoinWaystone/bips@e656aaba7c9838165a531de302e754f3c4307cac` | `bip-waystone.md`          |
| Wayscript                        | `BitcoinWaystone/bips@411ae09456b249a0410ce0a06d2600cd4137f228` | `bip-wayscript.md`         |
| Schnorr signatures for secp521r1 | `BitcoinWaystone/bips@32ad551193791e36c4aad572d3f42951129798d9` | `bip-schnorr-secp521r1.md` |
| SHRINCS (BIP 363)                | `bitcoin/bips@19e39029f73ff8a1b096ec67798d8d9675955406`         | `bip-0363.md`              |

## Outputs (`src/p2mr.ts`)

`p2mrTree` builds a script tree with its Merkle root and control blocks, `p2mrScriptPubKey` and `p2mrAddress` the
output (`OP_2 <32 bytes>`, `bc1z`, `tb1z`, `bcrt1z`). A control block is the leaf version, the whole byte, followed by the
Merkle path: there is no internal key and no parity bit, and a single leaf of Wayscript has the control block `c2`.

0xc2 (Wayscript) is the only leaf version with rules. A leaf of any other version, 0xc0 included, is spent by anyone who
knows it, so `p2mrTree` refuses to build one; test vectors pass `allowUndefinedLeafVersions`.

## Spends (`src/p2mr-spend.ts`, `src/wayscript/`)

`checkP2mrInput(tx, inputIndex, prevouts, shrincs)` applies the consensus rules of both drafts to one input and answers
the first rule that is broken. `executed: false` marks a spend that is valid only because its leaf version is undefined.
Leaf version 0xc2 runs a complete BIP 342 interpreter with the changes of Wayscript:

- **Key types.** A public key is a key type byte and the keys of its components: bit 0x01 secp256k1 (32 bytes), 0x02
  secp521r1 (66), 0x40 SHRINCS (48), in this order. The seven combinations are defined (`WAYSCRIPT_KEY_TYPES`). A
  non-empty signature under any other key type succeeds and costs nothing; an empty public key fails.
- **Signatures.** The component signatures in the same order and one hash type byte (01, 02, 03, 81, 82, 83). The
  first component signs m, each further one `hash_TapCombine(message before || signature before)`. SHRINCS uses the
  context `bitcoin0` and may be stateless or stateful.
- **Signature message** (`wayscriptSigMsg`). Epoch 0x01, the annexes of all P2MR inputs, the leaf with its Merkle path
  and the whole public key.
- **Budget.** The size of the serialized witness, without the 50 extra units of BIP 342. A check costs 50 for secp256k1,
  131 for secp521r1 and the size of the signature for SHRINCS; a hybrid costs the sum. SHRINCS alone can never exceed
  the budget, because no opcode copies a signature of its size.
- **Large elements.** The witness may hold elements of up to 6000 bytes. Above 520 bytes only the opcodes that move or
  remove an element, `OP_SIZE` and the signature opcodes accept one. A push in the script stays limited to 520 bytes.

`signWayscriptInput` signs one input for any of the seven key types. `wayscriptPublicKeyOf` and `wayscriptChecksigScript`
make the public key and the leaf script of a key. secp256k1 alone (0x01) is supported, but gives no protection against a
quantum computer; the wallet never uses it.

SHRINCS signatures are made statelessly only. A stateful counter must never be used twice, and a wallet that runs on
several devices cannot guarantee that (`WAYSTONE_UNSUPPORTED`).

## secp521r1 (`src/secp521r1/schnorr.ts`)

`secp521r1SecretKey`, `secp521r1SecretKeyFromScalar`, `secp521r1PublicKey`, `secp521r1Sign` and `secp521r1Verify` follow
the draft: 66-byte keys and 131-byte signatures with a header byte, a 256-bit challenge and the nonce function xSHA256.
`secp521r1Sign` works on its own copies of message, key and auxiliary randomness, verifies the signature before it
answers it, and wipes every byte array that held a secret. The draft lets a signer choose another nonce function; this
package has no such option, because a weak one gives the key away. Every published vector passes, those with cSHAKE128
and SHAKE128 through a test double of the internal nonce function (`src/__tests__/fixtures/secp521r1/`, unchanged).

## SHRINCS (`src/shrincs/`)

SHRINCS (BIP 363 0.2.0, a draft) is one pinned implementation: shrincs-c of 21 Fruits at
`34992dc17533c29c7f61d58eebd37ee740e4ab3a` (MIT), vendored unchanged in [`shrincs/vendor/shrincs-c`](shrincs/), with a
thin wrapper (`shrincs/waystone_shrincs.c`) compiled by `shrincs/build-wasm.sh` (wasi-sdk 25.0, pinned by SHA-256) into
a WebAssembly module without imports, embedded as `src/shrincs/shrincs-wasm.ts` (33 KB; `--check` rebuilds it and
compares byte for byte). `loadShrincs()` instantiates it once after checking its SHA-256; nothing is fetched. Keys use
the FXMSS structure {0x00, 0x01}. Each call wipes the module's input buffer and stack. In a browser, a Content Security
Policy that sets `script-src` must allow `'wasm-unsafe-eval'`. The node patch compiles the same files, so the browser and
the node run the same code.

A serialized secret key contains both roots, and signing uses them unchecked. BIP 363 therefore lets only a key sign that
equals the output of key generation for its own seed and structure. `signStateless`, and with it `signWayscriptInput` and
`signWaystoneTripleInput`, generates the key again on every call, compares all 82 bytes and refuses any other key
(`shrincs-invalid-key`).

It is checked against the authors' published vectors (`src/__tests__/fixtures/shrincs/`, their upstream SHA-256
fingerprints pinned) and against the Python reference of the pinned commit through the known-answer file below.

## The wallet's output (`src/triple/triple-leaf.ts`)

The wallet of the DFX test network v3 has one key, type 0x43 (`WAYSTONE_TRIPLE_KEY_TYPE` =
`secp256k1+secp521r1+shrincs`), in a single leaf:

- public key, 147 bytes: `43 || secp256k1 (32) || secp521r1 (66) || SHRINCS (48)`;
- leaf script, 150 bytes: `4c 93 || public key || ac`; control block `c2`;
- witness exactly `[signature, script, c2]`, no annex; signature, 5973 bytes: `BIP 340 (64) || secp521r1 (131) ||
stateless SHRINCS (5777) || 01`.

`waystoneTripleOutput`, `signWaystoneTripleInput` and `checkWaystoneTripleInput` build, sign and check it. The check
applies every consensus rule and also refuses what consensus allows but the wallet never makes. A payment has at most
8 inputs (`WAYSTONE_TRIPLE_MAX_INPUTS`; 49 466 bytes, 12 685 vB). `waystoneRegtestSpend` is the synthetic spend of the
wallet's regtest experiment: a prevout on no chain, spent through leaf 0 of two leaves.

## Known-answer vectors

`src/__tests__/fixtures/wayscript-kat.json` holds 440 cases, among them every case the Wayscript draft lists under "Test
Vectors", a valid spend of each key type and the ways each one fails. `scripts/kat/wayscript.py` writes it. One case per
line:

| Field        | Meaning                                                                                                     |
| ------------ | ----------------------------------------------------------------------------------------------------------- |
| `group`      | the area, for example `key-types`, `hybrids`, `annexes`, `budget`, `large-elements`                         |
| `name`       | unique within its group                                                                                     |
| `tx`         | the signed transaction in hex                                                                               |
| `prevouts`   | `amountSats` and `scriptPubKey` of each input's coin                                                        |
| `inputIndex` | the P2MR input the case is about; in every case each other input is valid                                   |
| `valid`      | whether that input, and so a block with the transaction, is valid under the drafts                          |
| `error`      | the rule an invalid input breaks first, as `P2mrSpendError` names it; a node may word or order it otherwise |

`funding.tx` is a coinbase transaction for block 1 whose outputs are all the coins the cases spend. A regtest chain that
has it as block 1 and 100 blocks on top can replay every case unchanged, each as one block proposal. The group `bip141` is
a rule of BIP 141, not of the drafts. `signing` has, for each key type, the secret keys, public key, script, address,
`sigMsg` (with its epoch byte), `sigHash` and the signature with 32 zero bytes of auxiliary randomness.

What is independent of what:

- The script shares no code with this package. BIP 340, the secp521r1 scheme and SHRINCS come from the three Python
  references, each checked against its SHA-256; transactions, trees, messages and hybrids are written from the text of
  the drafts. A verdict is stated where a case is built, never computed.
- SHRINCS is Python there and C (WebAssembly) here. The elliptic curves are Python there and `@noble/curves` here.
- `judge` runs a third implementation over the file, the Python interpreter in `harness/regtest-node/reference`, which has
  the same Python references for secp521r1 and SHRINCS but its own BIP 340. It agrees on all 431 cases it can judge; it
  leaves out the scriptSig case, OP_RIPEMD160 with OP_HASH160, and OP_CHECKSEQUENCEVERIFY.
- The patched node replayed the whole file and agreed on all 440 cases, and this package agreed on all 314 cases of the
  node's own scenario, 125 of them valid and mined (waystoneinfo/waystone.info at `1e9568f5`, this package at
  `3c29cfb9`). In the same run the node's code passed every published secp521r1 vector: 103 of 103 signatures and 13 of
  13 points. The node runs the same SHRINCS C sources as this package, so for SHRINCS it is no independent check.

```bash
BIPS=...        # bitcoin/bips at the commit above
SECP521R1=...   # bip-schnorr-secp521r1/ of the draft
python3 -I scripts/kat/wayscript.py generate $BIPS $SECP521R1 > src/__tests__/fixtures/wayscript-kat.json
python3 -I scripts/kat/wayscript.py regtest $BIPS $SECP521R1 > src/__tests__/fixtures/waystone-regtest-kat.json
python3 -I scripts/kat/wayscript.py judge src/__tests__/fixtures/wayscript-kat.json harness/regtest-node/reference
```

The tests (`npm test`) have a 100 % coverage gate.

## Regtest node, live harness and explorer snapshot (opt-in)

[`harness/regtest-node/`](harness/regtest-node/README.md) builds Bitcoin Core with a patch that makes one isolated
regtest node enforce the rules. [`harness/live/`](harness/live/README.md) runs the whole passkey wallet path on one
disposable machine, every listener on 127.0.0.1: the patched node and the local explorer, wallet-api and its sync
service, front-api and the app, driven by Playwright in Chromium; its [operator guide](harness/live/OPERATOR.md) covers
setup, health checks, use, reset and teardown. [`harness/explorer-snapshot/`](harness/explorer-snapshot/README.md) makes
a static, offline copy of the blocks and transactions of one run. None of them is part of `npm test` or published (`files`
holds only `dist`).

**Copied, never edited here.** `harness/regtest-node`, `harness/fixtures`, `harness/explorer`, `harness/site` and
`harness/sources.json` are written in [waystoneinfo/waystone.info](https://github.com/waystoneinfo/waystone.info) and are
an unchanged copy of its commit `d3433d189ae8fee24c6a007c383a591c503d4f4d`, file modes included. A change is made there
and copied here as a whole, with the new commit named in this line. Commands in these files start at the directory that
holds `harness/`, which is `packages/waystone` here; `npm ci` belongs to the root of this repository.

```bash
npm ci && npx lerna run build --scope @dfx.swiss/waystone   # at the root; the site's tests load the built package
bash packages/waystone/harness/site/test/run.sh             # the site's code, 100 % coverage
bash packages/waystone/harness/explorer/test/run.sh         # the explorer patch on the pinned mempool source
cd packages/waystone
WAYSTONE_HARNESS=1 WAYSTONE_LIBRARY=$PWD bash harness/regtest-node/run.sh   # node and package, both directions
```
