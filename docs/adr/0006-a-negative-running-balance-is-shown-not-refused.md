# A Negative Running Balance is shown, not refused

Records are dated by their Effective Date and recorded later (MSL-07, MSL-12), so a Material Issue,
a Stock Adjustment that takes stock out, or a void or correction of an earlier record can leave the
Running Balance of a Stock Material below nothing at an earlier date while today's Current Stock is
not. Feature 012 checked today's Current Stock only and handed the earlier dates to Feature 013
(#304, Q4). On 2026-12-09, in the Feature 013 grilling session (Q10, Q18), the Product Owner chose
to record such a write and show the result as a Negative Running Balance: on the rows of the
movement list where it happens, on the Stock Material with the first date it happens, as a filter of
the Stock Material list, and as a warning on the summary before such a write is confirmed. It goes
away once a correction fixes whichever record was wrong; the system never guesses which. A write
that leaves today's Current Stock below nothing is still refused. Stock never really goes below
nothing, so the balance points at a record whose date or quantity is wrong or a record that is
missing, which follows docs/07 (backdated facts that conflict with history are kept, detected,
reviewed by a person and fixed by a traceable correction) and the Feature 013 brief (surface the
condition instead of fabricating facts).

## Considered options

- Refuse any write that leaves the Running Balance below nothing at any date from its Effective
  Date on. Rejected: a true record entered late would be refused until someone moved another
  record's date to make room, which records a fact that did not happen.
- Check today's Current Stock only and show nothing more, as Feature 012 did. Rejected: a wrong
  date would stay unseen in the movement list.

## Consequences

Material Issues dated in the past under Feature 012 may already show a Negative Running Balance once
Feature 013 ships; it is worked out from the Stock Movements, so nothing is migrated.
