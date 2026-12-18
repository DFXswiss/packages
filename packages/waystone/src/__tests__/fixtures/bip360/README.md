# BIP-360 test vectors

Copied unchanged from `bitcoin/bips` at commit `01b72c1d9261c9c8fef2708387824180c217ee4f`, directory
`bip-0360/ref-impl/common/tests/data/` (BIP-360 version 0.13.0). `waystone-bip360.test.ts` checks these SHA-256 sums, so
an edited file fails the tests:

| File                         | SHA-256                                                            |
| ---------------------------- | ------------------------------------------------------------------ |
| `p2mr_construction.json`     | `6d14251b5812b8c1c990f473db8014aeda892bbbd7fa91659fab116e0e05cdf5` |
| `p2mr_pqc_construction.json` | `a576c784a52dcd0cf93437c2783dffd34a622cff2c4dfbc61d319eeccc16f758` |
| `p2mr_spending.json`         | `99f1e3eaf672f1b19370503ac037edd191a54d95692a3aa67e0dc552794ed49e` |

To reproduce:

```bash
C=01b72c1d9261c9c8fef2708387824180c217ee4f
for f in p2mr_construction.json p2mr_pqc_construction.json p2mr_spending.json; do
  curl -sSfL "https://raw.githubusercontent.com/bitcoin/bips/$C/bip-0360/ref-impl/common/tests/data/$f" | sha256sum
done
```
