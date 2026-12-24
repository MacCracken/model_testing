# Releasing

A release is a pushed tag that is the plain version, `0.6.0`, with no leading `v`. The same version
is in `package.json` and in the heading of the changelog's top section. Pushing the tag starts
[release.yml](../../.github/workflows/release.yml), which checks that the three agree, runs the whole
CI matrix, and publishes a GitHub release whose text is that changelog section.

## Steps

1. **Changelog and roadmap.** Finished items move from [roadmap.md](roadmap.md) to
   [CHANGELOG.md](../../CHANGELOG.md), and the version's row in the roadmap's table says
   `released YYYY-MM-DD`. Between releases new work collects under a top section headed
   `## Unreleased — what it is`; for the release its heading becomes
   `## 0.6.0 — YYYY-MM-DD — what it is`.
2. **Version.** Set it in `package.json`, by hand or with:

   ```bash
   npm version 0.6.0 --no-git-tag-version
   ```

3. **Check.** This looks at the version, the changelog and the checkout, and says what is in the way.
   Before the commit it should name only two things: the uncommitted changes and, when anything
   earlier is not pushed yet, that origin's `main` is not this commit.

   ```bash
   npm run release:check
   ```

4. **Commit and push `main`**, then wait for CI to pass on it.
5. **Check again.** With nothing in the way it prints the two commands of the next step. It asks
   GitHub whether the tag is free there too, so git may ask for your key's passphrase.
6. **Tag and push the tag:**

   ```bash
   git tag 0.6.0
   ```

   ```bash
   git push origin 0.6.0
   ```

The release's text can be read before the tag exists: `node scripts/release.js notes 0.6.0`.

## When it fails

- **The check job is red.** Nothing was published. The message says which of the tag, the version and
  the changelog is wrong. Delete the tag (below), fix what it names, and tag again.
- **A test is red.** Nothing was published. If it is a fault of the runner, re-run the failed jobs
  from the Actions page. If it is a fault in the code, delete the tag, fix it on `main`, and tag the
  new commit. No release was published, so the same version may be used again.
- **The Release job is red.** Re-run it from the Actions page. The tag is fine, and a release that was
  already made gets its text again.
- **The text is wrong after publishing.** Edit it on the release's page. The tag stays where it is.

To delete a tag, name it exactly as it was pushed, with the `v` if that was the mistake:

```bash
git push origin :refs/tags/0.6.0
```

```bash
git tag -d 0.6.0
```

`npm version` without `--no-git-tag-version` also commits and tags, before CI has seen the commit, so
use the form in step 2. (`.npmrc` sets npm's tag prefix to nothing, so a tag made that way is plain
as well.)

## What CI runs

[ci.yml](../../.github/workflows/ci.yml) runs `npm test` on every push to `main`, on every pull
request into it, and before every release: on Ubuntu with the oldest Node that `engines` allows and
with each later LTS line, and on macOS with the newest. The suite needs no key, no model and no
running server. It does need the webserver's one dependency (`npm ci --prefix webserver`). When
`engines` moves, the matrix's first entry moves with it.
