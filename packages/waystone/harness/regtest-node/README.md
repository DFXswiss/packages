# EXPERIMENTAL Waystone regtest node harness (opt-in)

**Experimental rules, not Bitcoin consensus.** This harness builds Bitcoin Core with a patch that makes one isolated,
ephemeral regtest node enforce the rules of `@dfx.swiss/waystone`, then proves on that node that a correctly signed
P2MR spend is mined and that the same block with a tampered signature is rejected by block validation. Nothing here is
interoperable with any network, and the rules exist only in this patch.

## What the node enforces

`waystone-experimental-v31.3.patch` applies to the Bitcoin Core 31.3 release tarball (the version the wallet-api and app
regtest harnesses pin). With `-waystoneexperimental=1` (accepted on regtest only; a consensus parameter that no other
chain sets) block validation adds the script flag `WAYSTONE_EXPERIMENTAL`. Under it, a witness version 2 output with a
32-byte program is a P2MR output, validated by BIP-360 "Script Validation":

- witness structure, annex, control block `1 + 32m` (m at most 128) with the low bit set, Merkle path to the program;
- leaf version 0xc0: BIP-342 tapscript (the BIP-341 signature message with `ext_flag` 1);
- leaf version 0xc2 (assumed): the demo leaf `<prefix || key> OP_CHECKSIG` with prefix 0xa1 (secp521r1, 66-byte key,
  131-byte signature) or 0xa3 (secp256k1 + secp521r1, 98-byte key, 195-byte signature), one signature with an explicit
  hash type, `key_version` = prefix in the signature message, secp521r1 checked as `p521DemoVerify` does (OpenSSL for
  the curve and SHAKE256);
- leaf version 0xc2 with the key 0xa7, the one key type of the DFX test network v2 (Waystone v2,
  `secp256k1+secp521r1+shrincs` of `@dfx.swiss/waystone`): exactly the 150-byte script
  `4c 93 a7 || x-only secp256k1 (32) || x-only secp521r1 (66) || SHRINCS (48) || ac`, the single-leaf control block
  `c3`, no annex, one stack element of 5973 bytes: BIP-340 (64) || secp521r1 Schnorr (131) || SHRINCS stateless
  (5777, indicator byte 255) || SIGHASH_ALL. The first two sign the signature message with `key_version` 0xa7, SHRINCS
  (draft BIP 363 0.2.0) signs `sighash || BIP-340 signature || secp521r1 signature` with the context
  `DFX/Waystone/v2`. All three must be valid; there is no other path. SHRINCS is `src/crypto/shrincs/` of the patch:
  the unchanged sources of 21Fruits/shrincs-c@34992dc (MIT, the same files `@dfx.swiss/waystone` compiles to
  WebAssembly for the browser, `shrincs/vendor/shrincs-c`), called under a lock because shrincs-c is not
  thread-safe;
- every other leaf version is refused (BIP-360 would leave it unencumbered; this experiment does not).

The keys 0xa1 and 0xa3 stay valid, so every block of the network made before Waystone v2 stays valid; no wallet creates
them any more. `getblockchaininfo` answers `waystone_triple`: true exactly when this node enforces the key 0xa7 (that is,
together with `waystone_experimental`); a node of the previous patch has no such field, so a client refuses it for
Waystone v2. The mempool keeps Core's policy: a spend of a witness version 2 output is non-standard
(`bad-txns-nonstandard-inputs`), so the site's producer mines v2 spends with `generateblock`, which the scenario checks
for the 5973-byte signature item (mined) and for 5972 and 5974 bytes (refused).

`getblockchaininfo` answers `waystone_experimental`: true only while the consensus parameter is set (so only on a regtest
node started with `-waystoneexperimental=1`), false otherwise. A client (wallet-api) reads it to refuse a node that does
not enforce the rules.

Without the option the same binary keeps vanilla Core's rule: an unknown witness version is anyone-can-spend. The
harness shows that too, so that acceptance by vanilla Core is never mistaken for validation. The mempool keeps its
standardness rules (witness v2 spends are non-standard), so blocks carry the spends directly; relay is not part of the
experiment.

## Run

```bash
npm ci
npx lerna run build --scope @dfx.swiss/waystone
WAYSTONE_HARNESS=1 bash packages/waystone/harness/regtest-node/run.sh
```

