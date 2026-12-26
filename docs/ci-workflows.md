| Workflow                                                         | main | staging       | develop                     | Ø mm:ss |
| ---------------------------------------------------------------- | ---- | ------------- | --------------------------- | ------- |
| [Auto Release PR](../.github/workflows/auto-release-pr.yaml)     | —    | push          | push + CI run               | 00:15   |
| [Develop head CI](../.github/workflows/develop-head-ci.yml)      | —    | —             | schedule                    | 00:05   |
| [PR CI](../.github/workflows/pr.yaml)                            | —    | push          | push + PR + dispatch        | 03:02   |
| [Publish packages](../.github/workflows/publish.yaml)            | —    | —             | push                        | 01:40   |
| [Release gate](../.github/workflows/release-gate.yml)            | PR   | —             | schedule + comment + CI run | —       |
| [Release source branch](../.github/workflows/release-source.yml) | PR   | PR + dispatch | dispatch                    | —       |
| [Storybook CI](../.github/workflows/storybook.yml)               | —    | —             | —                           | —       |
