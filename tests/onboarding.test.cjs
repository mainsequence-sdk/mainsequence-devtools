const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createDevTools, createNodeHost, parseOnboardingChecklist, onboardingSummary, OnboardingClient, ToolingError } = require('../dist');
const { project, git } = require('./helpers.cjs');

const backend = 'https://fixture.example';
const step = (key, extra = {}) => ({ key, scope: 'user', place: 'command_center', status: 'todo', turned_off: false, completed_at: null, completed_how: null, ...extra });
const body = steps => ({ steps });

/** A platform stand-in: the onboarding routes over one list of steps, and the account check. */
function fixture(initial = [step('connect_code_assistant', { status: 'done', completed_at: '2026-12-16T16:30:00Z', completed_how: 'recorded' }), step('connect_cloud', { scope: 'organization' })]) {
  const calls = [], state = { steps: initial, username: 'fixture', opened: [], forbidden: false, hidden: new Set() };
  const fetch = async (url, init = {}) => {
    const u = new URL(url), method = init.method || 'GET';
    calls.push({ path: u.pathname, method, body: init.body ? JSON.parse(init.body) : undefined });
    if (u.pathname === '/api/v1/users/me/') return Response.json({ username: state.username });
    if (state.forbidden) return Response.json({ detail: 'Onboarding requires a user organization.' }, { status: 403 });
    if (u.pathname === '/api/v1/onboarding/' && method === 'GET') return Response.json(body(state.steps));
    const match = /^\/api\/v1\/onboarding\/steps\/([^/]+)\/$/.exec(u.pathname);
    if (match && method === 'POST') {
      const key = decodeURIComponent(match[1]), target = state.steps.find(s => s.key === key);
      if (!target || state.hidden.has(key)) { state.steps = state.steps.filter(s => s.key !== key); return Response.json({ detail: 'Onboarding step not found.' }, { status: 404 }); }
      const { action } = JSON.parse(init.body);
      if (action === 'mark_done') Object.assign(target, { status: 'done', completed_at: '2026-12-19T10:00:00Z', completed_how: 'marked' });
      if (action === 'redo') Object.assign(target, { status: 'todo', completed_at: null, completed_how: null });
      if (action === 'turn_off') target.turned_off = true;
      if (action === 'turn_on') target.turned_off = false;
      return Response.json(body(state.steps));
    }
    return Response.json({ detail: 'not found' }, { status: 404 });
  };
  const host = { ...createNodeHost(), openBrowser: async url => { state.opened.push(url); return true; } };
  const devtools = createDevTools({ host, env: { MAINSEQUENCE_ENDPOINT: backend, MAINSEQUENCE_ACCESS_TOKEN: 'synthetic-secret' }, fetch });
  return { calls, state, run: (action, args = {}) => devtools.dispatch({ action, backend, ...args }) };
}

test('every step the platform sends is kept, in its order and tutorial, also one devtools does not know', () => {
  const done = { status: 'done', completed_at: '2026-12-16T16:30:00Z', completed_how: 'recorded' };
  const checklist = parseOnboardingChecklist(body([
    step('connect_code_assistant', { ...done, tutorial: 'platform_setup', extra: 'ignored' }),
    step('connect_cloud', { ...done, scope: 'organization', tutorial: 'platform_setup' }),
    step('explore_project', { tutorial: 'projects', turned_off: true }),
    step('a_future_step', { ...done, tutorial: 'own_project', repository_name: 'example-tutorial', answer: 'own' }),
    step('run_migration_job', { place: 'harness', tutorial: 'own_project', repository_name: 'example-tutorial' }),
    step('deploy_tutorial_api', { place: 'harness', tutorial: 'own_project' }),
  ]));
  assert.deepEqual(checklist.steps.map(s => [s.number, s.title]), [[1, 'Connect code assistant'], [2, 'Connect cloud'],
    [3, 'Explore project'], [4, 'A future step'], [5, 'Run migration job'], [6, 'Deploy tutorial api']]);
  assert.deepEqual(checklist.tutorials, [
    { key: 'platform_setup', title: 'Platform setup', introduction: null, number: 1, stepKeys: ['connect_code_assistant', 'connect_cloud'], done: 2, total: 2, settled: true },
    { key: 'projects', title: 'Projects', introduction: null, number: 2, stepKeys: ['explore_project'], done: 0, total: 0, settled: true },
    { key: 'own_project', title: 'Own project', introduction: null, number: 3, stepKeys: ['a_future_step', 'run_migration_job', 'deploy_tutorial_api'], done: 1, total: 3, settled: false },
  ]);
  const [assistant, cloud, , future, migration] = checklist.steps;
  assert.deepEqual([assistant.completedHow, assistant.extra, assistant.repositoryName], ['recorded', undefined, null]);
  assert.deepEqual([assistant.scopeLabel, cloud.scopeLabel, cloud.placeLabel, migration.placeLabel], ['User', 'Organization', 'Command center', null]);
  assert.deepEqual([future.description, future.answer, future.repositoryName], [null, 'own', 'example-tutorial']);
  assert.deepEqual([checklist.done, checklist.total, checklist.currentStepKey, checklist.currentTutorialKey, checklist.settled], [3, 5, 'run_migration_job', 'own_project', false]);
  assert.equal(onboardingSummary(checklist), '3 of 5 onboarding steps done. Next: Own project, step 2 of 3, Run migration job, in the repository example-tutorial, '
    + 'done here in the code assistant by following the tutorial and guidance in example-tutorial (its AGENTS.md) until the step is complete.');
  assert.throws(() => parseOnboardingChecklist(null), error => error instanceof ToolingError && error.code === 'API_ERROR');
  assert.throws(() => parseOnboardingChecklist({ steps: {} }), /could not be read/);
});

