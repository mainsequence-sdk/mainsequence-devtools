# Onboarding checklist

The platform keeps one guided onboarding checklist per person: which steps the person sees,
their order, where each step is done and whether it is done. Command Center shows it in its
Tutorial, and the host plugins show the same list in their panes. Devtools reads and changes it
for the hosts, as the signed-in person.

## Actions

| Action | Does | Answer |
| --- | --- | --- |
| `onboarding` | Reads `GET /api/v1/onboarding/` | The checklist |
| `onboarding-step` | Posts `{"action": stepAction}` to `POST /api/v1/onboarding/steps/{stepKey}/`; `stepAction` is one of the step's `actions` | The whole checklist again |
| `onboarding-check` | Checks on this computer the step named by `stepKey`, when its `localCheck` is set, and marks it done once every check passes. Takes `baseDir` (the repositories folder), and optionally `copy` (a folder the host knows as a copy) and `mark: false` (check without marking) | `{ checklist, check }` |
| `onboarding-link` | Opens Command Center at its app root (`/app`) from the host's `commandCenterUrl` | `{ url }` |

`onboarding` and `onboarding-step` accept `backend` and `expectedAccount` like the other
account-bound actions. The checklist belongs to the person, not to an environment, so neither
action takes one: a pane can show it before an environment is chosen. `onboarding-link` needs
no session; it opens only HTTP(S) addresses without credentials.

The platform answers a person without an Organization with HTTP 403, which devtools reports as
`FORBIDDEN`; hosts then show no checklist. A step the person does not see any more (HTTP 404)
is answered with a `failure` result whose `error.code` is `INVALID_REQUEST` and whose `data`
is the checklist read again, so the host shows the list the platform has now. Backend errors
other than 401 and 403 keep the HTTP status as `ToolingError.httpStatus`.

## The checklist

```json
{
  "steps": [
    {
      "key": "run_migration_job", "scope": "user", "place": "harness",
      "status": "todo", "turnedOff": false, "completedAt": null, "completedHow": null,
      "tutorial": "own_project", "answer": null, "repositoryName": "example-tutorial",
      "repositoryUid": "6f0c…", "number": 5, "title": "Run the migration job",
      "description": "Data needs a place before anything can fill it. …",
      "unlocks": ["Your tables created for you", "…"], "note": "Done in your code assistant, as you follow the tutorial in example-tutorial.",
      "completedWhen": "Done when a run of the migration job from example-tutorial succeeded.",
      "label": "Todo", "scopeLabel": "User", "placeLabel": null,
      "actions": [{ "action": "mark_done", "label": "Mark done" }, { "action": "turn_off", "label": "Turn off" }]
    }
  ],
  "tutorials": [
    { "key": "own_project", "title": "Build your own project", "introduction": { "text": "…", "points": ["…"] },
      "number": 3, "stepKeys": ["run_migration_job"], "done": 0, "total": 1, "settled": false }
  ],
  "done": 4, "total": 5, "currentStepKey": "run_migration_job", "currentTutorialKey": "own_project",
  "settled": false, "unreadable": 0
}
```

(The other steps and tutorials are left out of this example.)

- Every step the platform sends is kept, in the platform's order, also one devtools has never
  heard of. `number` is its place in the whole checklist.
- `title` and `description` are the platform's. Devtools has no words of its own: without them,
  `title` is the key made readable and `description` is null.
- `tutorials` are the sets of steps on one subject, in the order the platform first names them,
  each with its own `done`, `total` and `settled`. The title comes from the platform, else
  from the key; it is null for steps the platform sends without a tutorial. `introduction` is what
  the platform says before a tutorial's first step when it opens a new stage (`text` and
  `points`), null when it says nothing. `tutorial` on a step is null when the platform names none.
- `scope`, `place` and `status` are the platform's values, also ones devtools has never heard of.
  `place` is `command_center`, or `harness`: the person's code assistant through a MainSequence
  plugin. Only the status `done` counts as done.
- `completedHow` is `recorded` (the platform saw the action), `marked` (the person marked it) or null.
- `answer` is the answer to the step's question, and `repositoryName` the repository the step is
  done in; both are null when there is none. `repositoryUid` is that repository's UID once the
  person created it; with the name it identifies the checkout to work in.
- `unlocks` and `note` are the platform's words: what the person can do or has once the step is
  done, and a note such as who does it or what to ask. `unlocks` is empty and `note` null when
  the platform sends none.
