---
description: Review the current diff against the org checklist
---
Review `git diff` (or the named PR) against this checklist and report findings
grouped by severity:
1. Correctness: edge cases, error handling, concurrency.
2. Security: injection, secrets in code, unvalidated input, new network calls.
3. Tests: are behavior changes covered? Do tests assert behavior, not implementation?
4. Simplicity: dead code, needless abstraction, duplication.