test("a step's words are the platform's, and a step without a title is named by its key", () => {
  const { steps, tutorials } = parseOnboardingChecklist(body([
    step('connect_cloud', { tutorial: 'projects', title: 'Bring your cloud', description: 'Why it matters.', tutorial_title: 'First steps' }),
    step('install_metatables', { tutorial: 'projects', title: ' ', description: 7 }),
  ]));
  assert.deepEqual(steps.map(s => [s.title, s.description]), [['Bring your cloud', 'Why it matters.'], ['Install metatables', null]]);
  assert.deepEqual(tutorials.map(t => t.title), ['First steps']);
});

test("a step done in the code assistant is guided by its repository's tutorial, what completes it and the repository", () => {
  const migration = { place: 'harness', tutorial: 'own_project', title: 'Run the migration job', repository_name: 'example-tutorial', repository_uid: 'repo-uid',
    note: 'Done in your code assistant, as you follow the tutorial in example-tutorial.', completed_when: 'Done when its migration job succeeded.' };
  const read = extra => parseOnboardingChecklist({
    current_step_key: 'run_migration_job',
    tutorials: [{ key: 'own_project', title: 'Build your own project', introduction: { text: 'Build one of your own.', points: ['Yours', ' ', 7] } }, { key: 'broken', introduction: { points: [] } }],
    steps: [
      step('create_tutorial_repository', { status: 'done', tutorial: 'own_project', repository_name: 'example-tutorial', repository_uid: 'repo-uid', unlocks: ['A name', '', 'A home'], note: 'Use exactly this name.' }),
      step('run_migration_job', { ...migration, ...extra }),
    ],
  });
  const checklist = read();
  const [created, harness] = checklist.steps;
  assert.deepEqual([created.unlocks, created.note, created.completedWhen], [['A name', 'A home'], 'Use exactly this name.', null]);
  assert.deepEqual([harness.repositoryUid, harness.note, harness.completedWhen, 'instructions' in harness],
    ['repo-uid', 'Done in your code assistant, as you follow the tutorial in example-tutorial.', 'Done when its migration job succeeded.', false]);
  assert.deepEqual(checklist.tutorials.map(t => [t.title, t.introduction]), [['Build your own project', { text: 'Build one of your own.', points: ['Yours'] }]]);
  assert.equal(onboardingSummary(checklist), '1 of 2 onboarding steps done. Next: Build your own project, step 2 of 2, Run the migration job, '
    + 'in the repository example-tutorial (UID repo-uid), done here in the code assistant. If example-tutorial is not set up on this computer yet, '
    + 'the person sets it up from MainSequence first; then follow the tutorial and guidance in example-tutorial (its AGENTS.md) '
    + 'until the step is complete. Done when its migration job succeeded.');
  // A step reads the same with or without the instructions an older platform sent.
  const older = read({ instructions: 'Push example-tutorial and follow the migration job.' });
  assert.deepEqual(older, checklist);
  assert.equal(onboardingSummary(older), onboardingSummary(checklist));
  // Before the repository has a UID there is nothing to set up: the summary sends to its tutorial.
  assert.doesNotMatch(onboardingSummary(checklist), /set-up-locally/, 'no command the person may not have');
  assert.match(onboardingSummary(read({ repository_uid: null })), /, done here in the code assistant by following the tutorial and guidance in example-tutorial \(its AGENTS\.md\) until the step is complete\. Done when/);
  // Without a repository, the summary names none and still says what completes the step.
  assert.equal(onboardingSummary(read({ repository_name: null, repository_uid: null })), '1 of 2 onboarding steps done. Next: Build your own project, step 2 of 2, '
    + 'Run the migration job, done here in the code assistant. Done when its migration job succeeded.');
});

