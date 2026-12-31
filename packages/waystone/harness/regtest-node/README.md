# Waystone regtest node (rules version 3)

**Draft rules, not Bitcoin consensus. The coins of this chain have no value.** `waystone-experimental-v31.3.patch`
makes an isolated Bitcoin Core 31.3 regtest node enforce the published BIP drafts for Waystone (P2MR), Wayscript, Schnorr
signatures for secp521r1 and SHRINCS (BIP 363), at the commits in [`../sources.json`](../sources.json). None of them is
active on any Bitcoin network, and each draft may still change.

## Interface

- **Start option:** `-waystoneexperimental=1`, for regtest only. Without it the consensus rules and the policy of regtest are
  unchanged, but a start can be refused, see "Data directory". On other chains the option has no effect. The options
  `-testactivationheight`, `-vbparams` and `-test=bip94` change consensus rules, and `-assumevalid` other than 0 skips
  script checks, so together with it they are refused. `loadtxoutset` refuses every snapshot, because this chain defines
  none; a snapshot would skip the checks too. `-minimumchainwork` stays allowed: it only delays the end of the initial
  download, and script checks depend on it only below an assumed valid block.
- **Chain:** with the option, regtest is the chain of the "DFX test network v3".

  | Parameter | Value |
  | --- | --- |
  | chain name, HRP | `regtest`, `bcrt` |
  | genesis hash | `4afd0e6341011a3e8157a2d3f29bda85344e8e16a7037236317e07e515b6f87a` |
  | genesis header | nVersion 1, nTime 1798675200, nBits 0x207fffff, nNonce 1, Merkle root of Core's genesis coinbase |
  | message start | `d7 c1 d9 b3` |
  | subsidy halving interval | 210000 blocks |

- **Data directory:** start the network with a new, empty data directory, not in or below one of another chain such as
  mainnet's, and put no other data into it. With the option the node writes only to its network directory, `regtest` in
  the data directory; beside it, it only creates an empty `wallets` when the data directory does not exist yet:
  - The directory is new, or has the file `waystone_rules_version` with 3 in it, which the node writes first. A directory
    with a chain but without that file, or with another version, is refused. A new one may hold only `settings.json` and an
    empty `wallets`.
  - No data directory or network directory of any other chain is above it or next to it.
  - `-blocksdir`, `-settings`, `-debuglogfile`, `-pid`, `-rpccookiefile` and `-walletdir`, from any source of settings, may
    only name their default file or directory in it, after links are resolved. Leave them out. `-nosettings`,
    `-nodebuglogfile`, `-nopid` and `-norpccookiefile` stay allowed.
  - It has no directory at any depth, and no file directly in it, that the node does not create itself (`IsOwnEntry` in
    `common/init.cpp`), so no other chain is inside it. Output of `-capturemessages` or of an RPC such as `dumptxoutset`
    has to go elsewhere, or be moved before the next start.
  - Nothing in it, at any depth, is a link, a special file, or a file with a second name (hard link).

  Core forms every other path that it writes at start, in operation, and at shutdown from this directory and fixed names,
  so none can lead out of it or into the data of another chain. The check runs after the last source of settings is read
  and before the node creates or writes anything; what it cannot judge it refuses.

  Without the option a regtest start of this binary is refused when one of its paths, a directory above it, or the target
  of a link is a directory marked with `waystone_rules_version`, or when one of these links leads nowhere. This is less
  strict: hard links are not found.

  All of this holds for `bitcoind` in the build below, on regtest. It does not hold for other chains, for other programs of
  Bitcoin Core, for builds with a wallet, IPC or ZMQ, or for an unpatched node. It does not find bind mounts, block files
  that were copied into a marked directory, or changes that others make after the check, and it does not cover paths given
  to an RPC or commands such as `-blocknotify`.
- **`getblockchaininfo`:**
  - `waystone_rules_version` (number): 3 while the node enforces the rules, otherwise 0;
  - `waystone_drafts` (object): the pinned commits under `waystone`, `wayscript`, `secp521r1_schnorr` and `shrincs`, equal
    to `drafts.<name>.commit` in `sources.json`.

  The fields `waystone_experimental` and `waystone_triple` of the earlier rules are gone, so their clients refuse this node.
