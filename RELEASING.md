# Releasing

Every version gets a CHANGELOG entry, a tagged GitHub Release, and an npm
publish. Publishing the GitHub release runs `.github/workflows/publish.yml`,
which publishes the package to npm using OIDC trusted publishing. There is no
npm token in the repository, in GitHub secrets, or anywhere else, so a release
cannot be lost to an expired login.

## 1. Prepare

- Bump `version` in `package.json`.
- Add the entry at the top of `CHANGELOG.md`, newest first, with the date.
- `git status` should be clean of anything you do not mean to publish.

## 2. Commit, tag, release

```
git add -A
git commit -m "X.Y.Z: what changed"
git push
git tag -a vX.Y.Z -m "vX.Y.Z"
git push origin vX.Y.Z
gh release create vX.Y.Z --title "vX.Y.Z - what changed" --notes "<the changelog entry>"
```

Publishing the release is the trigger. Notes come from the changelog entry for
that version, written out rather than generated. For longer notes, put them in a
file and use `--notes-file notes.md`.

## 3. Watch it publish

- GitHub, Actions, "Publish to npm": the run named after the release should go
  green in about a minute.
- The workflow checks that the tag matches `package.json`, syntax checks the
  JavaScript, and skips publishing if that version is already on npm.

## 4. Confirm from the outside

```
npm view homebridge-wisewell version
npm view homebridge-wisewell dist-tags
```

`latest` should be the new version. If the workflow failed, the version was not
published: fix it and re-run the failed job rather than publishing by hand.

## Trusted publishing setup

One-time, on npmjs.com. The package already exists, so nothing has to be
published by hand first:

1. On npmjs.com: the `homebridge-wisewell` package page, Settings, Trusted
   Publisher, GitHub Actions.
   - Organization or user: `KelixAU`
   - Repository: `homebridge-wisewell`
   - Workflow filename: `publish.yml` (the filename only, no path)
   - Environment name: leave blank
   - Allowed actions: tick **npm publish**. Without it a new trusted publisher
     can only run `npm stage publish`, which puts the version in the approval
     queue instead of publishing it.
2. A new trusted publisher has to complete a successful publish within 2 days or
   it expires, so do the setup close to the next release.

## Publishing by hand

`npm publish` from a laptop still works as a fallback, but it goes to staged
publishing and needs approval on npmjs.com under Staged Packages. Use it only
when the workflow cannot run.

## Retiring a bad version

```
npm deprecate homebridge-wisewell@X.Y.Z "Superseded by X.Y.Z"
```

Never unpublish.
