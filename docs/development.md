# Working on this extension

Everything here used to live in the README. It was moved because the README is the page
the Marketplace shows to someone deciding whether to install, and most of it was written
for whoever maintains the thing instead.

## Running it from source

1. `npm install`
2. `npm run compile`
3. Press `F5` to open an Extension Development Host, then set a key in it as a user would.

The scripts:

- `npm run typecheck` type checks the whole tree, tests included.
- `npm test` runs the unit tests. They never touch the network.
- `npm run compile` emits to `out/`.
- `npm run package` writes `eden-ai.vsix`, which is what the Marketplace is given.
- `npm run verify-package` opens that file and reads what is actually inside it.

CI runs those on `main` and on every pull request, and keeps the `.vsix` as an artifact,
so a package that no longer builds is noticed on the change that broke it rather than on
a release day. It does not compile separately first: packaging cleans `out/` and compiles
into it, so a standalone compile would only report on a build nothing is made from.

## How the source is laid out

The parts that can be tested without an editor do not import one. `src/core` holds the
shared vocabulary and the ports, `src/gateway` speaks HTTP and is the only place besides
storage that sees the key, `src/catalog` remembers what each host answered, `src/chat`
runs one completion from its first piece to a terminal state, `src/tokens` estimates
tokens, and `src/host` holds the thin adapters that talk to VS Code. `src/extension.ts` is
the composition root: it is the only file allowed to construct and wire, and no module
imports it.

Those rules are not a description. `src/test/structure.test.ts` asserts them against the
compiler's own module graph, so an import that breaks the layering fails the build rather
than being noticed later by somebody reading carefully.

VS Code typings are vendored at `src/vscode.d.ts` rather than taken from `@types/vscode`,
which has no release for the 1.131 floor this extension targets. The file carries its own
Microsoft copyright header and is MIT licensed.

## What ships

An allowlist in `.vscodeignore`: the manifest, the readme, the changelog, the licence, the
icon and the compiled JavaScript. Twenty-five files, nothing else. A file added to this
repository does not ship unless it is named there, and `verify-package` opens the built
archive and refuses anything that is in it and should not be, including a compiled test
and an inlined source map.

## The one pinned exception

`package.json` forces `minimatch` to exactly `11.0.9`. That version sits outside the
`^10.2.6` range `@vscode/vsce` declares, so this is a deliberate exception rather than an
ordinary upgrade: the combination is one nobody upstream tests, and vsce is the tool that
builds what gets published.

It is there because the patched release for a denial-of-service advisory in that package
is `11.0.1`, vsce had not widened its range, and Dependabot could not resolve it on its
own. The exception was taken on evidence rather than hope: two packages built by CI on the
same runner, differing only by this setting, produced the same twenty-five shipped files
with every built file identical, and only the manifest carrying the `overrides` field
itself.

It is pinned exactly rather than left as a range because a range would walk us into the
next untested combination on the first lockfile refresh, silently. Each move is meant to
be a diff somebody reads.

**Remove it when `@vscode/vsce` declares a range that already includes the patched
version.** At that point the override does nothing except freeze a transitive dependency,
and freezing one for no reason is how a tree goes stale.

Note also that it does not reach the publishing job, which installs vsce into a temporary
directory of its own with neither this lockfile nor these overrides. That job uploads a
file that already exists, so the advisory is not reachable there, but "no open alerts" is
a statement about this repository's tree and not about that install.

## How a release works

A release is a tag. Pushing `v0.1.0` starts two jobs. The first one has no credentials: it
refuses to go on unless the tag, the version in `package.json` and the first heading in
`CHANGELOG.md` name the same version and `main` can reach the tagged commit, then runs the
type check, the tests and the build, opens the package, and publishes the file and its
SHA-256 as an artifact. The second waits on the `marketplace` environment, so what a person
is asked to approve is a file that already exists and can be downloaded and looked at. It
checks the digest against the one the first job recorded and publishes that exact file, in
a job that checks out nothing and runs none of this repository's code.

There is no publishing token anywhere. The release authenticates with Trusted Publishing:
GitHub signs a short-lived token saying which repository, which workflow file and which
environment asked, and the Marketplace trades it for a credential good for fifteen minutes,
against a policy on the publisher that names those three things. Nothing is stored, so
nothing expires with a person, leaks out of a log or has to be rotated. It also means the
three names are part of the credential: renaming this repository, this file or the
`marketplace` environment stops the release rather than weakening it.

`releasing.md`, beside this file, has the whole procedure: how to set each of these up,
where to click, how to run a release and what to do when one goes wrong.

Every action is pinned to a commit, with the version it corresponds to written beside it,
and a test refuses a bare tag. A tag is a label its owner can repoint at any time, which in
the publish job would be a standing agreement to run whatever that account publishes next
under this company's name. Dependabot watches those pins and the npm tree weekly.

## What the workflow cannot do for you

The ancestry check establishes that `main` could reach the tagged commit at the moment it
looked, which is not the same as the commit having been reviewed: on an unprotected branch
a direct push is reachable too. It rules out a tag on a commit that was never on the branch
at all, and it is worth nothing more than that. The same goes for the environment: the
workflow names it, and naming an environment does not create its reviewers. An environment
without rules is not a gate.

Those controls live outside this repository and have to be set up there: the Marketplace
publisher, branch protection on `main`, a restriction on who may create `v*` tags, the
`marketplace` environment and its reviewers, and the Trusted Publishing policy naming this
repository, `release.yml` and that environment.