- **Mempool:** Core's policy is unchanged. A payment to a P2MR output relays; a spend of one is non-standard
  (`bad-txns-nonstandard-inputs`) and never enters the mempool. The producer mines spends with `generateblock`, which
  applies the full consensus rules. The drafts define no policy, and an invented one would look like part of them.

## Rules in the patch

| Part | Where |
| --- | --- |
| P2MR outputs, control block, Merkle proof, annex, leaf versions | `VerifyWitnessProgram` in `script/interpreter.cpp` |
| Wayscript: BIP 342 with its changes, initial elements of up to 6000 bytes | `ExecuteWitnessScript`, `EvalScript` |
| large elements | `TouchesLargeElement`, and `OP_PICK` in `EvalScript` |
| signature opcodes: key types, budget, sizes | `EvalChecksigWayscript`, `waystone/rules.h` |
| signature message | `SignatureHashWayscript`, `GetP2MRAnnexesSHA256` |
| components in order, chained with TapCombine | `CheckWayscriptSignature` |
| Schnorr signatures for secp521r1 | `waystone/schnorr_secp521r1.cpp`, on the curve arithmetic of OpenSSL 3 |
| SHRINCS, stateful and stateless | `waystone/shrincs/`, unchanged `21Fruits/shrincs-c@34992dc` (MIT) |

When OpenSSL runs out of memory or fails internally, the node ends. It never counts that as an invalid signature, which
could make it reject a block that other nodes accept.

An unknown key type, an undefined leaf version, and an output that only looks similar (P2SH-wrapped, another program length
or witness version) stay open to anyone, as the drafts say. Each refusal has its own text, for example
`Invalid SHRINCS component signature`; they are in `nodeErrors` of the fixture below.

## Checks

```sh
WAYSTONE_HARNESS=1 bash harness/regtest-node/run.sh          # build, then every check
WAYSTONE_HARNESS=1 bash harness/regtest-node/run.sh build    # only the build
python3 harness/regtest-node/reference/make_cases.py --check # the fixtures are what the generator makes
```

1. **Vectors in the node's code** (`waystone-draft-vectors`, linked with the node's libraries): every row of the
   `test-vectors.csv` and `point-test-vectors.csv` of the secp521r1 draft, including key generation and signing, and more
   encodings and signatures that `reference/secp521r1_vectors.py` makes with the reference code of the draft. `faults` lets
   every allocation of OpenSSL fail in turn: the check must end the process or return the right result. BIP 363
   publishes no vectors, so `reference/shrincs_vectors.py` makes them with the reference code of the BIP: a valid signature
   of each of the 255 stateful sizes and of the stateless size; selected ones, around each change of the leaf index size,
   at both ends of the trees and stateless, also with every field changed, cut or extended; and random input.
2. **`scenario.mjs`, rules enforced:** every transaction of [`../fixtures/wayscript-cases.json`](../fixtures/wayscript-cases.json).
   Each invalid one must be refused for its expected reason, by `generateblock` and in a mined block of its own; all valid
   ones are mined.
3. **`scenario.mjs`, option off:** the same transactions, all valid, because P2MR outputs are open to anyone there.
4. **Data directories:** starts with a directory of another chain or rules version, with another chain inside the own
   directory, with a path other than the default from every source of settings, with links at every depth, hard links and
   links as temporary files, or with options that change the rules or skip script checks, are refused, and no entry or file
   changes: names, types, sizes, times and hashes are compared. A node with every index starts again on what it created,
   and refuses a snapshot of its own chain.
5. **Library**, when `WAYSTONE_LIBRARY` names the built `packages/waystone` of DFXswiss/packages: `@dfx.swiss/waystone`
   gives the expected verdict and rule for every case (`library.mjs`), and the node does for every known-answer vector of
   the library (`scenario.mjs`).

