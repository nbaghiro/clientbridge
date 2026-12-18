# Reviews

A review records findings about one snapshot of the code, dated and named after the commit it read. Put each one in `reviews/<area>/`. Its findings are evidence, not the current architecture or a task list: fixes go on the launch ticket that covers them, and anything durable moves into the main docs. Delete a review once its findings are resolved; git keeps it.

Open: [the assistant PR review](assistant/2026-12-18-pr-review.md) of PR #167. Every finding is fixed on the `assistant` branch; delete it once the branch merges and the ticket changes are copied to Linear. The October reviews of the backend, CI, money flows and product surfaces were resolved and removed on 2026-11-06; their open items now sit on CB-45, CB-59 and the After launch list in [launch-readiness.md](../launch-readiness.md).