- `completedWhen` is what completes a `harness` step, and is null on steps done elsewhere. How to
  do a `harness` step is the tutorial in its repository: the repository holds it together with the
  guidance its code assistant reads (`AGENTS.md`). A repository that is not set up on the person's
  computer yet is set up first with the `setup` action, which leaves it connected to MainSequence;
  then there is a tutorial to follow. The platform sends
  no instructions, and a step reads the same with or without an `instructions` field. A host guides
  a `harness` step by that tutorial and `completedWhen`; it never makes up the step's words.
- `localCheck` is the platform's `local_check`: `repository_setup` on the `harness` step that sets
  the repository up on the person's computer, which the platform cannot see. It is null on every
  other step, when the platform sends no `local_check`, and for a check this version does not know.
- `label`, `scopeLabel` and `placeLabel` are the platform's `status_label`, `scope_label` and
  `place_label`, else the value made readable. `placeLabel` is null for a `harness` step without one.
- `actions` are the platform's. While it lists none, they are the ones its step route takes in the
  step's state, named by their keys: Mark done and Turn off while it is pending, Redo once done,
  Turn on while turned off.
- `done` and `total` count the steps that are not turned off. `currentStepKey` is the
  platform's `current_step_key`, else the first step neither done nor turned off, else the last.
- `unreadable` counts the steps this version cannot read, such as one without a `status`. `settled` is true when every step is done or turned off and none is unreadable.

The result's `summary` says the same in one line, such as "3 of 5 onboarding steps done. Next:
Own project, step 2 of 3, Run migration job, in the repository example-tutorial (UID 6f0c…),
done here in the code assistant. If example-tutorial is not set up on this computer yet, the person
sets it up from MainSequence first; then follow the tutorial and guidance in example-tutorial (its AGENTS.md) until the
step is complete. Done when a run of the migration job from example-tutorial succeeded.", so a
model can repeat it. For a `harness` step it names the repository and its UID, says who sets it
up on this computer when it is not there yet and to follow its tutorial and `AGENTS.md`, and ends
with the platform's `completedWhen`, so the model knows where the steps are and when the step is
complete. Before the repository has a UID, the summary only sends to its tutorial. For a step
with `localCheck` it says that the person presses Set up locally. Devtools writes
no step-specific words of its own.

## The check on this computer

`onboarding-check` reads the checklist and checks the step's repository, in this order:

1. `repository`: it is in the Organization, found by the step's `repositoryUid`, else as the only
   one with exactly its `repositoryName`; its branch is initialized and it is linked to GitHub.
2. `copy`: a working copy is on this computer, at `copy` or where `setup` clones it. Its Git origin
   must be the repository's; a folder's name proves nothing.
3. `connection`: the copy's `.env` names the backend in `MAINSEQUENCE_ENDPOINT`, and its branch is
   one the platform has.

`check.items` has each one with its `label`, `done` and a `detail` that says what is missing.
`check.setup` is the `branch` and `destination` for `setup` when there is no copy yet, and
`check.connect` is true when `env-cleanup` on `check.root` is all that is missing. The check writes
nothing on the computer. When `check.passed` is true and the step offers `mark_done`, devtools sends
it and answers with the new checklist and `check.marked` true. `check` is null for a step that is
settled or has no `localCheck`: such a step is never marked by devtools.

## What hosts do

- Show the steps under their tutorials, in the platform's order, open at the current one. Never
  say everything is done unless `settled` is true; when `unreadable` is not 0, say an update is
  needed to see the rest.
- Guide only the `harness` steps. A `command_center` step is shown with its `placeLabel` and an Open in Command Center control (`onboarding-link`); it is
  not guided.
- Offer the step's `actions` on every step. Replace the list with each answer.
- Read the checklist again when the pane opens or shows the checklist, and after the person
  returns from Command Center. Never poll.
- Give the model the read (`onboarding`) only. Marking, turning off, turning on and redoing a
  step are the person's own actions in the pane. When `completedWhen` says the step is marked
  done, the model checks that the rest of it holds, then asks the person to mark it done there.
- For a step with `localCheck`, offer `setup` with `check.setup`, after the person confirms the
  branch and the folder, and send `onboarding-check` when the step is shown, after the setup and
  when the person asks. After the person's `redo`, send `mark: false` until they ask again.
