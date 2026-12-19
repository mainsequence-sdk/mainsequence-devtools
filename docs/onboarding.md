# Onboarding checklist

The platform keeps one guided onboarding checklist per person: which steps the person sees,
their order, where each step is done and whether it is done. Command Center shows it in its
Tutorial, and the host plugins show the same list in their panes. Devtools reads and changes it
for the hosts, as the signed-in person.

## Actions

| Action | Does | Answer |
| --- | --- | --- |
| `onboarding` | Reads `GET /api/v1/onboarding/` | The checklist |
| `onboarding-step` | Posts `{"action": stepAction}` to `POST /api/v1/onboarding/steps/{stepKey}/`; `stepAction` is `mark_done`, `turn_off`, `turn_on` or `redo` | The whole checklist again |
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
      "key": "connect_cloud", "scope": "organization", "place": "command_center",
      "status": "in_progress", "turnedOff": false, "completedAt": null, "completedHow": null,
      "number": 2, "title": "Connect your organization's cloud",
      "description": "The products run in a cloud account your organization owns.",
      "label": "In progress", "scopeLabel": "Organization", "placeLabel": "In Command Center",
      "actions": [{ "action": "mark_done", "label": "Mark as done" }, { "action": "turn_off", "label": "Turn off" }]
    }
  ],
  "done": 1, "total": 2, "currentStepKey": "connect_cloud", "settled": false
}
```

- `scope` is `user` (the person's own step, under "You") or `organization` (done once for the
  whole Organization, under "Organization").
- `place` is where the person does the step: `command_center`, or `harness`, their code
  assistant through a MainSequence plugin, whichever plugin it is.
- `status` is `todo`, `in_progress`, `failed` or `done`; `completedHow` is `recorded` (the
  platform saw the action), `marked` (the person marked it) or null.
- The steps keep the platform's order. Devtools adds the words of every step it knows, the
  same words as Command Center's, and leaves out a step it does not know or cannot read (an
  unknown `place` or `status`, for example), as Command Center does. `number` is the step's
  place among the steps shown.
- `label` is what the status mark says: the status, or "Turned off" whenever the step is
  turned off. `placeLabel` is "In Command Center" for a `command_center` step and null for a
  step done in the code assistant: a step done where it is shown says nothing about where.
- `actions` are the person's actions in the step's state: Mark as done and Turn off while it
  is pending, Redo once done, Turn on while turned off.
- `done` and `total` count the steps that are not turned off. `currentStepKey` is the first
  step that is neither done nor turned off, else the last step. `settled` is true when every
  step is done or turned off.

The result's `summary` says the same in one line, such as "1 of 2 onboarding steps done.
Next: step 2, Connect your organization's cloud, done in Command Center.", so a model can
repeat it.

## What hosts do

- Show every step in one list, in the platform's order, grouped by `scopeLabel` where its
  first step comes.
- Guide only the `harness` steps. A `command_center` step is shown under a header of another
  color with its `placeLabel` and an Open in Command Center control (`onboarding-link`); it is
  not guided.
- Offer the step's `actions` on every step. Replace the list with each answer.
- Read the checklist again when the pane opens or shows the checklist, and after the person
  returns from Command Center. Never poll.
- Give the model the read (`onboarding`) only. Marking, turning off, turning on and redoing a
  step are the person's own actions in the pane.
