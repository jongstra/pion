# Working on Pion

Pion runs pi with a pinned runtime and an OS sandbox for agent commands.
Start with [Contributing](CONTRIBUTING.md) for setup and checks. The
[reference](docs/reference.md) describes the behavior users rely on.

**Read the relevant part of the [developer guide](docs/developing.md)
before changing an area.** Keep detailed design rules there so they have
one source. When a structural test fails, check the rule it protects
before changing the test.

| Changing | Read first |
|---|---|
| Installation, templates or diagrams | [Working on Pion](docs/developing.md#working-on-pion) |
| Extensions, subagents or the editor | [Extensions and tools](docs/developing.md#extensions-and-tools) |
| Grants, modes or sandbox rules | [Paths and permissions](docs/developing.md#paths-and-permissions) |
| Settings or session restarts | [Profiles and restarts](docs/developing.md#profiles-and-restarts) |
| Dependencies or runtime patches | [Dependency updates](docs/developing.md#dependency-updates) |
| Git or repository protections | [Projects and repositories](docs/developing.md#projects-and-repositories) |
| Added folders or project instructions | [Session instructions](docs/developing.md#session-instructions) |
| Tool retries | [Tool call recovery](docs/developing.md#tool-call-recovery) |
| Launcher, providers or sandbox startup | [Pion-owned authorization](docs/developing.md#pion-owned-authorization) |
| File tools, secrets or terminal output | [File access and display](docs/developing.md#file-access-and-display) |
| Network access or local ports | [Network rules](docs/developing.md#network-rules) |
| Home protection or write grants | [Writable folders and home protection](docs/developing.md#writable-folders-and-home-protection) |

## Keep these boundaries intact

- A repository may only tighten policy. Keep grants and mode outside it.
- Use `authorizeFile` for file decisions and `runSandboxed` for agent
  subprocesses. Slash commands run on the host with the user's permissions.
- Keep model authorization in the runtime preload. A failing extension hook
  alone cannot stop a request. Never turn a rejected response into a tool call.
- Use [isolated test homes](docs/developing.md#commands). Run the macOS and
  simulated Linux suites sequentially. See [verification](docs/developing.md#verifying-changes)
  for focused tests and [release checks](docs/developing.md#release-checks)
  for the real OS sandboxes.
