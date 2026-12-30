const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createNodeHost } = require('../dist/shared/process.js');
const { createProjectOperations } = require('../dist/index.js');
const { project, git } = require('./helpers.cjs');

async function localProject(t, folder = 'code-repositories') {
  const fixture = await project(t, 'python', false);
  const baseDir = await fs.realpath(fixture.base);
  const root = path.join(baseDir, 'fixture-org', folder, 'example-repo-1');
  await fs.mkdir(path.dirname(root), { recursive: true });
  await fs.rename(fixture.root, root);
  return { root, baseDir, organization: 'Fixture Org' };
}

test('local discovery maps UID suffixes without following symlink directories', async t => {
  const selection = await localProject(t), host = createNodeHost();
  await fs.symlink(selection.root, path.join(path.dirname(selection.root), 'shortcut-repo-2'), 'dir');
  const result = await createProjectOperations({ host }).dispatch({ action: 'local-repositories', ...selection, repositories: [{ uid: 'repo-1', name: 'Example' }] });
  assert.equal(result.status, 'success'); assert.equal(result.data.items.length, 1);
  assert.deepEqual(result.data.items[0], { name: 'Example', path: selection.root, repositoryUid: 'repo-1', isGitRepository: true });
});

test('checkouts still in projects/ are listed after code-repositories/ and can be deleted', async t => {
  const selection = await localProject(t, 'projects'), adapter = createProjectOperations({ host: createNodeHost() });
  const organizationRoot = path.join(selection.baseDir, 'fixture-org', 'code-repositories'), current = path.join(organizationRoot, 'other-repo-2');
  const list = () => adapter.dispatch({ action: 'local-repositories', ...selection, repositories: [{ uid: 'repo-1' }, { uid: 'repo-2' }] });
  assert.deepEqual((await list()).data.items.map(item => item.path), [selection.root], 'with no code-repositories/ yet');
  await fs.mkdir(current, { recursive: true });
  const listed = await list();
  assert.equal(listed.data.organizationRoot, organizationRoot);
  assert.deepEqual(listed.data.items.map(item => item.path), [current, selection.root]);
  const preview = await adapter.dispatch({ action: 'delete-local-preview', ...selection });
  assert.equal(preview.status, 'success', JSON.stringify(preview));
  const deleted = await adapter.dispatch({ action: 'delete-local', ...selection, confirmation: preview.data.confirmation });
  assert.equal(deleted.status, 'success', JSON.stringify(deleted));
  // projects/ linked to code-repositories/ is one folder, not two copies of each checkout.
  await fs.rmdir(path.dirname(selection.root)); await fs.symlink(organizationRoot, path.dirname(selection.root), 'dir');
  assert.deepEqual((await list()).data.items.map(item => item.path), [current]);
});

test('the repositories folder is read as the MainSequence CLI reads it, never against the working directory', async t => {
  const { repositoriesFolder } = require('../dist');
  const home = path.join(path.sep, 'fixture', 'home');
  assert.equal(repositoriesFolder('mainsequence-dev', home), path.join(home, 'mainsequence-dev'));
  assert.equal(repositoriesFolder('  mainsequence-dev ', home), path.join(home, 'mainsequence-dev'));
  assert.equal(repositoriesFolder('~', home), home);
  assert.equal(repositoriesFolder('~/code/ms', home), path.join(home, 'code', 'ms'));
  assert.equal(repositoriesFolder(path.join(path.sep, 'srv', 'ms') + path.sep, home), path.join(path.sep, 'srv', 'ms'));
  assert.equal(repositoriesFolder('./ms', home), path.resolve('ms'));
  for (const bad of ['', '  ', 'a\nb', undefined, 3]) assert.throws(() => repositoriesFolder(bad, home), { code: 'INVALID_REQUEST' });
  // Listing a bare name reads the folder in the home directory, as setup clones into it.
  const selection = await localProject(t), host = createNodeHost(), previous = process.env.HOME;
  process.env.HOME = path.dirname(selection.baseDir); t.after(() => { process.env.HOME = previous; });
  const result = await createProjectOperations({ host }).dispatch({ action: 'local-repositories', baseDir: path.basename(selection.baseDir), organization: selection.organization, repositories: [{ uid: 'repo-1', name: 'Example' }] });
  assert.equal(result.status, 'success'); assert.deepEqual(result.data.items.map(item => item.path), [selection.root]);
});

