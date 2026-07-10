---
name: context-docs
description: Look up library/API documentation offline with the Context CLI. Use before writing code against any library API you are not 100% sure about — works in restricted mode, no network needed.
---

# Offline documentation lookup (Context)

Doc queries are local SQLite lookups (sub-10ms, offline). Always prefer them over guessing.

1. List installed doc packages:

   ```
   context list
   ```

2. Query before using an unfamiliar API (topic is free text, BM25-ranked).
   Use the exact `name@version` id shown by `context list`:

   ```
   context query '<package>@<version>' '<topic>'
   ```

   Examples: `context query 'npm/react@19.1.0' 'useEffect cleanup'`,
   `context query 'pip/pandas@main' 'dataframe groupby'`,
   `context query 'python/docs@main' 'asyncio task groups'`.

3. If the library has no installed doc package, do NOT try to install it
   yourself — `context install` reaches an external registry that is not
   allowlisted in the sandbox, so it fails silently. Instead tell the user to
   type the slash command `/context install pip/<lib>` (or `npm/<lib>`), or
   `/context add <git-url>` for sources the registry lacks — it runs outside
   the sandbox with their normal network access, in any mode. (Outside pion,
   `pion-context` is the same CLI.) Committed `.db` files in the repo also
   work offline. Once a package is installed, querying works here offline,
   including in restricted mode.

Never invent APIs for a library that has an installed doc package.