test("labels, actions and the current step are the platform's when it sends them", () => {
  const checklist = parseOnboardingChecklist({ current_step_key: 'second', steps: [
    step('first'),
    step('second', { status: 'waiting_for_you', status_label: 'Waiting', place: 'harness', place_label: 'Here', scope_label: 'Yours', actions: [{ action: 'skip', label: 'Skip it' }, { action: 'redo' }, { action: '../x' }, 'no'] }),
    step('third', { status: 'waiting_for_you', place: 'somewhere_new', actions: [] }),
  ] });
  const [, second, third] = checklist.steps;
  assert.deepEqual([second.label, second.placeLabel, second.scopeLabel], ['Waiting', 'Here', 'Yours']);
  assert.deepEqual(second.actions, [{ action: 'skip', label: 'Skip it' }, { action: 'redo', label: 'Redo' }]);
  assert.deepEqual([third.label, third.placeLabel, third.actions], ['Waiting for you', 'Somewhere new', []]);
  assert.deepEqual([checklist.currentStepKey, checklist.done, checklist.settled, checklist.unreadable], ['second', 0, false, 0]);
  // Without tutorials there is one group, and it has no made-up title.
  assert.deepEqual(checklist.tutorials.map(item => [item.key, item.title]), [[null, null]]);
});

test('a step that cannot be read is counted, and the checklist never says everything is done', () => {
  const checklist = parseOnboardingChecklist(body([step('connect_cloud', { status: 'done' }), step('run_market_job', { status: null }), step('later', { turned_off: 'no' }), { key: 'x' }, 'not a step']));
  assert.deepEqual([checklist.steps.length, checklist.unreadable, checklist.settled], [1, 4, false]);
  assert.equal(onboardingSummary(checklist), '1 of 1 onboarding steps done. 4 more could not be read by this version of the MainSequence tools; update them.');
  assert.match(onboardingSummary(parseOnboardingChecklist(body(['not a step']))), /No onboarding step can be shown\. 1 more/);
});

test('a step offers the actions of its state, and a turned-off step leaves the count', () => {
  const checklist = parseOnboardingChecklist(body([
    step('connect_code_assistant', { status: 'done', turned_off: true }),
    step('connect_cloud', { scope: 'organization', place: 'harness', status: 'failed' }),
  ]));
  const [assistant, cloud] = checklist.steps;
  assert.deepEqual(assistant.actions, [{ action: 'turn_on', label: 'Turn on' }]);
  assert.equal(assistant.label, 'Turned off');
  assert.deepEqual(cloud.actions.map(a => a.label), ['Mark done', 'Turn off']);
  // A step done in the code assistant says nothing about where it is done.
  assert.equal(cloud.placeLabel, null);
  assert.deepEqual([checklist.done, checklist.total, checklist.currentStepKey], [0, 1, 'connect_cloud']);
  const done = parseOnboardingChecklist(body([step('connect_cloud', { status: 'done' })]));
  assert.deepEqual(done.steps[0].actions, [{ action: 'redo', label: 'Redo' }]);
  assert.deepEqual([done.currentStepKey, done.settled], ['connect_cloud', true]);
  assert.deepEqual(parseOnboardingChecklist(body([])), { steps: [], tutorials: [], done: 0, total: 0, currentStepKey: null, currentTutorialKey: null, settled: true, unreadable: 0 });
});

