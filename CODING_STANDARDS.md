# Coding standards

These are the judgement calls that `/code-review` applies to a diff on its Standards axis. Tooling
enforces the mechanical rules instead: ESLint (`eslint.config.mjs`), `scripts/check-glossary.sh`
and CI.

## Every capability gate has an isolating test

A Seam A test covers each capability check that a change adds or touches:
- it denies that one capability, through `withCapabilityAnswer` in
  `apps/api/tests/integration/support/capability-helpers.ts`;
- it asserts the refusal and, for a route that can commit a write, that nothing was written;
- its actor holds every capability a wrong gate could check instead, such as the Administrator for a
  read that `asset:view` would also let through. An actor who lacks the substitute is refused by the
  wrong gate too, and the test stays green (#176: `GET /units` gated by `asset:view`).

Prove it with a break that lets the substitute in too, such as `requireAnyCapability` with both:
`scripts/dev/expect-red.sh --uncovered` lists each added capability until one does. In #396 a break that swapped the
Count Sheet's capability went red because a reader lost the page, and only the Standards review found that no
test denied it to an actor who held the other.

Roles grant capabilities together, so the role map can hide a gate that fails open. In F003-T1
(#51), a registration refused for `assignment:reassign` answered 403 and still committed the Asset.
Only the isolating test showed it.

## A test of absence needs a state where the thing would be there

Assert that an action or a field is absent in a state where an allowed actor sees it. In F004-T1
(#75), a Read-only User's missing action was asserted on an Asset already On Loan, where nobody is
offered it, and a 404 came from a URL no route serves. Neither test could fail.

A thing no actor is offered in any state, such as a button on a page that only reads, has no state
for its absence assert to fail in: leave the assert out, and the review reads the page's code for it.
In F012-T2 (#306), `getByRole('button')` counted 0 on the "จ่ายวัสดุ" list and a Material Issue's
page, where no break could bring a button back.

A test that a value is absent searches for the whole value, such as the full phone number. In
F004-T6 (#80), `not.toContain('090')` over JSON that holds UUIDs failed whenever a UUID held "090".

A journey asserts absence after a step that shows the page holds the data deciding it, such as a row
or a value from the read: just after the heading, `toHaveCount(0)` passes before the data arrives. A
search or filter step needs a row it leaves out. In F010-T3 (#234), a search over a list of one row
and two absence asserts made right after the heading all stayed green with their code broken.

After an action that sends a request, the absence waits for that request's answer: while the request
is out, the page may hide the thing for a reason of its own. The uncertain-mutation alert hides while
Retry's replay POST is out, so in #287 a `toHaveCount(0)` right after the Retry click stayed green
under a break that brought the alert back once the replay answered. Wait for the replay's response
and its `finished()`, then two frames, and assert the absence after them.

## A read test gives each field a value of its own

A test that reads several fields gives each a value none of the others holds, so a swapped or dropped
field goes red. Where the common case makes two fields equal, the test takes the case that sets them
apart, such as a Unit whose Conversion Factor is not 1. In F012-T2 (#306), every Material Issue the
journeys opened was handed over in a Request Unit that was its Stock Material's Base Unit, so its page
showed one number as the quantity, the Request Unit quantity and the Base Quantity, and swapping two
of those columns stayed green until the Spec review asked for a Unit of 12.

A stored copy, such as the Base Unit's name a Stocktake Item joined with, equals its source until the source
changes. A test of a place that shows either one renames the source after the copy, then says which of the
two that place shows. In F014-T5 (#397), the Movements to Review named their Unit by the Item's copy, and
every test stayed green until the Spec review found it.

## A journey reads the headings of a table the reading lists

A table whose columns the start reading or the specification lists, in order, has a journey step that asserts its
`thead` cells in that order, in the glossary's words, so a column dropped, moved or headed in other words goes red.
In F013-T2 (#334) R8 listed a Material Return page's line columns; the build dropped จำนวน (หน่วยที่ขอ) and headed
the เลขที่จ่าย column "การจ่ายวัสดุ", and no journey read a heading: the reading map found the first, the Spec
review the second.

## A refusal test sends a request only its rule refuses

Each refused request breaks the rule under test and nothing else, so the test goes red when that
rule goes. A cap case sends one entry over the cap, every entry valid and distinct; check it with `scripts/dev/expect-red.sh`, and several rules at once with its `--batch`
mode, which tabulates which break went red. A loop of refused payloads that asserts only
the error code hides which rule refused each one; ESLint flags such a loop over a literal array,
cast with `as` or `satisfies` or not (`eslint.config.mjs`, #155, #271 retro), and one from before
the rule saw it carries an exemption until a ticket touches its file. A loop whose payloads break different rules asserts each rule's own message, since
the field name is in all of them: in F008-T7 (#180), an overlong note and a control character were
both asserted only by "note". In F006-T1 (#126), the filter-cap case sent 101 random UUIDs, which the
unknown-entry check refused as well, and it stayed green with the cap removed. It now names one
real entry 1001 times. In F008-T3 (#178), the Alternate Unit cap case sent 101 copies of one Unit,
which the duplicate rule refused too; it now sends 101 distinct Units. ESLint flags `Array.from` with a
callback that gives one name back, and `Array(n).fill(…)` outside a matcher (`CAP_OF_COPIES`, #371 and #398 retros).

A refusal test asserts the body's `code` and `message`, beside its status: the error handler answers a
thrown service error with the same status in its own envelope, so a status alone stays green when the
route's own answer goes. In F009-T2 (#204), `refusalOf` without its NotFoundError branch still answered
404; the tests now assert the route's `{ code: 'NOT_FOUND', message }`. ESLint flags a code or a
message asserted alone in an integration file (`REFUSAL_BODY_HALF` in `eslint.config.mjs`, #206); the files
from before it are listed in `REFUSAL_BODY_HALF_EXEMPT` until a ticket touches one. The message asserted is
its text, or the part a helper checks, never `expect.any(String)`: `REFUSAL_MESSAGE_ANY` flags it beside any code in
every integration file (#309 retro: a 403's any-string message passed in #309's review S1). A test that asserts a 4xx
and reads nothing of its body is flagged by `REFUSAL_STATUS_ALONE` (#342 retro); one read of a `code` or a `message` lets
the whole test through, so the review still checks each refusal in it. `REFUSAL_ANSWER_DROPPED` flags a 4xx asserted on an
answer the test does not keep, `expect((await …).statusCode)`, whatever else the test reads (#396 retro). A test that asserts `problems` with
no status, or with no `expect(res.json())` of its own, is flagged by `REFUSAL_PROBLEMS_ALONE` (#370, #371 retros).

A retry-token mismatch case replays the token with one field of the payload changed, one case per field
the fingerprint covers, so each case goes red when that field leaves the fingerprint. In F009-T5 (#207),
two cases each changed the Requested Item and the version together, and a break that dropped either field
from the payload stayed green.

## A relaxed constraint has a test of each path that must not reach it

When a migration relaxes a constraint, such as dropping `NOT NULL` or widening a `CHECK`, so that a
decided case can store a new state, a Seam A test refuses each other write that could now reach that
state. The database no longer refuses it, so only the service does. In F008-T3 (#178), migration 0026
let a Conversion Factor be unknown so that a Base Unit change could leave one; the Units write also let
a factor be blanked with the Base Unit unchanged, and only the Spec review found it.

## A quantity path has a test one past what its column stores

A route that takes a quantity, and every quantity it derives (the Base Quantity, the count in the
Request Unit), has a Seam A test whose value comes to one past what `NUMERIC(18, 4)` holds, so the
answer is the rule's refusal, not a 500. In F013-T7 (#339), a refactor counted the Request Unit again
from its formatted text; a count past 10^14 read as undefined in recording and in the correction, and
only the second review round found it.

## An order test of a paged list splits a tie across a page break

A list query orders twice: its `LIMIT … OFFSET` picks the page's rows by one `ORDER BY`, and an
outer `ORDER BY` returns them. Tied rows on one page come back in order even when the first sort's
tiebreak is broken, so the test cannot fail. Put the tied rows on either side of a page break, as
`loan-list.test.ts` and `repair-list.test.ts` do. In F005-T3 (#101), both tests first kept their
same-day pair on one page, and breaking the tiebreak left them green.

When a unique index makes the sort key unique, no tie exists: the order test names that index in
its comment, and the query keeps no tiebreak, which no test could break. In F009-T1 (#203) names
equal ignoring case could not both exist under `requestable_materials_name_unique`, so the tied
pair could not be written.

## A rule read under a lock has a test of its order

When a write decides a rule on a fact that another write can change, and a shared lock orders the two,
a Seam A test queues the other write first with `whileHolding` and shows that the rule sees its result.
When the other write's own statement changes the fact, as a Verification Correction's `UPDATE … SET
is_voided = true` does to a revision a Repair Record cites (#132), hold that statement with `whileWriting`
and wait with `untilWaiting(table, 1, 'FOR SHARE')`.
Without it, the rule can move ahead of the lock and every test stays green. In F005-T5 (#103), the
Repair Source check read the Loan Return after the Asset lock that a Loan Correction also takes; no test
failed when the check was moved before it, and only the Spec review found the gap.

The test goes red when the read moves ahead of the lock: check it with `scripts/dev/expect-red.sh`, whose
`--uncovered` lists each order test the change adds until a break that moves a read ahead names it in "red";
one that drops the lock, or the check under it, goes red and proves no order. An order test calls
`whileHolding` or `whileWriting`, itself or through a helper of its file. In F011-T1 (#271), none of 79
breaks moved a read ahead of the Material Request lock, and in F014-T4 (#396) each only dropped a lock or a
check; the Standards review found both. A
write that creates a fact reads nothing of it before the lock, so moving its read changes no answer;
test the order on a write that changes a fact that already exists. In F005-T7 (#105), the Repair Conflict
tests of a Repair Start and a Loan start stayed green with the check moved ahead of the lock; those of the
two corrections, which read what was there before them, went red.

Each write that reads the rule is its own row: a record and an amendment each get an order test against
every write that changes the fact. A rule that warns only of what is new compares a read before the
change with one after: its order test starts with no conflict, so the queued write opens the one an early
read would miss. In F007-T6 (#160), the amendment was tested against a Loan Correction alone, and only the
Standards review found the Repair and Assignment Corrections missing. Its first test began with the
conflict already there, so it stayed green with the read moved ahead of the lock.

When the rule's read itself locks the row of the fact it checks, as the active-entry check locks a
Location `FOR SHARE`, that row orders the two writes: the test holds the other write's change to it
uncommitted until the rule's read waits on it, as F006-T3 (#128) does for a Location deactivation.
Holding another row that the write also takes makes the test wait on itself.

A foreign key does not order a citing write against a void. Its check locks the cited row `FOR KEY
SHARE`, and a void's `UPDATE … SET is_voided = true` changes no key, so it takes `FOR NO KEY UPDATE`
and neither waits for the other (PostgreSQL 18, §13.3.2, Table 13.3). A write that cites a fact only
while it is not voided takes a lock the void also takes before it checks, and its order test queues
the void first. F006-T4 (#129) found this for the Verification Revision that T7 and T8 cite.

A name that a history entry records as it was then (#175 P6) is a read of its list entry: lock that
entry `FOR SHARE` before reading the name, so a rename waits for the write or is seen by it, and give
it an order test that holds the rename's `UPDATE`. This holds for an entry the write keeps or replaces
as well as one it newly chooses, and before the rename exists: plan the order against the write a later
ticket builds. In F008-T4 (#179), the Material Category that a details write replaced was read unlocked,
because the rename comes in T8; only the Standards review found it.

An advisory lock orders writes on a set no row lock can hold, such as the Stock Materials a Duplicate
Candidate check matches. Every write that can bring a row into the set changes the fact: a create, and an
update of the compared column such as a Material Correction's rename. Each gets an order test that holds
its statement with `whileWriting`, waits with `untilWaitingOnAdvisoryLock` and starts with no match. In
F008-T5 (#181), only a held create was queued; the Standards review found the rename missing.

When one locked read decides several rules, each rule gets its own order test, and that test passes
every rule checked before it: it expects the version the held write leaves, so only the rule under test
decides. In F008-T7 (#180), each order test expected the version from before the held write, so the stale
check refused every time; the "already Inactive" rule got its test from the Standards review.

A pair the Product Owner exempts on the ticket needs no order test: the lock plan posted at `/implement`
start lists it under "No pair" with the comment that exempts it, and the review takes that as decided. In
F009-T7 (#209), a Material Request create queued behind a reactivate was exempt (comment 7090131450), yet
the Standards review raised it as a hard finding and it went back to the Product Owner.

## A journey step waits for the URL it changes, and for what a read brings

A journey step that changes the URL, such as a filter link or a select that navigates, waits for that
URL with `toHaveURL` before the next step acts: a page acts on the URL it last showed. In F006-T3
(#128), a Location chosen right after the "ทั้งหมด" Discrepancy link kept the Discrepancy filter the
link had just removed.

The same holds for what a read brings: a step whose effect shows only after a read answers waits for
that effect before the next step acts. In F013-T8 (#340), a journey chose a Stock Material and pressed
the review at once; the line shows after the Stock Material's Units are read, and under load the review
met a form with no line.

## A journey's fixture states the fact it needs

A journey step that needs a fact of the data, such as a Unit every current Compatible Stock Material
has, makes that fact itself through the services. It does not take the fact from whichever row an
earlier journey left behind, because which row that is can turn on the order of random ids. In F009-T8 (#210),
Journey T8.1 looked for such a Unit among the Compatible Stock Materials T7.1 left current. Which one
T7.1 left turned on their ids, so the spec passed alone and failed in `all.sh`.

## A correction keeps every stored value it replaces

A correction record lists the before and after of each stored value its write changes, side effects
included: a cascade, or a value restored from an earlier column. A Seam A test reads the correction
back after a void as well as after an amendment. In F005-T6 (#104), voiding a Repair Outcome restored
the record's cost and kept the cost it replaced nowhere; only the Spec review found it.

## An amend form compares a field the way the server stores it

An amend form counts a field as changed only when the server would store a different value: text
trimmed, an amount compared as a number, a UUID in lower case. In F005-T6 (#104), "350" over a stored
"350.00" was sent as a change and refused as "changes nothing".

## A form sends only what it shows

A form sends a value only from a field it still shows. When a new read takes a field away, such as
the reload after a stale refusal ending a row's compatibility, what was typed in it is dropped, and the
summary lists only the rows that keep their field. In F012-T1 (#305, P1), a quantity typed on a planned
Stock Material whose compatibility ended before the reload was still sent with no field to clear it, so
every save was refused; only the Spec review found it.

## A form closes when the latest read shows its action already taken

A form that takes one action on a record, such as "หยุดใช้" or "เลิก", closes once the latest read shows
the action already taken, and the page then shows the record's present state. A stale refusal covers the
first save alone: "โหลดข้อมูลล่าสุด" gives the form the new version, and a second save reaches the
refusal of a change that changes nothing, in English. A journey takes the action in another session
while the form is open, reloads, and asserts that the form is gone. In #384, "เลิก" of a Compatible Stock
Material and "หยุดใช้" of a Requestable Material stayed open; only the Spec review found it.

A form opened on one version of a record, such as "นับซ้ำ" on a current count, closes for good once the
latest read shows another version, a state that takes no such action, or the user's grant gone: clear the
state that holds it open, as the same version may be the latest again. The page then offers each action
the user may still take, and stops saying what it said of the version now gone. A status form is the
exception (#388, decision 8123370744): it holds no quantity, a note at most, so it is hidden and shows
again when its action can be taken again. In #395 a closed "นับซ้ำ" form opened again after a void, and a role changed
with a form open left the page with no action; only the review found them (#395 retro, decision 8177530695).

## Helpers decide, handlers reply

A route helper returns a decision, such as a boolean or a result, and the route handler sends the
reply. A Fastify `Reply` is thenable, so awaiting a helper that returns `reply.send(…)` yields
`undefined`, and the handler runs on. ESLint refuses a `Promise<FastifyReply>` annotation in
`apps/api/src`; review catches the unannotated form.

## Each name says its concept in the glossary's words

`scripts/check-glossary.sh` refuses a new name or label that contains a term `GLOSSARY.md` avoids.
It lets through any name that already exists, so review judges whether new code reuses an existing
name for a new concept. In F003-T1, the first draft typed the Current Assignment with Feature
002's `AssetReferenceContext`.

A new concept that a user sees, such as a status, an action or a domain term, gets its
`GLOSSARY.md` entry in the same change. In F004-T5 (#79), the Loan status "ปิดแล้ว" reached its
pull request with no entry, and neither review round flagged it. A form field's label, such as
"ค่าใช้จ่าย" or "เอกสารอ้างอิง", needs no entry of its own unless it names a domain term (#99, PO
decision on the F005-T1 retro). The script holds an exemption to its reason: "a form field", or a
term the label is made of, as "<term> (<Term>)". Review still judges whether that term covers the
label's meaning.

## A text field's kind decides its control characters

A name, a phone number or a token is one line and refuses every control character
(`hasStrictControlChars`). A new one is checked before it is trimmed, so a line break at its end is
refused, not dropped. Free text, such as a document reference, a remark, a note or a reason, keeps
tab and line breaks inside it and refuses the rest (`hasDisallowedControlChars`). The first review
of F004-T1 (#75) read a Condition note as one line, and the second undid the fix.

A search term follows the rule of the field it searches: the Loan list's Borrower-name search
refuses every control character (#77). A search over several fields follows the loosest of their
rules: the Repair list's search reaches the free-text symptom or work, so it keeps tab and line
breaks (#101).

## A feature's code gets its own files

Put a feature's new routes, services, integration tests and browser journeys in files named after
its domain concept, as with Feature 003's `assignment.service.ts`. The Feature 002 files
(`asset.service.ts`, `asset.routes.ts`, `asset.routes.test.ts`, `asset.spec.ts`, and the pages
`AssetSearch`, `AssetRegister`, `AssetDetail` and `AssetBulkRegister`) already run past a thousand
lines, and every change that touches one of them reads it whole. A regression journey of an
existing feature stays beside that feature's journeys, as Journey T7.17 does in `asset.spec.ts`.

In application code, SQL on an existing table stays in the module that owns the table, as
`assignment.service.ts` owns `assignment_changes`; the feature's own file holds its rules and calls
that module. A read of another module's table goes through that module's read functions too, as
`loan-read.service.ts` reads Repair Outcomes through `latestRepairOutcomesOf` (#100). The guards in
`eslint.config.mjs` hold this for SQL text that names an owned table, and for a catalog list table named
through `CATALOG_LISTS[kind].table`. A migration that adds a table adds its guards there, with
`apiRuleOwning` for the owner's files: the Source Party and Source Type tables went unguarded from
F010-T1 (#232) until the #234 retro.

When a rule must join another module's table in SQL, as a list filter does, the owning module exports
the SQL fragment from a leaf file named after its concept, and that fragment counts as one of its read
functions. `loan-item-periods.ts` gives the period of a LoanItem to both `loan-read.service.ts` and
`repair-read.service.ts` (F005-T7, #105). The guards see the table only in the leaf, so name a CTE
that holds the fragment after what it holds, not after the table: `JOIN loan_periods` reads to the guard
as the table `loan_periods`.

A page's write goes through `apps/web/src/components/LoanSaveForm.tsx`, whatever it writes: the retry
token, the CSRF header, the stale and refused answers and the retry after an unknown outcome live there,
as the Stock Material and Opening Balance forms show (#233 retro). Its name dates from Feature 004.

## A changed rule takes its comments with it

When a change lifts or alters a rule, every comment that states the old rule changes too, in files the
diff does not touch as well: a holder list, a field's type, a test's header, a "no write through the API
can …". Review searches `apps` and `packages` for the rule's words and its refusal field, and reads each
comment against the new code. In F013-T10 (#341) a Material Issue stopped holding a line an Opening
Balance correction changes. Comments in six files still said otherwise, and one kept a test on a state
planted in the database that the API could reach.

## A derived condition has one SQL source

When a write checks a condition that a read also derives, such as a Discrepancy, "ส่งซ่อมแล้ว" or
"ย้ายแล้ว", both use one SQL function from a leaf file (`verification-revision-read.ts`,
`repair-source-citations.ts`, `reassignment-citations.ts`). Review looks for the condition's existing
source outside the diff, where a copy shows only as new code. In F006-T7 (#132), the cited-revision
read copied the "ชำรุด" condition of `DISCREPANCY_CONDITIONS` and shipped; F006-T8 (#133) copied
"Location ไม่ตรงทะเบียน" the same way, and review caught it.
