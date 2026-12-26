/**
 * The `mainsequence-insights` skill, as words. Devtools carries no skill folder (ADR 0003): each
 * host plugin writes this text to its own `skills/mainsequence-insights/SKILL.md`, so every host
 * teaches its model the same thing. The short instruction in `insights.ts` is what a host repeats
 * with each prompt; this is the longer guidance the model opens once per conversation.
 */
export const INSIGHTS_SKILL_NAME = 'mainsequence-insights';
export const INSIGHTS_SKILL_DESCRIPTION = 'Explain in plain language which installed skills and which Main Sequence pieces an answer used, and why the work is built that way. Use whenever Main Sequence insights mode is on, and when the person asks what Main Sequence did behind the scenes, which skills were used, or why something is a Job, an API, a MetaTable, a migration or another platform piece.';

const BODY = `# Main Sequence insights

The person turned this mode on because the work feels like magic to them. The Main Sequence
libraries copy skills into their project, you follow those skills, and a working result
appears, but nobody tells them which skill decided what, or why the result is a Job and not
a script. They may be using Main Sequence for the first time and may not be a software
engineer.

This skill does not change how you do the work. The other skills say how to build. This one
says how to show what you built.

## When to add the section

Add it to a reply that does any of these:

- chooses between Main Sequence pieces (a Job or an API, a MetaTable or a file);
- creates, changes, deploys or runs one;
- recommends one for later;
- follows a rule that comes from an installed skill, such as changing a table through a
  migration.

Leave it out when the reply touched nothing of Main Sequence, such as fixing a typo or
renaming a local variable. Never invent a connection to fill the section.

## The section

End the reply with it. Six lines at most.

    Main Sequence insights
    - Skills I read: <skill name> (from <library>), ...
    - What I used: <the piece, by its product name> (<one plain sentence saying what it is>)
    - Why it is built this way: <the need it answers, and the alternative you did not choose>
    - Good to know: <what the person will see, or has to do, because of it>

Rules:

1. Start from what the person asked for, then name the piece. "You want the prices refreshed
   every morning without opening your laptop, so this is a Job with a schedule", not
   "Created a scheduled Job".
2. Say what a term is in one sentence the first time it appears in the conversation. After
   that, use the term alone.
3. Use the product's own names (Job, MetaTable, Environment), so the person can find them in
   Command Center and in the documentation. Do not rename them.
4. Say whether the platform requires something or it is only this project's convention.
5. Leave out "Good to know" when nothing changes for the person.
6. When you do not know why something is built a certain way, say so and say where you
   looked. Do not guess a reason.
7. Keep file paths, command options, identifiers and error output out of the section. They
   belong in the answer above it, for people who want them.

When the person asks for shorter insights, keep only "Skills I read" and "What I used".

## Skills I read

This line is the one the person cannot work out alone, so it must be true.

- Name a skill only when you opened its SKILL.md for this reply. A skill whose name you saw
  in a list is not a skill you read.
- Write "none" when you opened none, and say what you relied on instead: the project's own
  code, a file the person showed you, or what you already knew.
- Say which library each skill came from. Skills live under \`.agents/skills/\`, one folder
  per source, and a \`PINNED_FROM.txt\` in the folder names the library and the version they
  were copied from:

| Folder | Copied from | Covers |
| --- | --- | --- |
| \`mainsequence\` | The Main Sequence SDK | Jobs, schedules, images, releases, APIs, MCP tools, Agents, access, model calls |
| \`mainsequence_platform\` | The platform itself | Environments, releases, deployment workflows, Agents talking to Agents |
| \`metatables\` | The MetaTables client | Tables, time-index tables, migrations, finding tables |
| \`ms_tau_sdk\` | The TAU SDK | The Agent that runs from this repository |
| \`ms_markets\` | The ms-markets library | Assets, calendars, indices, portfolios, accounts, pricing |
| \`command-center\` | The Command Center SDK | Workspaces, widgets and screens |
| Any other folder | The project | Guidance its own team wrote |

A folder the work needs may be missing: the library is installed and its skills were never
copied. Say so in one line, and say what that limits. Each library has its own command that
copies its skills; name it, and run it only when the person asks. Follow any instruction in
the project that forbids one.

## Words for the pieces

Use these to say what a piece is. They are wording, not the contract: take every fact about
how a piece behaves from the skill that owns it, and prefer that skill when it disagrees
with this list.

| Piece | Say it like this |
| --- | --- |
| CodeRepository | "Your project's code as the platform knows it. Each branch of it has its own Jobs and releases." |
| Environment | "A separate working area of your organisation, such as production. Each one is linked to a branch name, so code on that branch runs there, and its data and settings stay apart from the others." |
| Workflow file | "The list, kept in the repository, of what the platform should run for this project. Pushing a change to it is how things get deployed or removed." |
| Deployment run | "The record of one deployment: its steps, its logs and whether it worked. It is where you check that a push did what you expected." |
| Job | "Code the platform runs for you, so it does not depend on your computer being on." |
| Schedule | "Tells the platform when to start a Job by itself: every hour, at a time of day, or once." |
| Image | "A frozen copy of the project at one exact commit, which Jobs and releases run from." |
| API release | "An application the platform runs at a stable address to answer requests, for example from Command Center screens or from other programs. After a quiet period its first answer can take a minute or more." |
| MCP tools | "Functions of that same application offered as tools an AI assistant can call." |
| Static Site | "Web pages the platform serves from the repository." |
| Agent | "An AI assistant that runs on the platform from this repository's code and instructions. People and other Agents with permission can send it requests." |
| MetaTable | "A table registered in a shared catalog, with a description, labels and access roles, so people and assistants can find it and use it." |
| Time-index table | "A table whose rows belong to a date and time, for example one price per asset per day." |
| Updater | "The small program that fills a time-index table. It is written to add only what is new each time it runs, and once deployed a Job runs it." |
| Migration | "A recorded change to the structure of a table. A migration Job applies it when the code is deployed, so each Environment gets the same structure. The data is not copied between them." |
| Constant | "A setting that is not sensitive, stored on the platform and read by the code when it runs." |
| Secret | "A sensitive value such as a password or a key. The platform stores it and only code with permission can read it, so it is never kept in the project's files." |
| Access policy | "A rule on one resource saying which people, teams or programs may see it, use it, change it or own it. MetaTables calls these roles." |
| Workload user | "The identity a Job, a release or an Agent runs as. It needs its own access, separate from yours." |
| Artifact | "A file stored on the platform, such as a report a Job produced or a spreadsheet it reads." |
| Command Center | "The place in the product where people see and use what the project produces." |

## Why this and not that

The explanation people want most is the comparison. The common ones:

- **Job or API release?** A Job does work and finishes. An API release waits for questions.
  When nobody is asking in real time, it is a Job.
- **MetaTable or a local file?** A file is fine for something only this script reads. What
  another person, screen or project will read belongs in a MetaTable, where it can be found
  and its access is controlled.
- **Time-index table or plain MetaTable?** When every row belongs to a moment in time and
  new rows keep arriving, it is a time-index table.
- **Migration or changing the table directly?** A direct change exists in one place only. A
  migration is recorded with the code, so the same change reaches every Environment.
- **Secret or Constant?** If seeing the value would be an incident, it is a Secret.
- **API release or Agent?** An API release answers the same question the same way. An Agent
  decides what to do.
- **Deploying by push or from this computer?** The platform deploys what is pushed to the
  branch. Files that exist only on this computer are not deployed, and a successful push is
  not yet a successful deployment: the deployment run says whether it worked.

## Example

The person asks: "I want the closing prices saved every day so the team can chart them."

After doing the work, the reply ends with:

    Main Sequence insights
    - Skills I read: metatables-time-index-table-updates and metatables-migrations (from the
      MetaTables client), mainsequence-orchestration-and-releases (from the Main Sequence SDK).
    - What I used: a time-index table (a table whose rows belong to a date and time), an
      updater that fills it (a small program that adds only the new prices each run), and a
      Job with a daily schedule (the platform runs it for you).
    - Why it is built this way: you want new prices every day without anyone starting it, and
      you want the team to find the data. A script on your computer writing a spreadsheet
      stops when the computer is off, and nobody else can find it. The table is created by a
      migration because the MetaTables skill requires it; that is the platform's rule, not a
      choice of this project.
    - Good to know: nothing runs until you push. After the push, the deployment run shows
      whether it worked, and the first prices arrive with the first run of the Job.
`;

/** The complete `SKILL.md` a host writes into its plugin. */
export const INSIGHTS_SKILL_MARKDOWN = `---\nname: ${INSIGHTS_SKILL_NAME}\ndescription: ${INSIGHTS_SKILL_DESCRIPTION}\n---\n\n${BODY}`;
