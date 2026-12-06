---
"@freeticket/cli": minor
---

Contract sync to B2B v1 1.63.0 (superadmin stays at 1.9.0). New `ft api <method> <path>`: raw access to every operation of the B2B contract with the stored credentials and workspace — the route is validated against the committed contract (`ft api --list [filter]` shows the 238 operations), writes ask for confirmation (`--yes` in scripts), and `-q`, `-H` and `-d` pass query, headers and a JSON body. It covers the ~150 operations that have no dedicated command. New `ft raffles get <slug>` (contracts 1.61-1.62: `kind` raffle/form, choice fields with `options`). `ft venues create` may now reuse an existing venue with the same normalized name and a compatible city (200, contract 1.62); the output is the same venue shape. `GET /site` carries `config.modules.formularios` (1.63), reachable with `ft api GET /site`.