test('onboarding reads the checklist as the bound account, with a summary a model can repeat', async () => {
  const f = fixture();
  const result = await f.run('onboarding', { expectedAccount: 'fixture' });
  assert.equal(result.status, 'success');
  assert.equal(result.summary, "1 of 2 onboarding steps done. Next: step 2, Connect cloud (Command center).");
  assert.equal(result.data.steps.length, 2);
  assert.deepEqual(f.calls.filter(c => c.path === '/api/v1/onboarding/').map(c => c.method), ['GET']);
  assert.doesNotMatch(JSON.stringify(result), /synthetic-secret/);
  f.state.username = 'someone-else';
  assert.equal((await f.run('onboarding', { expectedAccount: 'fixture' })).status, 'failure');
});

test('onboarding-step posts the action and answers with the whole checklist', async () => {
  const f = fixture();
  const marked = await f.run('onboarding-step', { stepKey: 'connect_cloud', stepAction: 'mark_done' });
  assert.equal(marked.status, 'success');
  assert.deepEqual(f.calls.at(-1), { path: '/api/v1/onboarding/steps/connect_cloud/', method: 'POST', body: { action: 'mark_done' } });
  assert.deepEqual([marked.data.done, marked.data.settled, marked.data.steps[1].completedHow], [2, true, 'marked']);
  assert.match(marked.summary, /2 of 2 onboarding steps done\. Every step is done or turned off\./);
  const off = await f.run('onboarding-step', { stepKey: 'connect_code_assistant', stepAction: 'turn_off' });
  assert.deepEqual([off.data.steps[0].label, off.data.done, off.data.total], ['Turned off', 1, 1]);
  const redone = await f.run('onboarding-step', { stepKey: 'connect_cloud', stepAction: 'redo' });
  assert.equal(redone.data.currentStepKey, 'connect_cloud');
});

test('a step the person no longer sees is answered with the checklist read again', async () => {
  const f = fixture();
  f.state.hidden.add('connect_cloud');
  const result = await f.run('onboarding-step', { stepKey: 'connect_cloud', stepAction: 'mark_done' });
  assert.equal(result.status, 'failure');
  assert.equal(result.error.code, 'INVALID_REQUEST');
  assert.deepEqual(result.data.steps.map(s => s.key), ['connect_code_assistant']);
  assert.deepEqual(f.calls.slice(-2).map(c => c.method), ['POST', 'GET']);
});

test('other backend answers pass through: no Organization is FORBIDDEN, and the HTTP status is kept', async () => {
  const f = fixture();
  f.state.forbidden = true;
  const result = await f.run('onboarding');
  assert.deepEqual([result.status, result.error.code], ['failure', 'FORBIDDEN']);
  const client = new OnboardingClient({ request: async () => { throw new ToolingError('API_ERROR', 'The backend returned HTTP 500.', { httpStatus: 500 }); } }, backend);
  await assert.rejects(client.act('connect_cloud', 'mark_done'), error => error.httpStatus === 500);
});

test('requests are checked before anything is sent', async () => {
  const f = fixture();
  for (const args of [{ stepKey: '../users', stepAction: 'mark_done' }, { stepKey: 'connect_cloud', stepAction: '../delete' }, { stepAction: 'mark_done' }]) {
    const result = await f.run('onboarding-step', args);
    assert.deepEqual([result.status, result.error.code], ['failure', 'INVALID_REQUEST']);
  }
  assert.equal((await f.run('onboarding-link', {})).error.code, 'INVALID_REQUEST');
  assert.equal(f.calls.length, 0);
});

test('onboarding-link opens Command Center at its app root and refuses other links', async () => {
  const f = fixture();
  const opened = await f.run('onboarding-link', { commandCenterUrl: 'https://app.example/app/settings?x=1#y' });
  assert.equal(opened.status, 'success');
  assert.deepEqual([opened.data.url, f.state.opened], ['https://app.example/app', ['https://app.example/app']]);
  for (const commandCenterUrl of ['javascript:alert(1)', 'https://user:secret@app.example', 'app.example']) {
    assert.equal((await f.run('onboarding-link', { commandCenterUrl })).status, 'failure');
  }
  assert.equal(f.state.opened.length, 1);
  assert.equal(f.calls.length, 0);
});

