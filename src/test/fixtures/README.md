# Recorded answers

`models-global.json` and `models-eu.json` are the real answer of
`GET /v3/models?view=models`, recorded from `api.edenai.run` and `api.eu.edenai.run` on
26 November 2026. The endpoint is public, so neither file ever held a key.

The entries are verbatim. Two things were reduced: the number of entries, and the number
of endpoints inside each entry. Nothing inside an entry or an endpoint was edited, so a
parser that is too strict about a field it does not read still fails here.

The entries were chosen for what they make awkward:

| Entry | Why it is here |
| --- | --- |
| `claude-sonnet-5.5` | the ordinary case, tools and images, in both files |
| `deepseek-v4.1-flash-1017` | endpoints that disagree on the window and on tool calling |
| `command-a-translate-08-2025` | no output limit published |
| `nano-banana-pro-preview` | no context window, but both limits |
| `carina-60b` | no numbers at all |
| `~deepseek-flash-latest` | an alias |
| `gemini-4-argon`, `mistral-large-4` | European only in practice, and endpoints that disagree |

To record them again, fetch both URLs and keep the same entries.
