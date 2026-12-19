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
- every other leaf version is refused (BIP-360 would leave it unencumbered; this experiment does not).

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
2. **vanilla** (`-waystoneexperimental=0`): `getblockchaininfo` reports `waystone_experimental: false`, and a block with a tampered secp521r1 spend is accepted, as vanilla Core
   accepts any witness v2 spend.

Each phase writes its evidence as JSON (`WAYSTONE_EVIDENCE_DIR`, else a temporary directory) and prints the node's
`debug.log` lines of the rejected blocks. The node is stopped and its data directory deleted after each phase, also on
failure (`trap`).

The harness is not part of `npm test` or PR CI; it needs a machine where a node may be built and started.
