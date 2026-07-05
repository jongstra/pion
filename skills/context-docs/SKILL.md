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

2. Query before using an unfamiliar API (topic is free text, BM25-ranked):

   ```
   context query '<package>@<version>' '<topic>'
   ```

   Example: `context query 'npm/react@19.1.0' 'useEffect cleanup'`

3. If the library has no installed doc package, tell the user they can install one:
   `context install npm/<lib> <version>` (registry) or `context add <git-url>` (from source).
   These need network: in restricted mode the sandbox will prompt them for a
   one-off domain allowance. Committed `.db` files in the repo also work.

Never invent APIs for a library that has an installed doc package.
