# @dfx.swiss/waystone

The three published Waystone BIP drafts in TypeScript: Pay-to-Merkle-Root outputs and spends, Wayscript, and Schnorr
signatures for secp521r1, with SHRINCS (BIP 363). **The drafts are not active on any Bitcoin network.** There a P2MR
output can be spent by anyone, so never send bitcoin to one. The only chain that enforces the rules is the test network
of waystone.info, whose coins have no value. Nothing in this package broadcasts.

**The standard is defined at <https://waystone.info/standard/>**, by the repository
[waystoneinfo/waystone.info](https://github.com/waystoneinfo/waystone.info) alone: the drafts and their commits, the
rules, the key types with their sizes and costs, and the chain. This package implements that definition and defines
nothing of it. Where the two differ, waystone.info is right and the package has a defect.

The package depends on no other DFX package and on no React (enforced by `.eslintrc.json` and
`src/__tests__/regtest-spend.test.ts`). `@dfx.swiss/wallet` builds its Waystone wallets on it.

## What is copied from waystone.info

`scripts/waystone-info.mjs` copies four files of one commit, byte for byte, into `src/__tests__/fixtures/`:
`harness/sources.json` (the machine-readable definition), the transactions of the network's own scenario and the two
files with the published secp521r1 vectors. [`manifest.json`](src/__tests__/fixtures/waystone.info/manifest.json) names
the commit and the SHA-256 of each file. `src/__tests__/waystone-info.test.ts` compares every value of the definition
that the code holds, also the commits in `src/sources.ts` (`WAYSTONE_SPECS`, `SHRINCS_C_SOURCE`), and checks every
transaction of the scenario. Neither the tests nor an install use the network.

To follow a new version of the standard, renew the copies from a Git checkout of waystone.info and adapt the code until
the tests pass:

```bash
node scripts/waystone-info.mjs ../waystone.info            # the files of its HEAD, or of a commit named after it
node scripts/waystone-info.mjs ../waystone.info --check    # are the copies the files of the commit in the manifest?
```

## Outputs (`src/p2mr.ts`)

`p2mrTree` builds a script tree with its Merkle root and control blocks, `p2mrScriptPubKey` and `p2mrAddress` the output
and its address. `p2mrTree` refuses a leaf version without rules, because anyone who knows such a leaf can spend it; test
vectors pass `allowUndefinedLeafVersions`.

## Spends (`src/p2mr-spend.ts`, `src/wayscript/`)

`checkP2mrInput(tx, inputIndex, prevouts, shrincs)` applies the consensus rules to one input, with a complete interpreter
for Wayscript, and answers the first rule that is broken. `executed: false` marks a spend that is valid only because its
leaf version is undefined.

`signWayscriptInput` signs one input for any of the seven key types (`WAYSCRIPT_KEY_TYPES`). `wayscriptPublicKeyOf` and
`wayscriptChecksigScript` make the public key and the leaf script of a key, `wayscriptSigMsg` and `wayscriptSigHash` the
message. secp256k1 alone (0x01) is supported, but gives no protection against a quantum computer; the wallet never uses
it for an output that holds coins.

SHRINCS signatures are made statelessly only. A stateful counter must never be used twice, and a wallet that runs on
several devices cannot guarantee that (`WAYSTONE_UNSUPPORTED`).

## secp521r1 (`src/secp521r1/schnorr.ts`)

`secp521r1SecretKey`, `secp521r1SecretKeyFromScalar`, `secp521r1PublicKey`, `secp521r1Sign` and `secp521r1Verify` follow
the draft, with the nonce function xSHA256. `secp521r1Sign` works on its own copies of message, key and auxiliary
randomness, verifies the signature before it answers it, and wipes every byte array that held a secret. The draft lets a
signer choose another nonce function; this package has no such option, because a weak one gives the key away. Every
published vector passes, those with cSHAKE128 and SHAKE128 through a test double of the internal nonce function
(`src/__tests__/fixtures/secp521r1/`, unchanged).

## SHRINCS (`src/shrincs/`)

SHRINCS (BIP 363, a draft) is one implementation: shrincs-c of 21 Fruits (MIT) at the commit the node of waystone.info
uses (`SHRINCS_C_SOURCE`), vendored unchanged in [`shrincs/vendor/shrincs-c`](shrincs/), with a thin wrapper
(`shrincs/waystone_shrincs.c`) compiled by `shrincs/build-wasm.sh` (wasi-sdk 25.0, pinned by SHA-256) into a WebAssembly
module without imports, embedded as `src/shrincs/shrincs-wasm.ts` (33 KB; `--check` rebuilds it and compares byte for
byte). `loadShrincs()` instantiates it once after checking its SHA-256; nothing is fetched. Keys use the FXMSS structure
{0x00, 0x01}. Each call wipes the module's input buffer and stack. In a browser, a Content Security Policy that sets
`script-src` must allow `'wasm-unsafe-eval'`. The node patch compiles the same files, so the browser and the node run
the same code.

A serialized secret key contains both roots, and signing uses them unchecked. BIP 363 therefore lets only a key sign that
equals the output of key generation for its own seed and structure. `signStateless`, and with it `signWayscriptInput` and
`signWaystoneTripleInput`, generates the key again on every call, compares all 82 bytes and refuses any other key
(`shrincs-invalid-key`).

It is checked against the authors' published vectors (`src/__tests__/fixtures/shrincs/`, their upstream SHA-256
fingerprints pinned) and against the Python reference of BIP 363 through the known-answer file below.