`reference/wayscript.py` implements the drafts a second time, in Python and without any code of the patch or of
`@dfx.swiss/waystone`. `make_cases.py` builds each case with it, compares its verdict with the expectation written next to
the case, and writes both fixtures. `../fixtures/spends.json` holds payments with 1, 2 and 8 inputs of key type 0x43 for the
explorer and the site. `reference/drafts/` holds unchanged files of the drafts.

The build needs about 2.1 GB of memory for one file: on a host with 2 GiB add 2 GiB of swap and set `WAYSTONE_BUILD_JOBS=1`.

## Reproducing the build

On Ubuntu 24.04, x86-64 or arm64, as `run.sh build` does it:

```sh
apt-get install -y build-essential cmake pkgconf python3 libevent-dev libboost-dev libssl-dev
curl -sSfLO https://bitcoincore.org/bin/bitcoin-core-31.3/bitcoin-31.3.tar.gz
echo 'f8fcd5f3dac6bde0b6de7ea3f4b3b72aa2c302d858e20830757df2201d9b3550  bitcoin-31.3.tar.gz' | sha256sum -c -
tar xzf bitcoin-31.3.tar.gz && cd bitcoin-31.3
patch -p1 < ../waystone-experimental-v31.3.patch
cmake -B build -DBUILD_GUI=OFF -DENABLE_WALLET=OFF -DBUILD_TESTS=OFF -DBUILD_BENCH=OFF -DBUILD_FUZZ_BINARY=OFF \
  -DENABLE_IPC=OFF -DWITH_ZMQ=OFF -DBUILD_UTIL=OFF -DBUILD_TX=OFF -DBUILD_WALLET_TOOL=OFF -DBUILD_KERNEL_LIB=OFF
cmake --build build -j"$(nproc)" --target bitcoind bitcoin-cli waystone-draft-vectors
```

| File | SHA-256 |
| --- | --- |
| `bitcoin-31.3.tar.gz` | `f8fcd5f3dac6bde0b6de7ea3f4b3b72aa2c302d858e20830757df2201d9b3550` |
| `waystone-experimental-v31.3.patch` | `ebefdd3c2bb73e92bde5e0f9d74c1240ba1710a8295eaee72c4ba39749436438` |
| `src/waystone/shrincs/LICENSE` | `28d25e0b49e69ace9d56fd9d54e11de5fd4fa3e75eabc7399ca059778ba00512` |
| `src/waystone/shrincs/sha256.c` | `3f078b4a5f11d376f66edf5af92c53546601acf69e5247b3456adaa9948cf1d8` |
| `src/waystone/shrincs/sha256.h` | `dc4bf6829c67ff94c942d8801d5123e53d4c7e9f65f2d884a18ceb1c490defcf` |
| `src/waystone/shrincs/shrincs.c` | `7c3386c242922196e376435c30366aed97676f3bbc6129cfb7260eb4396bce91` |
| `src/waystone/shrincs/shrincs.h` | `64a1f919ce0c40412b83c955639f21f92da813cfecf5fcab94ed39e7c6b6a1f3` |
| `reference/drafts/reference.py` (secp521r1 draft) | `a8be1df27dc457a2f5acddc636a64ee7d87b15537f73a30f09e95188b1ddc82a` |
| `reference/drafts/test-vectors.csv` (secp521r1 draft) | `267485e0d764665fefdad9537921c5f97eefc82226266f02aa3417e874b0f2ae` |
| `reference/drafts/point-test-vectors.csv` (secp521r1 draft) | `dbaa44680b2885bdead66eca6523fb558846c9c3dc2f733807a969ba90b227be` |
| `reference/drafts/shrincs.py` (BIP 363) | `cd481acc116bab3ada824498389e76735ca4a8f0beccfa7ee0fb8ab22228778a` |

The SHRINCS files are the ones that `@dfx.swiss/waystone` compiles to WebAssembly.

## Copies

This directory, `../fixtures` and `../sources.json` depend on nothing else in the repository: a copy works wherever the
three keep their places next to each other.