// The step the platform cannot see: its repository, on this computer.
const setupStep = extra => step('push_tutorial_repository', { place: 'harness', tutorial: 'own_project', title: 'Set up your repository', repository_name: 'Shared', local_check: 'repository_setup', ...extra });
async function setupFixture(t, { repositories, steps = [setupStep()], branch = {}, binding = {} } = {}) {
  const p = await project(t, 'python', false), baseDir = path.join(p.base, 'repositories'), calls = [], state = { steps };
  const repository = { uid: 'repo-1', code_repository_name: 'Shared', code_repository_type: 'python', primary_language: 'python', framework: 'none', github_repository_binding_uid: 'binding-1', branches: [{ uid: 'branch-1', repository_branch: 'main' }] };
  const routes = {
    '/api/v1/users/me/': () => ({ username: 'fixture', organization: { name: 'Fixture Org' } }),
    '/api/v1/onboarding/': () => body(state.steps),
    '/api/v1/onboarding/steps/push_tutorial_repository/': () => { Object.assign(state.steps[0], { status: 'done', completed_how: 'marked' }); return body(state.steps); },
    '/api/v1/code-repositories/': () => ({ results: repositories ?? [repository] }), '/api/v1/code-repositories/repo-1/': () => repository,
    '/api/v1/code-repository-branches/branch-1/': () => ({ uid: 'branch-1', code_repository_uid: 'repo-1', code_repository_name: 'Shared', repository_branch: 'main', github_repository_binding_uid: 'binding-1', is_initialized: true, ...branch }),
    '/api/v1/github-repository-bindings/binding-1/': () => ({ uid: 'binding-1', code_repository_uid: 'repo-1', code_repository_name: 'Shared', repo_name: 'Shared', github_full_name: 'Example/Shared', git_ssh_url: 'git@github.com:Example/Shared.git', ...binding }),
  };
  const fetch = async (url, init = {}) => {
    const route = new URL(url).pathname; calls.push({ path: route, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : undefined });
    return routes[route] ? Response.json(routes[route]()) : Response.json({ detail: 'not found' }, { status: 404 });
  };
  const devtools = createDevTools({ host: createNodeHost(), env: { ...process.env, MAINSEQUENCE_ENDPOINT: backend, MAINSEQUENCE_ACCESS_TOKEN: 'synthetic-secret' }, fetch });
  return { p, baseDir, calls, state, destination: path.join(baseDir, 'fixture-org', 'code-repositories', 'shared-repo-1'), earlier: path.join(baseDir, 'fixture-org', 'projects', 'old-name-repo-1'), posts: () => calls.filter(call => call.method === 'POST'),
    check: (args = {}) => devtools.dispatch({ action: 'onboarding-check', backend, expectedAccount: 'fixture', stepKey: 'push_tutorial_repository', baseDir, ...args }) };
}
const doneItems = result => result.data.check.items.map(item => item.done);

test('the platform says which step is checked on this computer, whatever its key', () => {
  const read = steps => parseOnboardingChecklist(body(steps)).steps.map(item => item.localCheck);
  assert.deepEqual(read([setupStep(), step('a_new_key', { place: 'harness', local_check: 'repository_setup' })]), ['repository_setup', 'repository_setup']);
  // Not asked, a check this version does not know, or a step done elsewhere: nothing is checked, and the step is still read.
  assert.deepEqual(read([null, undefined, 'another_check', 7].map(local_check => setupStep({ local_check })).concat(setupStep({ place: 'command_center' }))), [null, null, null, null, null]);
  assert.match(onboardingSummary(parseOnboardingChecklist(body([setupStep()]))), /The person presses Set up locally on this step in MainSequence, which checks it on this computer and marks it done\./);
});

test('onboarding-check marks the step done only once the repository is here and connected', async t => {
  const f = await setupFixture(t);
  // No copy yet: it says which branch goes where, and marks nothing.
  let result = await f.check();
  assert.equal(result.status, 'success', JSON.stringify(result));
  assert.deepEqual(doneItems(result), [true, false, false]);
  assert.deepEqual([result.data.check.setup, result.data.check.repositoryUid, result.data.check.marked], [{ branch: 'main', destination: f.destination }, 'repo-1', false]);
  // A copy that names no address, or another one, is not connected.
  result = await f.check({ copy: f.p.root });
  assert.deepEqual(doneItems(result), [true, true, false]); assert.equal(result.data.check.setup, null);
  await fs.writeFile(path.join(f.p.root, '.env'), 'MAINSEQUENCE_ENDPOINT=https://other.example\n');
  assert.deepEqual(doneItems(await f.check({ copy: f.p.root })), [true, true, false]);
  assert.deepEqual(f.posts(), [], 'nothing was marked');
  // Connected: every check passes. Without `mark` the person's Redo stands.
  await fs.writeFile(path.join(f.p.root, '.env'), `MAINSEQUENCE_ENDPOINT=${backend}/\n`);
  result = await f.check({ copy: f.p.root, mark: false });
  assert.deepEqual([result.data.check.passed, result.data.check.marked, f.posts().length], [true, false, 0]);
  result = await f.check({ copy: f.p.root });
  assert.deepEqual([result.data.check.passed, result.data.check.marked, result.data.checklist.steps[0].status], [true, true, 'done']);
  assert.deepEqual(f.posts(), [{ path: '/api/v1/onboarding/steps/push_tutorial_repository/', method: 'POST', body: { action: 'mark_done' } }]);
  assert.equal(result.summary, 'Everything is set up on this computer. The step is done.');
  // A step already done is not checked or marked again.
  result = await f.check({ copy: f.p.root });
  assert.deepEqual([result.data.check, f.posts().length], [null, 1]);
  assert.doesNotMatch(JSON.stringify(result), /synthetic-secret/);
});

