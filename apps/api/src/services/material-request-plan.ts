// F012-T3 (#307 R11): the SQL the Material Issue module joins to tell whether a Decision planned a Stock Material, from
// which an Issue Line's "จ่ายต่างจากแผน" is derived and never stored (#304 Q20, P2; CODING_STANDARDS, "A derived
// condition has one SQL source" and "A feature's code gets its own files"). A leaf of the Material Request module, which
// owns the Planned Allocations: it imports nothing.

/** SQL holding when the Decision `decision` has a Planned Allocation of the Stock Material `stockMaterial`. */
export const plannedIn = (decision: string, stockMaterial: string): string =>
  `EXISTS (SELECT 1 FROM planned_allocations ppa WHERE ppa.decision_id = ${decision} AND ppa.stock_material_id = ${stockMaterial})`;
