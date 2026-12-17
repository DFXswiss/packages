| Workflow                                                         | main | staging | develop                          | Ø mm:ss |
| ---------------------------------------------------------------- | ---- | ------- | -------------------------------- | ------- |
| [dfx pr guard](../.github/workflows/a38-guard.yml)               | PR   | —       | PR + schedule + comment + CI run | 00:36   |
| [Auto Release PR](../.github/workflows/auto-release-pr.yaml)     | —    | —       | push                             | 00:15   |
| [Develop head CI](../.github/workflows/develop-head-ci.yml)      | —    | —       | schedule                         | 00:05   |
| [Main source branch](../.github/workflows/main-from-develop.yml) | PR   | —       | —                                | 00:03   |
| [PR CI](../.github/workflows/pr.yaml)                            | PR   | —       | push + PR + dispatch             | 03:02   |
| [Publish packages](../.github/workflows/publish.yaml)            | —    | —       | push                             | 01:40   |
| [Storybook CI](../.github/workflows/storybook.yml)               | —    | —       | —                                | —       |
