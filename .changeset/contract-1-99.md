---
"@freeticket/cli": minor
---

Contracts synced: B2B `/api/v1` 1.92.0 to 1.99.2 and admin 1.11.0 to 1.12.0.

- New `ft staff get-access <id>`: what a staff member can do now, with a `revision`. Send it in `ft staff set-access` and nothing is written if someone changed the access in between.
- `ft discounts create` documents the limits by event, date, ticket type and person.
- `ft plans create|update` documents the discount percentage and the number of free tickets.
- `ft staff set-role` no longer offers `MINCULTURA`: the API rejects it.
- `ft admin settlements delete --reason` records why. A paid settlement can no longer be deleted.
