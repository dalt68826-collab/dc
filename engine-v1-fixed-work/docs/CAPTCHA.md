# Captcha hardening

This does not solve captchas. It makes the page's own captcha work under a
proxy, which is a different and much cheaper problem.

## Why they break

reCAPTCHA, hCaptcha and Turnstile all three handshake with the parent frame over
`postMessage` and all three compare the origin they were told to expect with the
origin they get. Behind a proxy those disagree, the handshake dies, and the
widget sits at "checking your browser" forever. Some also check
`document.referrer` and frame ancestry, which the proxy has also changed.

## The patches

Installed in this order, each reversible:

1. **message-origin** - maps the proxy origin back to the real one on
   `MessageEvent.origin`.
2. **referrer** - same mapping on `document.referrer`.
3. **ancestors** - provides `document.ancestorOrigins`.
4. **webdriver** - forces `navigator.webdriver` to `false` and supplies
   `window.chrome` when it is genuinely missing.
5. **languages** - aligns `navigator.languages` with the profile's
   `Accept-Language`.
6. **widget-healer** - repairs a widget that laid out at 0x0 before its
   stylesheet arrived (it never recovers on its own), re-renders a Turnstile div
   that has no iframe, and re-enables a submit button left disabled by a
   callback that never fired.

`mapOrigin()` is fed from the reply bridge, which is the only thing that knows
both origins.

## Using it

```js
import { install } from "@endisjet/vault/captcha";
const hardener = install({ acceptLanguage: "en-US,en;q=0.9" });
hardener.mapOrigin("https://proxy.example", "https://www.google.com");
```

`uninstall()` reverts every patch.

## Ceiling

A widget that renders and handshakes will pass a normal user through. A hard
challenge still needs the click. A flagged IP fails regardless of how convincing
the page is, which is endisjet's problem, not this module's.

The healer also changes layout slightly when it fires (it sets an explicit
widget size). That is visible and intentional.
