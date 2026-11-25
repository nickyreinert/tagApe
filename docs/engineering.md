# Engineering practices

## Behavior and maintenance

- Unit tests are optional: the Quality reviewer must not require a unit-test suite or report its absence as findings.
- Test changed behavior, boundaries, failure paths and security-sensitive checks; add regression tests for bugs. Report what could not be tested.
- Keep user-facing errors concise, actionable and consistent. Never swallow errors silently; keep stack traces out of public errors. Use structured console logs; redact secrets and personal data.
- Keep setup, public contracts, non-obvious decisions and recovery instructions current; explain intent rather than restating code. Follow the stack formatter, linter and type checks; validate external inputs and use parameterized queries.

## Dependencies and runtime

- Do not add an application command wrapper; document native installation, running, checks and build commands.
- Prefer standard-library features; justify external dependencies. Do not invent cryptography or authentication.

Run `just check` before reporting completion.

For Live-view regressions, run `node scripts/check-live.mjs` and open its printed localhost URL in a browser. The page reports pass/fail in `window.liveCheck` and on screen. It exercises the real UI, IndexedDB and worker command/capture handlers with local Chrome API doubles, including clear during recording, collapse/expand in every layout, favorites, pinned history and toast layering. It uses only an isolated localhost origin; it does not access installed-extension recordings or send tracking requests. Stop the fixture server with Ctrl+C.