test('local discovery keeps a missing base folder read-only and rejects redirected organization folders', async t => {
  const selection = await localProject(t), host = createNodeHost();
  const baseDir = path.join(selection.baseDir, 'not created');
  const empty = await createProjectOperations({ host }).dispatch({ action: 'local-repositories', baseDir, organization: selection.organization });
  assert.equal(empty.status, 'success'); assert.deepEqual(empty.data.items, []);
  await assert.rejects(fs.stat(baseDir), { code: 'ENOENT' });
  const alternate = path.join(selection.baseDir, 'redirected'); await fs.symlink(path.join(selection.baseDir, 'fixture-org'), alternate, 'dir');
  const rejected = await createProjectOperations({ host }).dispatch({ action: 'local-repositories', baseDir: selection.baseDir, organization: 'redirected' });
  assert.equal(rejected.error.code, 'INVALID_REQUEST');
});

test('deletion confirmation survives worker restart and removes only the selected local repository', async t => {
  const selection = await localProject(t), host = createNodeHost();
  const keep = path.join(path.dirname(selection.root), 'keep'); await fs.mkdir(keep); await fs.writeFile(path.join(keep, 'keep.txt'), 'preserve');
  const missing = await createProjectOperations({ host }).dispatch({ action: 'delete-local', ...selection });
  assert.equal(missing.error.code, 'INVALID_REQUEST');
  const preview = await createProjectOperations({ host }).dispatch({ action: 'delete-local-preview', ...selection });
  assert.equal(preview.status, 'success');
  const result = await createProjectOperations({ host }).dispatch({ action: 'delete-local', ...selection, confirmation: preview.data.confirmation });
  assert.equal(result.status, 'success', JSON.stringify(result)); assert.equal(result.data.remoteRepositoryRetained, true);
  await assert.rejects(fs.stat(selection.root), { code: 'ENOENT' }); assert.equal(await fs.readFile(path.join(keep, 'keep.txt'), 'utf8'), 'preserve');
});

test('deletion rejects changed context, outside paths, symlinks and busy repositories', async t => {
  const selection = await localProject(t), host = createNodeHost();
  const adapter = createProjectOperations({ host });
  const preview = await adapter.dispatch({ action: 'delete-local-preview', ...selection });
  await fs.writeFile(path.join(selection.root, 'untracked.txt'), 'new work');
  const changed = await adapter.dispatch({ action: 'delete-local', ...selection, confirmation: preview.data.confirmation });
  assert.equal(changed.error.code, 'INVALID_REQUEST');
  const latest = await adapter.dispatch({ action: 'delete-local-preview', ...selection });
  const lock = path.join(selection.root, '.git', 'mainsequence-devtools.lock'); await fs.writeFile(lock, 'someone else');
  const busy = await adapter.dispatch({ action: 'delete-local', ...selection, confirmation: latest.data.confirmation });
  assert.equal(busy.error.code, 'PROJECT_BUSY'); assert.equal(await fs.readFile(lock, 'utf8'), 'someone else');
  await fs.unlink(lock);
  const outside = await adapter.dispatch({ action: 'delete-local-preview', ...selection, baseDir: path.join(selection.baseDir, 'fixture-org') });
  assert.equal(outside.error.code, 'INVALID_REQUEST');
  const linked = path.join(path.dirname(selection.root), 'linked'); await fs.symlink(selection.root, linked, 'dir');
  const symlink = await adapter.dispatch({ action: 'delete-local-preview', ...selection, root: linked });
  assert.equal(symlink.error.code, 'INVALID_REQUEST');
  assert.equal(git(selection.root, ['rev-parse', '--abbrev-ref', 'HEAD']), 'main');
});


test('the container actions the SDK replaced are no project operations', async () => {
  // build-docker-env of the project SDK gets the platform's image and writes the devcontainer file.
  const operations = createProjectOperations({ host: createNodeHost() });
  for (const action of ['docker-preview', 'docker-build', 'devcontainer-preview', 'devcontainer-write']) {
    const result = await operations.dispatch({ action, root: '/nowhere', image: 'example:latest' });
    assert.equal(result.status, 'failure'); assert.equal(result.error.code, 'INVALID_REQUEST');
  }
});
