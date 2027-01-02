# Change Log

All notable changes to this project will be documented in this file.
See [Conventional Commits](https://conventionalcommits.org) for commit guidelines.

# [1.0.0-beta.2](https://github.com/DFXswiss/packages/compare/@dfx.swiss/waystone@1.0.0-beta.1...@dfx.swiss/waystone@1.0.0-beta.2) (2027-01-02)

**Note:** Version bump only for package @dfx.swiss/waystone

# [1.0.0-beta.1](https://github.com/DFXswiss/packages/compare/@dfx.swiss/waystone@1.0.0-beta.0...@dfx.swiss/waystone@1.0.0-beta.1) (2026-12-31)

### Bug Fixes

- **wallet:** refuse Waystone payments without a node and trust the real HTTP status ([cd2d326](https://github.com/DFXswiss/packages/commit/cd2d3265ccfcffb18a57ef2943b01abebcf27bc6))
- **waystone:** take the byte arrays of another realm ([0e4d69a](https://github.com/DFXswiss/packages/commit/0e4d69a37a319c1771bb787f4d873a153a3a009e))
- **waystone:** tell a byte array by its built-in type and refuse every lookalike ([fec52e2](https://github.com/DFXswiss/packages/commit/fec52e2562a4b4e5b3071044295210e9becbc9c4))

# [1.0.0-beta.0](https://github.com/DFXswiss/packages/compare/@dfx.swiss/waystone@0.2.0-beta.4...@dfx.swiss/waystone@1.0.0-beta.0) (2026-12-31)

### Bug Fixes

- **waystone:** fit the live harness and the documents to the copied harness ([1996b75](https://github.com/DFXswiss/packages/commit/1996b757ec550222eb0d07c82c731ad7367f83b7))

- feat(waystone)!: implement the published Waystone BIP drafts ([d254689](https://github.com/DFXswiss/packages/commit/d25468914db02dae2ccadeedbe76fc6b5d6463eb))

### Features

- **waystone:** pin the BIP drafts and the vendored SHRINCS sources ([4bc5515](https://github.com/DFXswiss/packages/commit/4bc5515c51cdf694c5ed60088e3102ae1956ae00))

### BREAKING CHANGES

- the BIP 360 path, the offline demo and the encodings of the DFX test network v2
  are gone. The wallet's key type is 0x43 with the control block c2; its public key is the whole
  147-byte Wayscript key, and signing takes the leaf instead of the script.

# [0.2.0-beta.4](https://github.com/DFXswiss/packages/compare/@dfx.swiss/waystone@0.2.0-beta.3...@dfx.swiss/waystone@0.2.0-beta.4) (2026-12-21)

**Note:** Version bump only for package @dfx.swiss/waystone

# [0.2.0-beta.3](https://github.com/DFXswiss/packages/compare/@dfx.swiss/waystone@0.2.0-beta.2...@dfx.swiss/waystone@0.2.0-beta.3) (2026-12-20)

**Note:** Version bump only for package @dfx.swiss/waystone

# [0.2.0-beta.2](https://github.com/DFXswiss/packages/compare/@dfx.swiss/waystone@0.2.0-beta.1...@dfx.swiss/waystone@0.2.0-beta.2) (2026-12-20)

### Features

- **waystone:** triple-only Waystone v2 wallet (secp256k1 + P-521 + SHRINCS) ([#392](https://github.com/DFXswiss/packages/issues/392)) ([4c0cea8](https://github.com/DFXswiss/packages/commit/4c0cea840b215d567d26e7cd11602d7ddb4d919b))

# [0.2.0-beta.1](https://github.com/DFXswiss/packages/compare/@dfx.swiss/waystone@0.2.0-beta.0...@dfx.swiss/waystone@0.2.0-beta.1) (2026-12-18)

**Note:** Version bump only for package @dfx.swiss/waystone

# 0.2.0-beta.0 (2026-12-18)

### Features

- **waystone:** [@dfx](https://github.com/dfx).swiss/waystone P2MR package and the wallet's Waystone regtest experiment (disabled by default) ([#376](https://github.com/DFXswiss/packages/issues/376)) ([cb69cf6](https://github.com/DFXswiss/packages/commit/cb69cf6d17a738e4db60e268d087f6e7b62589f3))
