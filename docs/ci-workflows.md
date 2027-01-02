| Workflow | PR | develop | staging | main |
| --- | --- | --- | --- | --- |
| [PR CI](../.github/workflows/pr.yaml) | 3.4 min | 4.5 min | not measured | – |
| [Publish packages](../.github/workflows/publish.yaml) | – | not measured (1.9 min) | – | – |
| [Auto Release PR](../.github/workflows/auto-release-pr.yaml) | – | not measured | not measured | – |
| [Develop head CI](../.github/workflows/develop-head-ci.yml) | – | not measured | – | – |
| [Release source branch](../.github/workflows/release-source.yml) (release PR only) | – | – | not measured | not measured |
| [Release gate](../.github/workflows/release-gate.yml) (release PR into main only) | – | – | – | not measured |
| Total | 3.4 min | ≥ 4.5 min | not measured | not measured |

Starts nothing by itself: `storybook.yml`.
