# Compatibility

Narrower than Scramjet on purpose. There is no AST, so repair of `eval`,
`Function`, `document.write` and dynamic script text is a scanner making good
guesses. Nothing falls back to Scramjet: a host that cannot be rendered is
bypassed, and bypassing shows the origin's own page inside the frame.

The bypass list is the safety valve and it is seeded. So far:

| host | why |
|---|---|
| `accounts.google.com` | OAuth redirect chain does not survive a rewrite |
| `accounts.youtube.com` | same flow |
| `login.microsoftonline.com` | same flow |
| `login.live.com` | same flow |
| `appleid.apple.com` | same flow |
| `github.com` | login and code views are SPA editors |
| `facebook.com` | SPA editor, constant frame-host checks |

## Reporting a host

Add an entry rather than a bug report — the list is the fix.

1. Load the host and note what broke.
2. Press **Bypass host** in the shell, or `POST /bypass?host=example.com`.
3. Reload and confirm the origin page arrives.
4. Add a row here with one line on what failed.

## Known breakages worth watching

* Editors with heavy contenteditable + dynamic script.
* Sites that read `document.referrer` for a same-origin check.
* Sites that set `document.domain`.
* Anything doing `top.location` writes without a reload.

## Not attempted

* Service workers registered **by the proxied page** are not supported; the
  frame's own worker is the engine's. A site relying on its own SW falls back to
  no-SW behaviour, which is usually invisible and occasionally fatal.
