#!/bin/bash
# Builds @dfx.swiss/react and @dfx.swiss/react-components and runs the tests of @dfx.swiss/react on React 19.
#
# Both packages accept React 18 and 19 as peer dependencies. The lock file installs React 18, the dev dependency
# `npx lerna run build` and `npx lerna run test` use. This script switches both workspaces to React 19 and its
# types, checks that each workspace directory resolves exactly that React (third-party packages hoisted to the root
# resolve the root's React, 17 through Storybook, as on develop), then builds and tests them. It changes the two
# package.json files and package-lock.json while it runs; at the end it restores them and, outside GitHub Actions,
# node_modules and cleans dist/ of both packages.
set -euo pipefail
cd "$(dirname "$0")/.."

FILES=(package-lock.json packages/react/package.json packages/react-components/package.json)
BACKUP=$(mktemp -d)
for f in "${FILES[@]}"; do
  mkdir -p "$BACKUP/$(dirname "$f")"
  cp "$f" "$BACKUP/$f"
done
restore() {
  for f in "${FILES[@]}"; do cp "$BACKUP/$f" "$f"; done
  rm -rf "$BACKUP"
  # On a GitHub-hosted runner (GITHUB_ACTIONS=true) this script is the last step of its job, so the runner and its
  # node_modules and dist/ go with it: a second install would only cost time. Keyed on GITHUB_ACTIONS, not CI: the
  # A38 local job also sets CI=true, and it runs in the author's checkout, which must get its React 18 tree back.
  if [[ "${GITHUB_ACTIONS:-}" == true ]]; then return; fi
  npm install --no-audit --no-fund >/dev/null
  # the React 19 build must not stay in dist/ as if it were the regular one
  npx lerna run clean --scope @dfx.swiss/react --scope @dfx.swiss/react-components >/dev/null
}
trap restore EXIT

# Exact versions: the check must not change with a new release of React or its types (@dfx.swiss/react still builds
# with TypeScript 4.9, which newer @types/react releases need not support). Raise them on purpose.
for ws in packages/react packages/react-components; do
  npm pkg set -w "$ws" \
    devDependencies.react='19.3.1' devDependencies.react-dom='19.3.1' \
    'devDependencies.@types/react'='19.3.3' 'devDependencies.@types/react-dom'='19.3.0'
done
npm install --no-audit --no-fund

# Each workspace, and the react-dom it renders with, must resolve React 19 and its types.
for ws in packages/react packages/react-components; do
  (cd "$ws" && node -e '
    const path = require("path");
    const major = (p) => require(p).version.split(".")[0];
    const reactDom = path.dirname(require.resolve("react-dom/package.json"));
    const reactOfDom = require.resolve("react/package.json", { paths: [reactDom] });
    const found = {
      react: major("react/package.json"),
      "react-dom": major("react-dom/package.json"),
      "react (from react-dom)": major(reactOfDom),
      "@types/react": major("@types/react/package.json"),
      "@types/react-dom": major("@types/react-dom/package.json"),
    };
    console.log(process.cwd(), JSON.stringify(found));
    if (require.resolve("react/package.json") !== reactOfDom) throw new Error("react-dom resolves another react");
    for (const [name, m] of Object.entries(found)) if (m !== "19") throw new Error(name + " is not on major 19");
  ')
done

# Without the Nx cache: a cached React 18 result must not stand in for the React 19 build or test.
npx lerna run clean --scope @dfx.swiss/react --scope @dfx.swiss/react-components
npx lerna run build --scope @dfx.swiss/react --scope @dfx.swiss/react-components --include-dependencies --skip-nx-cache
# The `test` script type-checks the sources and tests with tsc against the React 19 types before Jest runs;
# --no-cache: ts-jest must not reuse a transform of the React 18 run.
EXPECTED_REACT_MAJOR=19 npx lerna run test --scope @dfx.swiss/react --skip-nx-cache -- --no-cache
