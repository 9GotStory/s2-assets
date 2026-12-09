# A Replacement is a record of its own, counted apart from the Issued Quantity

MRQ-40 lets material be handed out again in place of what came back only through an explicit,
traceable replacement entitlement, never by silently raising the original Allowed Quantity, and
without changing the Issued or Returned history; MRQ-39 keeps a normal Material Return from opening
any. On 2026-12-09, in the Feature 013 grilling session (Q7, Q16, Q20), the Product Owner chose a
Replacement (จ่ายทดแทน) as a record of its own: the Supply Officer records it with a reason, under
its own running number and date, from Return Lines that came back Unusable, never for more than came
back Unusable and was not yet replaced, in the same Stock Material or another Compatible Stock
Material of the Requested Item. It takes stock out through a Stock Movement kind of its own and is
counted apart (ทดแทนแล้ว), never in the Issued Quantity, so the Allowed Quantity, Remaining-to-Issue,
Awaiting Issue and the Requested Item's state stay as Feature 012 defines them. A Material Return
with no Material Request has no entitlement to replace, so it gets no Replacement.

## Considered options

- Raise the Allowed Quantity with a Decision Revision. Rejected: MRQ-40 forbids it, and the
  Allowed Quantity may not pass the Requested Quantity.
- A Material Issue marked as a replacement. Rejected: every Feature 012 sum and holder check
  (Issued Quantity, Remaining-to-Issue, Awaiting Issue, the Opening Balance holders) would have to
  leave its lines out.
- A new Material Request that names the Material Return. Rejected: a broken item swapped at the
  counter would wait for a request and a Decision.
