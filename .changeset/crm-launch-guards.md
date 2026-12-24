---
"@freeticket/cli": minor
---

Safer `ft admin crm` and `ft admin settlements` writes.

- `ft admin crm launch --yes` now needs `--expect-count <n>`, the people the audience must reach. If the preview gives another number, nothing is sent. Scripts that launch with `--yes` have to add it.
- CRM confirmations name the server they write to.
- Launching with `timing.mode` `single_batch` shows how many people that send reaches at most and how many there are in total.
- When a write gets no clear answer (dropped connection, unnamed server error, unexpected body), the command prints `UNKNOWN RESULT` with where to check, instead of suggesting a retry. It was never retried by the CLI, and still is not.
