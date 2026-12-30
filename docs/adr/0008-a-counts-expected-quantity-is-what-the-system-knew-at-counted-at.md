# A count's Expected Quantity is what the system knew at Counted At, kept as recorded

A Stocktake Round locks no stock (MST-07), so Stock Movements go on being recorded while Stock
Materials are counted, and a count written on paper may be entered hours later. MST-08 asks for the
Expected Quantity at the time of counting, and MST-15, MST-16 and MST-18 forbid rewriting what the
count was compared with. On 2026-12-27, in the Feature 014 grilling session (Q5, Q10), the Product
Owner chose that Counted At is a date and time, and that the Expected Quantity of a count is the sum
of every Stock Movement of the Stock Material whose Recorded At is not after Counted At: what the
system knew at that moment. It is stored with its Count Revision and never worked out again. This is
the one place that reads Stock Movements by Recorded At; Current Stock, the Running Balance and the
Fiscal Year keep reading them by Effective Date (MSL-07), and the two are never merged. A Stock
Movement recorded after Counted At and dated on or before the day of the count is shown beside the
count as a Movement to Review; the system changes nothing and never says which side is wrong
(MST-16, MST-17).

## Considered options

- Counted At as a calendar day, as an Asset's Verification Date is, with the Expected Quantity read
  when the count is entered. Rejected: a count taken at 11:00 and entered at 15:00 would be compared
  with stock that a Material Issue recorded at 13:00 had already lowered, and would show a Count
  Difference that was never there.
- The Expected Quantity worked out on each read from the Stock Movements dated up to the day of the
  count. Rejected: a record dated in the past and entered later would silently change the Count
  Difference of a count already taken, and of a Closed Round (MST-15).
- A reference date chosen when the Round opens, such as 30 September, with stock worked out as of
  the end of that day (Q4). Rejected for the same reason: that figure moves whenever a record dated
  before it is entered.

## Consequences

The Expected Quantity of an old count may differ from the Running Balance the movement list shows
for the same day once later records are entered. Both are right: one is what the system knew then,
the other what it knows now, and the Movements to Review of the count are the records between them.
