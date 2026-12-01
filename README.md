# Eden AI for Visual Studio Code

Around 1,000 models from 80+ providers in GitHub Copilot Chat, behind one Eden AI key.
Pick the handful you actually use, and send your requests to the global host or to the
European one.

[Eden AI](https://www.edenai.co/) · [Documentation](https://www.edenai.co/docs) ·
[Get a key](https://app.edenai.run/) · [Pricing](https://www.edenai.co/pricing)

## Before you start

You need Visual Studio Code 1.131 or newer, and an Eden AI key. Copilot Chat ships with
the editor, so there is nothing else to install.

VS Code supports these models [without a GitHub account and without a Copilot
plan](https://code.visualstudio.com/docs/agent-customization/model-providers). What you
run through them is billed by Eden AI at Eden AI's rates, not by GitHub, and it does not
count against any Copilot quota.

## Getting started

1. Install the extension.
2. Run **Eden AI: Manage Key and Region** from the Command Palette and paste your key.
   You can create one at [app.edenai.run](https://app.edenai.run/).
3. Tick the models you want. The command offers this straight after the key, and
   **Eden AI: Choose Models** opens it again whenever you want to change it. Nothing
   appears in the chat picker until something is ticked: the gateway lists around a
   thousand models, and picking them for you is exactly what this extension avoids.
4. Open the chat view and choose one of them from the model picker. The Eden AI group is
   also listed under Language Models.

## What it covers

Chat and agent sessions, including tool calling. Answers stream in as they are written.

It does not cover inline code completions, the grey suggestions you accept with Tab:
those stay with whatever provides them today. Images are not sent yet either, so a
conversation holding one is refused rather than answered without it.

If you work without a GitHub account, the editor also loses the small model it uses for
chat titles, commit messages and rename suggestions. Point `chat.utilityModel` and
`chat.utilitySmallModel` at a fast, inexpensive model you have ticked here and those
features keep working. Ticking a model for chat does not set them for you.

## Choosing a region

The setting decides which Eden AI host receives your requests. On the European host, a
model that host does not serve is refused before any provider is contacted, rather than
quietly answered somewhere else. Where a provider then runs the model it serves is a
question for that provider and for your Eden AI plan, not something an editor extension
can promise.

Each request goes to the host in force at the moment it is sent, and is never retried on
the other one. A chat that is already open keeps its history, so continuing one after
changing the region sends what was already said to the new host. Start a new chat to keep
a conversation on a single host.

## If something is missing

Nothing in the picker usually means no model is ticked. Run **Eden AI: Choose Models**.

On Copilot Business and Enterprise, an organization administrator can turn off
bring-your-own-key models for everyone, in which case the provider will not appear at all.
That is a setting on your Copilot plan rather than something this extension controls.

Anything else, open an issue on
[the repository](https://github.com/edenai/edenai-vscode/issues).

## Contributing

`docs/development.md` covers running it from source, how the code is laid out and how a
release is made. `docs/releasing.md` is the release procedure itself.

## Credits

Built by [MVS-source](https://github.com/MVS-source).

## License

MIT
