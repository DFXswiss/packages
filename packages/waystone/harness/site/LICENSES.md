# waystone.info: source code and licenses

The Waystone public test network uses the following open source projects. The node patch includes the unmodified SHRINCS sources and their license.
`run-site.sh` fetches every other source at its pinned version, checks it and applies the patches named here. The site
serves this list at `/licenses/`, together with both patch files.

| Part                                     | Upstream                                                            | Version                                                                                           | License      | Modification                                                                                    |
| ---------------------------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | ------------ | ----------------------------------------------------------------------------------------------- |
| Explorer (`/`, `/api/v1/`, `/api/v1/ws`) | The Mempool Open Source Project, https://github.com/mempool/mempool | tag `v3.3.2`, commit `9b75f724f8002fdb78d6e6e5ba004cc75b06bf51`                                   | AGPL-3.0     | `harness/explorer/waystone-branding-v3.3.2.patch`, plus configuration (below) |
| Esplora REST API (`/api/`)               | mempool/electrs, https://github.com/mempool/electrs                 | tag `v3.3.0`, commit `141215c349d5cfbabf8f2b925f3dcea59fed0510`                                   | MIT          | none                                                                                            |
| Node                                     | Bitcoin Core, https://bitcoincore.org/bin/bitcoin-core-31.3/        | `bitcoin-31.3.tar.gz`, SHA-256 `f8fcd5f3dac6bde0b6de7ea3f4b3b72aa2c302d858e20830757df2201d9b3550` | MIT          | `harness/regtest-node/waystone-experimental-v31.3.patch` (EXPERIMENTAL rules) |
| SHRINCS (in the node patch)              | 21 Fruits shrincs-c, https://github.com/21Fruits/shrincs-c          | commit `34992dc17533c29c7f61d58eebd37ee740e4ab3a`                                                 | MIT          | none (the patch adds it under `src/waystone/shrincs/` with its `LICENSE`)                       |
| Web server                               | nginx (Ubuntu package)                                              | as installed                                                                                      | BSD-2-Clause | none                                                                                            |
| Site, block producer, status service     | this repository, `harness/site`                   | this branch                                                                                       | MIT          | own code; uses @noble/curves and @noble/hashes (MIT)                                            |

## AGPL-3.0 source offer for the explorer

The explorer is a modified version of The Mempool Open Source Project. Its complete corresponding source is the upstream
repository at the tag and commit above, the patch `harness/explorer/waystone-branding-v3.3.2.patch`
and the build configuration in `harness/explorer/` (`mempool-frontend-config.json`,
`waystone-customize.json`, `assets/`) and `harness/site/` (`run-site.sh`: backend configuration;
`lib/pages.mjs`: the rewrite of the built `index.html` files) of https://github.com/waystoneinfo/waystone.info. Every page of the explorer names this source in its footer; the site
links it from every page and serves the patch at `/licenses/waystone-branding-v3.3.2.patch`.

## Names and marks

The site uses its own name (waystone.info, Waystone) and its own icon. It uses no logo or trademark of the projects
above and is not affiliated with or endorsed by them (among them Mempool Space K.K.). The network replicates the
experience of public custom test networks (a block every 30 seconds, an explorer with an Esplora API, P2P for
compatible nodes; deliberately without a public faucet); it is not one of them and uses none of their names.
