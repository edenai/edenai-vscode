# Eden AI for Visual Studio Code

Use the Eden AI gateway as a model provider in GitHub Copilot Chat: around 1,000 models
from 80+ providers behind one API key, with the option to keep every request in Europe.

## Status

Early build, and a usable one: ask a question in the chat view and the answer streams back
from Eden AI, with tool calling for agent sessions. The key and region are set from the
editor, the model catalogue is read live from the gateway, and you choose which of those
models appear in the picker. Images are not sent yet, so a conversation holding one is
refused rather than answered without it.

Each request goes to the host in force when it is sent, and is never retried on the other
one. A chat that is already open keeps its history, so continuing one after changing the
region sends what was already said to the new host: start a new chat to keep a conversation
on one host.

| Milestone | State |
| --- | --- |
| Register the provider, store the key, choose the region | done |
| List the models from the catalogue | done |
| Choose which models appear in the picker | done |
| Stream a chat response | done |
| Tool calling for agent sessions | done |
| European host end to end | done |
| Packaged and ready to publish | done |

## Requirements

Visual Studio Code 1.131 or newer. Copilot Chat ships with the editor, so there is
nothing else to install.

## Getting started

1. Install the extension.
2. Run **Eden AI: Manage Key and Region** from the Command Palette and paste your key.
   You can create one at [app.edenai.run](https://app.edenai.run/).
3. Tick the models you want. The command offers this straight after the key, and
   **Eden AI: Choose Models** opens it again whenever you want to change it. Nothing
   appears in the chat picker until something is ticked: the gateway lists around a
   thousand models and picking them for you is exactly what this extension avoids.
4. Open the chat view and choose one of them from the model picker. The Eden AI group
   is also listed under Language Models.

## Development

Running it from source:

1. `npm install`
2. `npm run compile`
3. Press `F5` to open an Extension Development Host, then follow the steps above in it.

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

## Publishing

What ships is an allowlist in `.vscodeignore`: the manifest, the readme, the changelog,
the licence, the icon and the compiled JavaScript. Twenty-five files, nothing else. A
file added to this repository does not ship unless it is named there, and
`verify-package` opens the built archive and refuses anything that is in it and should
not be, including a compiled test and an inlined source map.

A release is a tag. Pushing `v0.1.0` starts two jobs. The first one has no credentials:
it refuses to go on unless the tag, the version in `package.json` and the first heading
in `CHANGELOG.md` name the same version and `main` can reach the tagged commit, then
runs the type check, the tests and the build, opens the package, and publishes the file
and its SHA-256 as an artifact. The second waits on the `marketplace` environment, so
what a person is asked to approve is a file that already exists and can be downloaded
and looked at. It checks the digest against the one the first job recorded and publishes
that exact file, in a job that checks out nothing and runs none of this repository's code.

There is no publishing token anywhere. The release authenticates with Trusted Publishing:
GitHub signs a short-lived token saying which repository, which workflow file and which
environment asked, and the Marketplace trades it for a credential good for fifteen
minutes, against a policy on the publisher that names those three things. Nothing is
stored, so nothing expires with a person, leaks out of a log or has to be rotated. It
also means the three names are part of the credential: renaming this repository, this
file or the `marketplace` environment stops the release rather than weakening it.

`docs/releasing.md` has the whole procedure: how to set each of these up, where to click,
how to run a release and what to do when one goes wrong.

Before the first tag, these have to exist outside this repository:

1. The Marketplace publisher `edenai`, display name **Eden AI**. Done.
2. `main` protected, with review required and the `check` job required to pass.
3. The `v*` tags restricted to whoever releases, and immutable.
4. The `marketplace` environment. Done: it holds one reviewer, allows self-review, and
   only tags matching `v*` may deploy to it.
5. A Trusted Publishing policy on the publisher naming this repository, `release.yml` and
   the `marketplace` environment. On a private repository the policy has to be used
   within 48 hours of being created or it lapses.

None of those are in this repository, and the workflow cannot stand in for them. What the
ancestry check establishes is that `main` could reach the tagged commit at the moment it
looked, which is not the same as the commit having been reviewed: on an unprotected
branch a direct push is reachable too. It is worth having because it rules out a tag on a
commit that was never on the branch at all, and worth nothing on its own. The same goes
for the environment: the workflow names it, and naming an environment does not create its
reviewers. An environment without rules is not a gate.

Every action is pinned to a commit, with the version it corresponds to written beside it,
and a test refuses a bare tag. A tag is a label its owner can repoint at any time, which
in the publish job would be a standing agreement to run whatever that account publishes
next under this company's name. Dependabot watches those pins and the npm tree weekly.

VS Code typings are vendored at `src/vscode.d.ts` rather than taken from `@types/vscode`,
which has no release for the 1.131 floor this extension targets. The file carries its own
Microsoft copyright header and is MIT licensed.

The source is laid out so that the parts that can be tested without an editor do not
import one. `src/core` holds the shared vocabulary and the ports, `src/gateway` speaks
HTTP and is the only place besides storage that sees the key, `src/catalog` remembers what
each host answered, `src/chat` runs one completion from its first piece to a terminal
state, `src/tokens` estimates tokens, and `src/host` holds the thin adapters that talk to
VS Code. `src/extension.ts`
is the composition root: it is the only file allowed to construct and wire, and no module
imports it.

## Credits

Built by [MVS-source](https://github.com/MVS-source).

## License

MIT
