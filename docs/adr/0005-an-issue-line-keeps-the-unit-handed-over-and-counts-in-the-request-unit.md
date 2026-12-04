# An Issue Line keeps the Unit handed over and counts in the Request Unit

MRQ-09 lets the Supply Officer hand material out in a Unit other than the one the Requester named,
MRQ-10 has an Issue keep its Original Quantity and Original Unit, and MRQ-29 and MRQ-34 need what
was issued to add up against the Allowed Quantity, which ADR 0004 counts in the Request Unit. On
2026-12-04, in the Feature 012 grilling session (Q12), the Product Owner chose to keep both views:
an Issue Line is entered in any active Unit of its Stock Material, the Request Unit by default, and
is kept as handed over with its Conversion Snapshot and Base Quantity, as every Stock Movement is.
It also counts toward its Requested Item's Issued Quantity in the Request Unit, worked out from its
Base Quantity by that Stock Material's Conversion Factor for the Request Unit as it stood when the
material was issued, and kept on the Issue Line. A quantity that does not come out in the Request
Unit within four decimal places, or comes out with a fraction where the Requestable Material is
counted in whole numbers only, is refused, never rounded. A later change to a Conversion Factor
therefore alters neither what was handed over nor how much of the Allowed Quantity it used
(MRQ-30). The Feature 012 specification records the decision with the Product Owner's words.

## Considered options

- Enter an Issue Line in the Request Unit only, as a Planned Allocation is (ADR 0004). Rejected:
  MRQ-09 would not be built, and the Original Unit on record would not be the one the material was
  handed over in.
- Keep only the Unit handed over and work the Request Unit quantity out on every read. Rejected: a
  Conversion Factor changed later would change how much of an Allowed Quantity an old Material Issue
  used.
- Round a quantity that does not come out exactly. Rejected: the Issued Quantity would stop adding
  up to what left stock, and nothing else in the Stock Material's quantities is rounded.
