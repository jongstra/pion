# Reporting a security issue in Pion

Please report suspected vulnerabilities privately. This includes unexpected
access to files or hosts, exposure of credentials, or prompts reaching an
unapproved model endpoint.

## Where to report

On [Pion's security advisories page](https://github.com/jongstra/pion/security/advisories), select
[Report a vulnerability](https://github.com/jongstra/pion/security/advisories/new)
to send a private report to the maintainers.

If that button is unavailable, including while the repository is private,
contact [@jongstra](https://github.com/jongstra) through your existing
private channel. If you have no private contact,
[open an issue](https://github.com/jongstra/pion/issues/new) asking only
for a private way to reach the maintainer. Leave out all details of the
suspected vulnerability.

Please keep reports, reproductions and proposed fixes out of public issues,
discussions and pull requests while the issue is under review.

## What to include

- The output of `pion --version`, your operating system and `node --version`.
- The network mode and relevant permissions, with private names removed.
- What you expected, what happened and why it matters.
- If available, a minimal reproduction using a disposable project and fake data.

Omit credentials, private files, raw session transcripts and unredacted logs.
You can send an initial report without a working reproduction.

## Supported versions

Security fixes target the [latest stable release](https://github.com/jongstra/pion/releases/latest).
While a release candidate is current, reports against it are welcome too.
Fixes for a candidate may ship in the next candidate or the final release.
Older release lines have no scheduled backports.

Report a problem on the version where you saw it, including a development
checkout. Include the commit from `pion --version` if available. There is
no need to repeat a harmful action on another build.

See the [1.x compatibility policy](https://github.com/jongstra/pion/blob/main/docs/reference.md#version-compatibility)
for how security fixes can affect existing configurations.
