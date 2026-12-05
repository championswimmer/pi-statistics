---
name: release
description: Release pi-statistics (major, minor, or patch) via GitHub Actions trusted publishing by pushing semver tags and managing GitHub Releases with gh — never manual npm publish. Use when asked to cut a major, minor, or patch release, bump and tag a version, or verify a release.
---

# Release

Never cut a release without explicit user authorization for that specific release. Preparing or validating (`npm run check`, `npm test`, `npm run build`, `npm pack --dry-run`) is always fine; bumping versions, pushing tags, creating GitHub Releases, or publishing is not.

## Strict rules

- **Never run `npm publish` locally.** All npm releases happen through `.github/workflows/release.yml` via npm OIDC trusted publishing when a semver tag (`vX.Y.Z` or `vX.Y.Z-*`) is pushed.
- **No `NPM_TOKEN` secret.** Do not add or expect an npm token in GitHub Secrets.
- **Never `--force` push, amend published commits, or move/delete a published tag.**

## Release model

- Workflow: `.github/workflows/release.yml`
- Triggers: `push` of tags matching `v[0-9]+.[0-9]+.[0-9]+` (publishes to npm `latest`) or `v[0-9]+.[0-9]+.[0-9]+-*` (publishes to npm `next` and marks GitHub Release as prerelease).
- `publish` job checks:
  1. Tag version (`${GITHUB_REF_NAME#v}`) matches `package.json` `version`.
  2. Tagged commit is an ancestor of `origin/main`.
  3. Runs `npm ci --ignore-scripts`, `npm run check`, `npm test`, `npm run build`, and `npm pack --dry-run --ignore-scripts`.
  4. Publishes with `npm publish --access public --provenance --tag <latest|next>`.
- `release` job (`needs: publish`):
  1. Generates release notes with `git-cliff` (`cliff.toml`).
  2. Creates (or updates if already present) the GitHub Release via `gh release create` / `gh release edit`.
  3. For stable releases, regenerates `CHANGELOG.md` and commits it to `main` (`docs: update changelog [skip ci]`). Do not edit `CHANGELOG.md` by hand.
- Trusted publisher on npmjs.com: owner `championswimmer`, repo `pi-statistics`, workflow `release.yml`, no environment, **"Allow npm publish"** enabled.

## Initial `v0.1.0` tag release

`0.0.0-stage` was published manually to register `pi-statistics` on npm and enable Trusted Publishing, while `package.json` is already `0.1.0`. To publish `v0.1.0` via GitHub Actions without skipping to `0.1.1`:

1. Verify clean `main` synced with `origin/main` and run local validation (step 2 below).
2. Create and push the annotated `v0.1.0` tag directly (do **not** run `npm version`):
   ```sh
   git tag -a v0.1.0 -m "chore: release v0.1.0"
   SHA=$(git rev-parse HEAD)
   git push origin v0.1.0
   ```
3. Watch the workflow and verify npm + GitHub Release using steps 4–5 below.

## Standard releases (`major`, `minor`, `patch`)

Confirm the bump type (`major`, `minor`, or `patch`) with the user if not explicitly stated.

1. **Sync and verify clean `main`**:
   ```sh
   git status --porcelain            # must be empty
   git fetch origin && git checkout main && git pull --ff-only origin main
   ```
2. **Validate locally**:
   ```sh
   npm ci --ignore-scripts && npm run check && npm test && npm run build && npm pack --dry-run --ignore-scripts
   ```
3. **Bump version, commit, tag, and push atomically** (replace `<major|minor|patch>`):
   ```sh
   npm version <major|minor|patch> -m "chore: release v%s"
   VERSION=$(node -p "require('./package.json').version")
   TAG="v$VERSION"
   SHA=$(git rev-parse HEAD)
   git push --atomic origin main "$TAG"
   ```
   (For a prerelease, e.g. `minor` RC, use `npm version premajor|preminor|prepatch --preid=rc -m "chore: release v%s"`.)
4. **Watch the GitHub Actions release workflow** (retry `gh run list` briefly until the tag run appears, selecting `headBranch == $TAG`):
   ```sh
   gh run list --workflow release.yml --commit "$SHA" --event push --json databaseId,headBranch,status,url
   gh run watch <run-id> --exit-status
   ```
5. **Verify npm & GitHub Release and sync `CHANGELOG.md`**:
   ```sh
   npm view "pi-statistics@$VERSION" version --registry=https://registry.npmjs.org
   case "$VERSION" in *-*) DIST_TAG=next ;; *) DIST_TAG=latest ;; esac
   npm view pi-statistics "dist-tags.$DIST_TAG" --registry=https://registry.npmjs.org
   gh release view "$TAG" --json url,tagName,isPrerelease
   git pull --ff-only origin main
   ```
   If release notes need extra highlights or repair after the workflow finishes, manage them with `gh release edit "$TAG" ...` (or `gh release create` if creating manually against an existing tag) rather than running `npm publish`.

## Failure handling

- Never guess or blindly re-bump after a failure. Inspect logs with `gh run view <run-id> --log-failed`, quote the failing command/stderr, and state what already completed (e.g., tag pushed to GitHub, npm publish failed).
- If `npm publish` fails with an authorization or `"staged only"` error, verify the npmjs.com Trusted Publisher matches `championswimmer/pi-statistics` + `release.yml` + no environment + **"Allow npm publish"** ticked (and check the 2-day initial validation window), then re-run the failed workflow run via `gh run rerun <run-id> --failed`.
