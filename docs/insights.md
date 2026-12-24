# Insights mode

The MainSequence libraries copy skills into a project, and a code assistant follows them
without saying so. The result works, but a person new to the platform never learns which
skill decided what, or why the result is a Job and not a script. Insights mode is a switch
the person turns on to see that: while it is on, an answer that used Main Sequence ends
with a short "Main Sequence insights" section naming the skills the assistant read, the
platform pieces it used, why it is built that way and what the person should know next.

Devtools owns the parts every host shares. A host only decides how the words reach its
model.

| Part | Where | What it is |
| --- | --- | --- |
| The person's choice | `insights.json` in the shared state directory | On or off, off until turned on. One file for the machine, so turning the mode on in one host turns it on in the others. |
| The project | `findInsightsProject(root)` | Whether a folder is a Main Sequence project, and which skills it holds. |
| The instruction | `insightsInstruction(project)`, `insightsContext(root)` | The words a host gives its model with a prompt. |
| The skill | `INSIGHTS_SKILL_MARKDOWN` | The longer guidance: the section's rules, plain wording for each platform piece and the common "why this and not that" comparisons. |

Nothing here reads a session or makes a network request.

## The action

```sh
ms-devtools insights                 # report the mode and what it adds in this folder
ms-devtools insights on              # turn it on
ms-devtools insights off --path DIR  # turn it off; report for DIR
```

```ts
const result = await tools.dispatch({ action: 'insights', mode: 'on', root: '/path/to/project' });
```

`mode` is `on` or `off`; left out, the action only reports. `root` is the folder the
conversation works in, and may be left out. The answer's `data`:

```json
{
  "enabled": true,
  "file": "/home/person/.config/mainsequence/insights.json",
  "project": {
    "root": "/path/to/project",
    "sources": [
      { "namespace": "mainsequence", "library": "mainsequence", "version": "…", "refreshCommand": "mainsequence code-repository update-agent-skills" },
      { "namespace": "team-notes", "library": null, "version": null, "refreshCommand": null }
    ],
    "missing": [
      { "namespace": "metatables", "library": "mainsequence-metatable", "refreshCommand": "metatables copy-metatables-skills" }
    ]
  },
  "instruction": "Main Sequence insights mode is on: …"
}
```

`project` is null without a `root` or when the folder is not a Main Sequence project.
`instruction` is null while the mode is off or outside a Main Sequence project. A setting
file that cannot be read is a `STORE_ERROR`; choosing on or off again replaces it. Hosts may
inject `insightsPath`.

## What makes a folder a Main Sequence project

Each library copies its skills to its own folder under `.agents/skills/` and writes a
`PINNED_FROM.txt` beside them, naming the library, the version the skills came from and the
command that copies them again. `findInsightsProject` reads those pins:

- `sources` lists the folders under `.agents/skills/`, at most twelve. A folder without a
  pin is guidance the project wrote itself: `library` is null. Skills the platform publishes
  carry an owner in place of a library and are named as the platform's.
- `missing` lists known libraries that are installed in the project (in its `.venv`, or in
  `node_modules` for the Command Center SDK) while their skill folder is absent, each with
  the library's own command. Devtools never runs that command: the instruction tells the
  model to name it and to run it only when the person asks.
- The search starts at `root` and goes up to the checkout's own folder, never above it.
- A folder is a Main Sequence project when at least one source has a library, or a library
  is missing its skills. The project's own guidance alone is not enough.

A pin file is project content that ends up in the model's instructions, so only plain
library names, versions and command lines are taken from it. Anything else is left out,
and so is the path the library was installed at.

## How a host uses it

A host calls `insightsContext(root)` when it composes a prompt and gives its model the
string it returns; null means add nothing. The call reads one small file and a few pin
files, and never throws.

- The instruction binds only the reply to a message that carries it, and says so. A host
  that stops sending it has turned the mode off, with no further message to the model.
- `insightsContext(root, { brief: true })` returns a one-line reminder for a conversation
  that already carries the full instruction. A host that cannot tell sends the full one.
- The instruction points at the `mainsequence-insights` skill. Devtools carries no skill
  folder ([ADR 0003](adr/0003-codex-plugin-extraction.md)): a host plugin writes
  `INSIGHTS_SKILL_MARKDOWN` to `skills/mainsequence-insights/SKILL.md` in its own artifact
  when it is built, so every host teaches the same words.
- `INSIGHTS_SECTION_TITLE` is the section's title, for a host that recognises or styles it.

The first line of the section, "Skills I read", is the model's own report. The instruction
tells it to name only skills it really opened and to write "none" otherwise. A host that
can observe its model's file reads may check that line against them.