`run.sh` refuses to start without `WAYSTONE_HARNESS=1`. It downloads the release tarball, checks its SHA-256 against
the value pinned in the script (from the release's `SHA256SUMS`), applies the patch and builds `bitcoind` and
`bitcoin-cli` (about an hour on 2 cores, the size `run.sh` declares, less on a larger machine; `WAYSTONE_CORE_DIR` keeps the build). It then starts the node twice in a new
temporary data directory each time:

- regtest only, `-listen=0 -connect=0 -dnsseed=0 -fixedseeds=0`: no P2P socket and no peer;
- RPC bound to `127.0.0.1` on a free port with the node's cookie; no password, no secret, no shared service.

`scenario.mjs` uses only `@dfx.swiss/waystone` and synthetic CSPRNG keys of the run:

1. **enforced** (`-waystoneexperimental=1`): `getblockchaininfo` reports `waystone_experimental: true`; for each key type (BIP-360 secp256k1 leaf, demo secp521r1, demo hybrid)
   it funds a P2MR output with a coinbase, matures it, and builds blocks itself (BIP34 height, witness commitment,
   Merkle root, proof of work). It records `testmempoolaccept` (policy), `generateblock` with the tampered spend
   (`TestBlockValidity`), `submitblock` of a block with the tampered spend (and, for the hybrid, one with only the
   secp256k1 half tampered) and its `getchaintips` status, then `submitblock` of the same construction with the valid
   spend, its confirmation and the spent and new outputs.
   Then the Waystone v2 cases with the keys of identity 0 of the shared known-answer file
   (`src/__tests__/fixtures/waystone-v2-triple-kat.json`): a spend of one input and one of eight inputs are mined; on
   another coin each component tampered, the SHRINCS indicator, the hash types 0x00, 0x81 and 0x03, a signature of
   5972 and 5974 bytes, the secp256k1 signature alone, the demo hybrid pair without SHRINCS, SHRINCS over the hash only,
   another context, signatures over `key_version` 0xa3, an annex, control blocks `c2`, `c1` (leaf version 0xc0) and
   with a Merkle node, an empty signature, two stack elements, another key's script, keys with a changed secp256k1,
   secp521r1 or SHRINCS part, a 149-byte 0xa7 script and the triple leaf as one of two leaves are each rejected by
   `submitblock` with its exact reason and by the package. The isolated cases of
   `src/__tests__/fixtures/waystone-v2-triple-isolated-kat.json` follow, built the same way on that coin: the secp256k1
   or secp521r1 signature one bit changed or all zero with a SHRINCS signature over it, and the SHRINCS signature one
   bit changed or of another SHRINCS key; the scenario asserts that exactly that one check fails and the other two pass
   before the node must refuse it. Then the valid spend of that coin is mined with
   `generateblock` (the producer path), after the same with 5972 and 5974 signature bytes was refused there.
2. **vanilla** (`-waystoneexperimental=0`): `getblockchaininfo` reports `waystone_experimental: false`, and a block with a tampered secp521r1 spend is accepted, as vanilla Core
   accepts any witness v2 spend.

Each phase writes its evidence as JSON (`WAYSTONE_EVIDENCE_DIR`, else a temporary directory) and prints the node's
`debug.log` lines of the rejected blocks. The node is stopped and its data directory deleted after each phase, also on
failure (`trap`).

3. **history** (only with `WAYSTONE_HISTORY_BIN`, the `bin` directory of a build of the previous patch, SHA-256
   `f3495af1054b7187cddbaa6f21e6d3e2999a192fb8a786ff67c7d22491db0d93`): that node makes a chain with the demo spends
   of phase 1; this build then revalidates every block from scratch (`-reindex`, `verifychain 4 0`) and must reach the
   same tip.

The harness is not part of `npm test` or PR CI; it needs a machine where a node may be built and started.

## Build on x86-64 and arm64 (reproducible inputs)

The commands are the same on an x86-64 and an arm64 (aarch64) host with Ubuntu 24.04: every input is pinned by
SHA-256, the patch carries SHRINCS, and nothing is downloaded during the build. The patch adds the C language to the
CMake project (SHRINCS is C99, no assembly, no architecture-specific code; the vendored sources pass their vectors as an
aarch64 build as well), so the build needs a C compiler; `build-essential` brings gcc on both architectures.

```bash
sudo apt-get install -y build-essential cmake pkgconf python3 libevent-dev libboost-dev libssl-dev
curl -fsSLO https://bitcoincore.org/bin/bitcoin-core-31.3/bitcoin-31.3.tar.gz
echo "f8fcd5f3dac6bde0b6de7ea3f4b3b72aa2c302d858e20830757df2201d9b3550  bitcoin-31.3.tar.gz" | sha256sum -c -
sha256sum waystone-experimental-v31.3.patch   # compare with the value in the pull request or on /node/ of the site
tar xzf bitcoin-31.3.tar.gz && cd bitcoin-31.3 && patch -p1 < ../waystone-experimental-v31.3.patch
sha256sum src/crypto/shrincs/shrincs.c         # 7c3386c242922196e376435c30366aed97676f3bbc6129cfb7260eb4396bce91
cmake -B build -DBUILD_GUI=OFF -DENABLE_WALLET=OFF -DBUILD_TESTS=OFF -DBUILD_BENCH=OFF -DBUILD_FUZZ_BINARY=OFF \
  -DENABLE_IPC=OFF -DWITH_ZMQ=OFF -DBUILD_UTIL=OFF -DBUILD_TX=OFF -DBUILD_WALLET_TOOL=OFF -DBUILD_KERNEL_LIB=OFF
cmake --build build -j"$(nproc)" --target bitcoind bitcoin-cli
build/bin/bitcoind -regtest -waystoneexperimental=1 -daemon && build/bin/bitcoin-cli -regtest getblockchaininfo
```

`getblockchaininfo` answers `"waystone_experimental": true`. The binaries are not bit-for-bit reproducible across
compilers (Core's Guix build is not used here); the inputs are. On an arm64 host `run.sh` builds the same way. An arm64
binary can also be cross-built on an x86-64 Ubuntu 24.04 host with the multiarch packages of the target:

```bash
sudo dpkg --add-architecture arm64   # plus an apt source for arm64 (ports.ubuntu.com) next to the amd64 one
sudo apt-get install -y g++-aarch64-linux-gnu libevent-dev:arm64 libssl-dev:arm64 libboost-dev cmake pkgconf
cat > aarch64.cmake <<'EOF'
set(CMAKE_SYSTEM_NAME Linux)
set(CMAKE_SYSTEM_PROCESSOR aarch64)
set(CMAKE_C_COMPILER aarch64-linux-gnu-gcc)
set(CMAKE_CXX_COMPILER aarch64-linux-gnu-g++)
set(CMAKE_FIND_ROOT_PATH /usr/aarch64-linux-gnu /usr/lib/aarch64-linux-gnu)
set(CMAKE_FIND_ROOT_PATH_MODE_PROGRAM NEVER)
set(CMAKE_LIBRARY_ARCHITECTURE aarch64-linux-gnu)
set(ENV{PKG_CONFIG_LIBDIR} /usr/lib/aarch64-linux-gnu/pkgconfig:/usr/share/pkgconfig)
EOF
cmake -S bitcoin-31.3 -B build-arm64 --toolchain aarch64.cmake <the -D options above>
cmake --build build-arm64 -j"$(nproc)" --target bitcoind bitcoin-cli
```

Such a binary, run with `qemu-aarch64 -L /usr/aarch64-linux-gnu` (as the `bin` of `WAYSTONE_CORE_DIR`), passes the
same scenario as the x86-64 build. The binary links the target's `libssl3`, `libevent` and `libstdc++`, so the arm64
host needs those runtime packages.

Memory: one compiler process for Core 31.3's own `src/init.cpp` (not changed by the patch) peaks at about 2.1 GB, also
with `-j1` and also with `-DCMAKE_BUILD_TYPE=Release`. A host with 2 GiB of memory and no swap therefore cannot build
the node (the compiler is killed for lack of memory). With swap it can: a build limited to 2 GiB of memory with 4 GiB of
swap and one job (`WAYSTONE_BUILD_JOBS=1` for `run.sh`) completes. On such a host add at least 2 GiB of swap and build
with one job, or build on a larger host.

## Rollout of Waystone v2 on the shared DEV network

Node first, then wallet-api, then the app. Restart the network's node (and the peers of the site) with the binary of
this patch on the same data directory and the same flags (`-waystoneexperimental=1`); no reindex is needed, the chain
stays as it is, and old demo spends stay valid. Check `getblockchaininfo` on every node: `waystone_triple: true` (a
node of the previous patch answers `waystone_experimental: true` but has no `waystone_triple`, so only this field shows
that the node enforces the key 0xa7), and that the tip did not change. Only then deploy wallet-api, which registers and prepares the key type `secp256k1+secp521r1+shrincs`
only, and then the app with `WaystoneTripleWallet`. A node of the previous patch rejects every block with a 0xa7 spend,
so every node of the network must run this patch before the first Waystone v2 payment.
