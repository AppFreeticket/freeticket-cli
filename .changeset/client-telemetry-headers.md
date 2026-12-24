---
"@freeticket/cli": minor
---

Every request to the FreeTicket API now identifies the CLI with `X-FT-Client: cli`, `X-FT-Client-Name: ft`, `X-FT-Client-Version` and `X-FT-Command` (the command path, e.g. `events list`; never its arguments or flag values). No other telemetry is sent.
