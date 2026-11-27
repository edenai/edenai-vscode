# Changelog

## 0.1.0

First release.

- Register Eden AI as a model provider for Copilot Chat, with the key kept in VS Code
  secure storage and never written to a settings file.
- Read the model catalogue live from the gateway rather than from a list in this
  repository, and remember each host's answer for a few minutes.
- Choose which of those models appear in the chat picker. Nothing appears until
  something is ticked.
- Stream a chat response, with cancellation, and report a refusal in the host's own
  words.
- Call tools, so agent sessions work: parallel calls, arguments that arrive a few
  characters at a time, and results sent back.
- Choose between the global host and the European one. Each request goes to the host in
  force when it is sent and is never retried on the other. A chat already open keeps its
  history, so continuing one after a change sends what was already said to the new host.

Images are not sent yet: a conversation holding one is refused rather than answered
without it.