## The wallet's output (`src/triple/triple-leaf.ts`)

The wallet uses one key in a single leaf, the wallet profile of the standard (`WAYSTONE_TRIPLE_KEY_TYPE` =
`secp256k1+secp521r1+shrincs`): all three signatures are required.

`waystoneTripleOutput`, `signWaystoneTripleInput` and `checkWaystoneTripleInput` build, sign and check it. The check
applies every consensus rule and also refuses what consensus allows but the wallet never makes: an annex, another hash
type, a stateful SHRINCS signature. A payment has at most 8 inputs, a limit of this package
(`WAYSTONE_TRIPLE_MAX_INPUTS`; 49 466 bytes, 12 685 vB). `waystoneRegtestSpend` is the synthetic spend of the wallet's
regtest experiment: a prevout on no chain, spent through leaf 0 of two leaves.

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
- `judge` runs a third implementation over the file, the Python interpreter in `harness/regtest-node/reference` of
  waystone.info, which has the same Python references for secp521r1 and SHRINCS but its own BIP 340. It agrees on all
  431 cases it can judge; it leaves out the scriptSig case, OP_RIPEMD160 with OP_HASH160, and OP_CHECKSEQUENCEVERIFY.
- The patched node replayed the whole file and agreed on all 440 cases (waystoneinfo/waystone.info at `1e9568f5`, this
  package at `3c29cfb9`). The transactions of the node's own scenario are part of the tests of this package
  (`src/__tests__/waystone-info.test.ts`). The node runs the same SHRINCS C sources as this package, so for SHRINCS it
  is no independent check.

```bash
BIPS=...            # bitcoin/bips at the commit of WAYSTONE_SPECS.shrincs
SECP521R1=...       # bip-schnorr-secp521r1/ of the draft
WAYSTONE_INFO=...   # a checkout of waystoneinfo/waystone.info
python3 -I scripts/kat/wayscript.py generate $BIPS $SECP521R1 > src/__tests__/fixtures/wayscript-kat.json
python3 -I scripts/kat/wayscript.py regtest $BIPS $SECP521R1 > src/__tests__/fixtures/waystone-regtest-kat.json
python3 -I scripts/kat/wayscript.py judge src/__tests__/fixtures/wayscript-kat.json $WAYSTONE_INFO/harness/regtest-node/reference
```

The tests (`npm test`) have a 100 % coverage gate.

## Live harness and explorer snapshot (opt-in)

[`harness/live/`](harness/live/README.md) runs the whole passkey wallet path on one disposable machine, every listener on
127.0.0.1: the node and the explorer of waystone.info, wallet-api and its sync service, front-api and the app, driven by
Playwright in Chromium; its [operator guide](harness/live/OPERATOR.md) covers setup, health checks, use, reset and
teardown. [`harness/explorer-snapshot/`](harness/explorer-snapshot/README.md) makes a static, offline copy of the blocks
and transactions of one run. Neither is part of `npm test` or published (`files` holds only `dist`).

The node, its patch, the explorer and the site are code of
[waystoneinfo/waystone.info](https://github.com/waystoneinfo/waystone.info); this repository holds no copy. The live
harness fetches the commit the manifest names (`harness/live/waystone-info.sh`). That repository also runs its node
against a build of this package, both directions:

```bash
npm ci && npx lerna run build --scope @dfx.swiss/waystone   # at the root of this repository
cd ../waystone.info                                         # a checkout of waystoneinfo/waystone.info
WAYSTONE_HARNESS=1 WAYSTONE_LIBRARY=<packages>/packages/waystone bash harness/regtest-node/run.sh
```
