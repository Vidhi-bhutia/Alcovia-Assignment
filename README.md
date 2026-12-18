# Alcovia Tools

## Run and test

Requires Node.js 18 or newer; there are no external packages.

```sh
npm start
npm test
```

The service listens on port `3000` (override with `PORT`). Call tools with
`POST /tools/<tool_name>`, inspect their descriptions and argument schemas with
`GET /tools`, and restore the original data and clear the action log with
`POST /reset`.

## Data decisions

- Authorization is checked against the caller's role and identity, then against
  the student-parent and student-coach relationships. Responses omit contact
  details and session internal notes; family-facing session summaries are kept.
- All time comparisons use `data/meta.json`. Upcoming sessions must be both
  scheduled and later than `meta.now`; past sessions are selected by start time,
  without silently rewriting contradictory source statuses.
- Progress dates in `DD/MM/YYYY` format and lower-case student IDs are
  normalized for filtering and output. Exact duplicate session records are
  returned once; conflicting records require clarification.
- For duplicate FAQ questions, the newest `updated_at` entry wins. Internal
  FAQs are visible only to coaches. Search returns close matches, not a nearest
  guess for unrelated queries.
- The newer rescheduling FAQ (12 hours' notice and three moves per student per
  month) takes precedence over the older conflicting entry. Completed/cancelled
  sessions, too-late requests, past destinations, and the FAQ's winter-break
  dates are refused. No messages are sent by action tools.
- Session changes live in memory until restart. Successful actions are appended
  to `actions_log.jsonl`; reset reloads the supplied JSON data and clears it.

The tests cover all supplied sample calls plus authorization, field visibility,
date/time edge cases, conflicting data, FAQ filtering, action failures, logs,
and reset behavior.
