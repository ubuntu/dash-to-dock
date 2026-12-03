# Dash to Dock: review guidelines

GNOME Shell extension in GJS (ESM); Makefile lists every file. `make
check` (ESLint) is the local lint gate, CI adds `shexli`.

## Upstream compatibility

See the upstream code at `github.com/GNOME/$PROJECT` (mutter,
gnome-shell, glib) and check every API we use against it.
`dependencies/` lists imports; shell `resource:///org/gnome/shell/x/y.js`
is `js/x/y.js` upstream. `shell-version` in `metadata.json` lists
supported versions; NN is branch `gnome-NN` in both mutter and shell.

A change must work on every supported version: the oldest decides what
exists, the newest what was removed. Guard differences with a fallback
until that version leaves `shell-version`; dropping one is a release
decision. Per ref, `git grep`/`show`/`diff`: C API, private shell JS
(`Main.*`, monkey-patching), upstream fixes, schema keys, D-Bus methods.
GLib floor: upstream `*_req` in `meson.build`, GJS's `gjs_req`
independent; `*_AVAILABLE_IN_2_xx`/`*_DEPRECATED_IN_2_xx` mark API
changes. Guard API newer than the floor, check each symbol (`shexli`) at
the use site, link upstream fixes; vfuncs throw when probed, use
`try`/`catch`. Prefer `foo.bar?.() ?? otherOption()` only when a nullish
return should trigger the fallback; void methods need an explicit
availability check, as `utils.js` does. Use `if` for version-specific
blocks, `Config.PACKAGE_VERSION` gates and `utils.js` helpers.

## Guides

Follow https://gjs.guide (review guidelines, best practices); this file
wins: `?.()` only when version-checked, no AI notice. Use the raw
best-practices Markdown directly as agent instructions:
https://gitlab.gnome.org/World/javascript/gjs-guide/-/raw/main/docs/extensions/review-guidelines/best-practices.md
See `.github/workflows/` for the checks and commands CI runs.

## Easy to get wrong

List new modules in `Makefile` (`EXTRA_MODULES`), and `imports.js` when
reached through it. Commit sources only: see what `Makefile` and
`.gitignore` generate. Import through `dependencies/` except standalone
modules. Write GObject properties in camelCase and read GObject state as
properties, not getters. Prefer `utils.js` handlers, else
`connectObject`/`disconnectObject`; `connect()` takes no owner. Strings:
`__()`/`N__()`, shell domain `_()`/`N_()` for upstream strings,
`TRANSLATORS:` comments, `po/POTFILES.in` for new files. Validate on
Wayland and X11, one and several monitors.

## Comments and commits

Comments only for removal conditions and non-obvious constraints; code
states what, the commit why, and `git blame` leads to it. Commits are
atomic, prerequisites first, repairs folded in, each passing `make` and
`make check`. GNOME format: `component: Imperative summary` (<=72 chars,
no period), blank line, body (<=75 cols) on state and WHY with upstream
facts; also `Fixes:`, `Helps:` and upstream URLs. Put PR discussion in the
message; a release bump is its own `metadata:` commit.

```
component: Imperative summary

Quickly what's done, but the code should normally speak by itself

Closes: #1234
LP: #1234
```

## Rules from past reviews

Prefer early returns, `?.`/`??` fallbacks, ternaries and array methods over
`for` loops. Skip checks for impossible states, remove dead code and
debug logs, never disable a lint rule instead. Handle failures where
they occur, catch only thrown errors, hoist C calls out of loops, filter
once, no sync startup work. Give new behaviour its own type or GObject
property; separate state, look and theme; identify windows by id.
GSettings keys, enums and defaults are user data; settings take effect
immediately, no duplicate handlers. Own each object's lifetime: destroy
once, remove its timeouts and sources; `destroy()` is class-specific, read
it before calling. Connect signals once at the owning scope with a
`Symbol` label.

## Keep current

When a refactor moves a mechanism named here, or a version leaves
`shell-version`, update this file in the same change.
