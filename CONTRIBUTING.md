# Contributing to Pion

For suspected vulnerabilities, use the [private reporting instructions](SECURITY.md).
For other bugs, include the output of `pion --version`, your OS and Node.js
version, the steps to reproduce, and what you expected. Use sample data and
remove credentials, private paths and chat logs.

## Try a change

Install the [prerequisites](docs/reference.md#install-the-prerequisites).
From the checkout, run these checks in order. They need no live model.

```sh
npm ci
npm run check
npm test
```

On macOS, follow with `npm run test:as-linux` before pushing.
To try the checkout interactively, run `./bin/pion` from its root.
Use the [developer guide](docs/developing.md#working-on-pion) for setup,
including how to let an installed Pion edit the checkout.

## Send a pull request

Keep the change focused. Explain the problem, how you verified the fix and
which platforms you tested. For a bug fix, add a regression case to the
closest existing suite. Update the [reference](docs/reference.md) when
user-facing behavior changes.

Check the [design rules](docs/developing.md#architecture-invariants-do-not-break)
for the area you touch. Changes to permissions, sandboxing or pinned
dependencies need the [real OS checks](docs/developing.md#release-checks).
