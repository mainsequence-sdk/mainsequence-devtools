const test = require('node:test');
const assert = require('node:assert/strict');
const { createDevTools, createNodeHost, parseOnboardingChecklist, OnboardingClient, ToolingError } = require('../dist');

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

test('the checklist keeps the platform order, adds the words of known steps and leaves out what it cannot read', () => {
  const checklist = parseOnboardingChecklist(body([
    step('connect_code_assistant', { status: 'done', completed_at: '2026-12-16T16:30:00Z', completed_how: 'recorded', extra: 'ignored' }),
    step('a_future_step'),
    step('connect_cloud', { scope: 'organization', place: 'somewhere_new' }),
    step('connect_cloud', { scope: 'organization', status: 'in_progress' }),
    { key: 'connect_cloud' },
    'not a step',
  ]));
  assert.deepEqual(checklist.steps.map(s => [s.key, s.number, s.status]), [['connect_code_assistant', 1, 'done'], ['connect_cloud', 2, 'in_progress']]);
  const [assistant, cloud] = checklist.steps;
  assert.equal(assistant.title, 'Connect your code assistant');
  assert.equal(assistant.completedHow, 'recorded');
  assert.equal(assistant.extra, undefined);
  assert.deepEqual([cloud.title, cloud.description], ["Connect your organization's cloud", 'The products run in a cloud account your organization owns.']);
  assert.deepEqual([assistant.scopeLabel, cloud.scopeLabel], ['You', 'Organization']);
  assert.deepEqual([cloud.label, cloud.placeLabel], ['In progress', 'In Command Center']);
  assert.deepEqual([checklist.done, checklist.total, checklist.currentStepKey, checklist.settled], [1, 2, 'connect_cloud', false]);
  assert.throws(() => parseOnboardingChecklist(null), error => error instanceof ToolingError && error.code === 'API_ERROR');
  assert.throws(() => parseOnboardingChecklist({ steps: {} }), /could not be read/);
});

test('a step offers the actions of its state, and a turned-off step leaves the count', () => {
  const checklist = parseOnboardingChecklist(body([
    step('connect_code_assistant', { status: 'done', turned_off: true }),
    step('connect_cloud', { scope: 'organization', place: 'harness', status: 'failed' }),
  ]));
  const [assistant, cloud] = checklist.steps;
  assert.deepEqual(assistant.actions, [{ action: 'turn_on', label: 'Turn on' }]);
  assert.equal(assistant.label, 'Turned off');
  assert.deepEqual(cloud.actions.map(a => a.label), ['Mark as done', 'Turn off']);
  // A step done in the code assistant says nothing about where it is done.
  assert.equal(cloud.placeLabel, null);
  assert.deepEqual([checklist.done, checklist.total, checklist.currentStepKey], [0, 1, 'connect_cloud']);
  const done = parseOnboardingChecklist(body([step('connect_cloud', { status: 'done' })]));
  assert.deepEqual(done.steps[0].actions, [{ action: 'redo', label: 'Redo' }]);
  assert.deepEqual([done.currentStepKey, done.settled], ['connect_cloud', true]);
  assert.deepEqual(parseOnboardingChecklist(body([])), { steps: [], done: 0, total: 0, currentStepKey: null, settled: true });
});

test('onboarding reads the checklist as the bound account, with a summary a model can repeat', async () => {
  const f = fixture();
  const result = await f.run('onboarding', { expectedAccount: 'fixture' });
  assert.equal(result.status, 'success');
  assert.equal(result.summary, "1 of 2 onboarding steps done. Next: step 2, Connect your organization's cloud, done in Command Center.");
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
  for (const args of [{ stepKey: '../users', stepAction: 'mark_done' }, { stepKey: 'connect_cloud', stepAction: 'delete' }, { stepAction: 'mark_done' }]) {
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
