# Shared project operations

`@dev-mainsequence/devtools` owns host-neutral MainSequence authentication,
repository/SDK/dependency workflows, MCP and project filesystem operations.
Consumers import the package's public API. They implement their native UI,
process bridge, lifecycle, application-specific credentials and distribution.

The package exports `createProjectOperations`,
`PROJECT_OPERATION_ACTIONS`, `ProjectOperationRequest` and `ProjectOperationOptions`.

```ts
import { createNodeHost, createProjectOperations } from '@dev-mainsequence/devtools';
const operations = createProjectOperations({ host: createNodeHost(), signal });
const found = await operations.dispatch({
  action: 'local-repositories', baseDir: repositoriesFolder, organization: 'Example Org'
});
```

The dispatcher returns the existing `ActionResult` contract and supports:

- `local-repositories`: read-only canonical directory discovery.
- `delete-local-preview` / `delete-local`: standalone Git repositories only;
  the confirmation digest is rechecked under the shared repository lock.

`docker-preview`, `docker-build`, `devcontainer-preview` and `devcontainer-write` were
removed. They built an image from the repository's own `Dockerfile`, which the platform
does not read, and edited the devcontainer file here. The project SDK now does both with
what the platform answers: use the `build-docker-env` action of `createDevTools`, and
`run-locally` to start a resource on that image
([the action table](../README.md#project-actions)).

Pass a `HostServices` implementation and optional signal. UI
confirmations belong to the consumer; the service enforces validation, locks and
stale-preview protection independently. Failures after mutation starts report
partial/uncertain effects. Reusable behavior has no Claude dependency.

Native folder pickers, terminal/container launchers, plugin runtime diagnostics and
Claude account credentials stay in the consuming integration. `createDevTools`
continues to own the established auth/project/SDK/MCP action API. Existing consumers
can keep their pins; the new API is additive. The opt-in MCP-skills capability flag
now matches dispatch; the default remains disabled.
