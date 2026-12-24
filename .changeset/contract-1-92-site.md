---
"@freeticket/cli": minor
---

Contracts synced: B2B `/api/v1` 1.63.0 to 1.92.0 and admin 1.9.0 to 1.11.0.

- New `ft site get` and `ft site update`: the workspace's own site. `update` reads the current one, shows what changes and asks before saving (`--yes` in scripts).
- New `ft staff set-access <id>`: replaces everything a staff member can do in the workspace, with the `ventas` section. It asks first.
- Errors suggest the next step by `error.code`, not only by HTTP status, and `details` is printed when it is an object too.
- The help says that the organizer is charged for complimentary tickets, that webhook deliveries are paused, that a voided ticket has `voidedAt`, that attendees have `ticketKind`, and that the seat map zone decides the capacity on seated events.
