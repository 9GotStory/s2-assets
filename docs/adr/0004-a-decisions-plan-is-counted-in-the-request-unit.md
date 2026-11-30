# A Decision's plan is counted in the Request Unit

MRQ-32 gives the Allowed Quantity its meaning in the Request Unit, lets each Planned Allocation hold
a Stock Material with a quantity and Unit of that Stock Material, and requires the plan to reconcile
back to the Request Unit deterministically. On 2026-12-01, in the Feature 011 grilling session (Q4,
Q16), the Product Owner chose the narrowest reading: every Planned Allocation is counted in the
Request Unit, which ADR 0002 already makes a Unit of each Compatible Stock Material, and the Allowed
Quantity is the sum of a Decision's Planned Allocations, never entered apart from them. A Decision
that is ให้จ่าย therefore always has a plan. Each Planned Allocation keeps the Conversion Snapshot of
the Request Unit and its Base Quantity as they stood when the Decision was made, so a later change
to a Conversion Factor never alters what was decided (MRQ-30), and Awaiting Issue can be added up in
the Base Unit across Requestable Materials whose Request Units differ. A quantity that does not
reach the Base Unit exactly is refused, never rounded. An Issue in Feature 012 may still hand
material out in another Unit (MRQ-09). The Feature 011 specification records the decision with the
Product Owner's words.

## Considered options

- Let a Planned Allocation use any Unit of its Stock Material and convert it back to the Request
  Unit. Rejected: two Conversion Factors divided by one another need not come out exactly, so the
  plan could fail to add up to the Allowed Quantity without rounding.
- Enter the Allowed Quantity on its own and make the plan optional. Rejected: two numbers for one
  fact can disagree, and MRQ-03 has the Supply Officer choose the Stock Material at the Decision.
- Keep no Conversion Snapshot, since a Decision moves no stock. Rejected: a Conversion Factor may be
  changed later, which would change the Base Unit meaning of a Decision already made.