test('onboarding-check finds the copy setup makes, and never takes another folder for it', async t => {
  const f = await setupFixture(t);
  await fs.mkdir(path.dirname(f.destination), { recursive: true });
  // A folder in its place that is no copy: setup would refuse it, so it is not offered.
  await fs.mkdir(f.destination);
  let result = await f.check();
  assert.deepEqual([doneItems(result), result.data.check.setup], [[true, false, false], null]);
  assert.match(result.data.check.items[1].detail, /is not a working copy of this repository/);
  await fs.rmdir(f.destination);
  await fs.cp(f.p.root, f.destination, { recursive: true });
  git(f.destination, ['remote', 'set-url', 'origin', 'git@github.com:Example/Other.git']);
  assert.deepEqual(doneItems(await f.check()), [true, false, false], 'a copy of another repository');
  git(f.destination, ['remote', 'set-url', 'origin', 'git@github.com:Example/Shared.git']);
  await fs.writeFile(path.join(f.destination, '.env'), `MAINSEQUENCE_ENDPOINT=${backend}\n`);
  git(f.destination, ['checkout', '-q', '-b', 'mine']);
  result = await f.check();
  assert.match(result.data.check.items[2].detail, /Its branch mine is not on Main Sequence/); assert.deepEqual(f.posts(), []);
  git(f.destination, ['checkout', '-q', 'main']);
  assert.equal((await f.check()).data.check.marked, true);
});

test('onboarding-check uses a copy already in the projects folder, under any name', async t => {
  const f = await setupFixture(t);
  await fs.cp(f.p.root, f.earlier, { recursive: true });
  let result = await f.check();
  // Setup would refuse a second clone, so none is offered: only the connection is missing.
  assert.deepEqual([doneItems(result), result.data.check.setup, result.data.check.connect], [[true, true, false], null, true]);
  await fs.writeFile(path.join(f.earlier, '.env'), `MAINSEQUENCE_ENDPOINT=${backend}\n`);
  assert.equal((await f.check()).data.check.marked, true);
});

test('onboarding-check says what is missing before the repository can be set up', async t => {
  const missing = await setupFixture(t, { repositories: [] });
  let result = await missing.check({ copy: missing.p.root });
  assert.deepEqual([doneItems(result), result.data.check.setup, missing.posts()], [[false, false, false], null, []]);
  assert.match(result.summary, /Repository on Main Sequence: not done yet\. Shared is not in your organization yet\. Create it in Command Center with exactly this name\./);
  // Two repositories with one name: only the platform's UID says which.
  const two = await setupFixture(t, { repositories: ['repo-1', 'repo-2'].map(uid => ({ uid, code_repository_name: 'Shared', code_repository_type: 'python', primary_language: 'python', framework: 'none', branches: [{ uid: 'branch-1', repository_branch: 'main' }] })) });
  assert.deepEqual(doneItems(await two.check()), [false, false, false]);
  two.state.steps[0].repository_uid = 'repo-1';
  assert.deepEqual(doneItems(await two.check()), [true, false, false]);
  const creating = await setupFixture(t, { branch: { is_initialized: false } });
  assert.match((await creating.check()).data.check.items[0].detail, /has not finished initializing/);
  // Bad requests send nothing.
  const sent = creating.calls.length;
  for (const args of [{ stepKey: '../x' }, { baseDir: '' }, { copy: 7 }, { mark: 'yes' }]) assert.equal((await creating.check(args)).error.code, 'INVALID_REQUEST');
  assert.equal(creating.calls.length, sent);
});
