# Office Asset & Consumable Management

The shared language of s2-assets: physical Assets, their registration and lifecycle, and
consumable Materials. Canonical rules live in `docs/06-business-rules.md`; this file defines
words only. Thai in parentheses is the term's label in the user interface.

## Assignment

**Permanent Assignment** (สถานที่ หน่วยงาน และผู้รับผิดชอบ):
Where an Asset belongs on a standing basis, in three independent dimensions: Location,
OrganizationUnit and Responsible Person, any of which may be empty. It is separate from
temporary custody (Loan) and from Repair Records.
_Avoid_: reference context, custody, ownership

**Current Assignment**:
The Permanent Assignment in effect today, derived from the latest effective assignment facts.
_Avoid_: current reference context

**Initial Assignment** (กำหนดครั้งแรก):
The assignment fact that first gave an Asset its Permanent Assignment, as recorded.
_Avoid_: registration context

**Reassignment** (ย้าย / เปลี่ยนผู้รับผิดชอบ):
A business event that changes one or more dimensions of an Asset's Permanent Assignment from an
Effective Date.
_Avoid_: Asset Movement, Transfer, โอน, โอนย้าย

**Bulk Reassignment** (ย้ายหลายรายการ):
One action that records the same Reassignment for several Assets, each Asset getting its own
event with its own prior values.

**Assignment Correction** (แก้ไขรายการที่บันทึกผิด):
A traceable fix to an assignment fact that was wrong as recorded, up to voiding a fact that never
happened (ยกเลิกรายการ). It is not a business event.
_Avoid_: edit, delete, Reassignment (for fixing a mistake)

**Assignment Conflict**:
A recorded assignment fact whose prior values no longer match the values just before it in
Effective Date order, usually because a backdated fact was recorded later.
_Avoid_: error, invalid event

**Effective Date** (วันที่มีผล):
The business date, a Thai calendar day with no time, from which an assignment fact holds.
_Avoid_: move date, effective time

**Recorded At** (วันที่บันทึก):
The moment the system recorded a fact.
_Avoid_: created at, entry date

## Assignment dimensions

**Location** (สถานที่):
A place where an Asset can be, chosen from the Location Reference List.

**OrganizationUnit** (หน่วยงาน):
An office unit an Asset belongs to, chosen from the OrganizationUnit Reference List.

**Responsible Person** (ผู้รับผิดชอบ):
A staff member answerable for an Asset, chosen from the Person Reference List. A person, not a
user account.
_Avoid_: owner, user, ผู้ใช้งาน, custodian

**Reference List** (ข้อมูลอ้างอิง):
An Administrator-managed flat list of Locations, OrganizationUnits or Persons.
_Avoid_: master data

**Legacy text**:
A dimension value copied from old records that matches no Reference List entry, kept as
recorded.

## Loan

**Loan** (การยืม):
A record that one Borrower took one or more Assets for a time and is expected to bring them back.
It never changes a Permanent Assignment.

**LoanItem** (รายการยืม):
One Asset within a Loan, with its own Due Date, Condition and ending. As a page title, "รายการยืม"
means the list of Loans.

**Temporary Custody** (การยืมชั่วคราว):
Holding an Asset for a time with its return expected, which a Loan records. It is separate from
Permanent Assignment and from Repair Records.

**Outstanding** (ยังไม่คืน):
A LoanItem that has neither a Loan Return nor a Not Returned ending.

**On Loan** (กำลังถูกยืม):
An Asset with an Outstanding LoanItem; what the business rules call having an Active Loan. The
other items of the same Loan do not affect it.
_Avoid_: active loan

**Loan Date** (วันที่ยืม):
The Thai calendar day a Loan began.

**Due Date** (กำหนดคืน):
The Thai calendar day by which a LoanItem is expected back.

**Overdue** (เกินกำหนด):
An Outstanding LoanItem whose Due Date has passed; a Loan with such an item is Overdue too.

**Due Date Extension** (เลื่อนกำหนดคืน):
A business event that moves the Due Date of Outstanding LoanItems later. It is not a Loan
Correction.

**Loan Return** (คืน):
The fact that an Asset came back from a Loan. Always say Loan Return: a Material Return is a
different thing.

**Return Date** (วันที่คืน):
The Thai calendar day an Asset came back from a Loan.

**Not Returned** (ปิดโดยไม่ได้รับคืน):
The ending of a LoanItem whose Asset did not come back. It is not a Loan Return, and it does not
say the Asset is lost or Retired.

**Closed** (ปิดแล้ว):
A Loan with no Outstanding LoanItem and at least one Not Returned item, shown as "ปิดแล้ว (ไม่ได้รับคืน
n ชิ้น)". A Loan whose every item has a Loan Return is คืนครบ, not Closed.

**Borrower** (ผู้ยืม):
Who holds the Assets of a Loan: an Internal Borrower or an External Borrower.

**Internal Borrower** (ผู้ยืมภายใน):
A staff member chosen from the Person Reference List.

**External Borrower** (ผู้ยืมภายนอก):
Someone outside the office, known by a contact name and, when given, an organization name and a
phone number.

**Authorizer** (ผู้อนุญาต):
The staff member who allowed a Loan, noted for the record. No approval step depends on it.
_Avoid_: approver

**Condition** (สภาพ):
How an Asset was found when lent, at its Loan Return or when Found in a Verification Round: ปกติ or
ชำรุด. It belongs to that moment, not to the Asset.

**Loan Correction** (แก้ไขรายการที่บันทึกผิด):
A traceable fix to a Loan fact that was wrong as recorded, up to voiding a fact that never happened
(ยกเลิกรายการ). It is not a business event. A voided fact stays shown as ยกเลิกแล้ว, struck through,
and counts in no status; a voided Loan has no status at all.

**Loan Conflict** (ช่วงยืมทับกัน):
Two LoanItems of one Asset whose periods overlap, usually because a backdated Loan was recorded
later. A Loan Return and a new Loan on the same day are not one. The Loan list finds them with
"มี conflict ค้างตรวจ", and one goes away once a Loan Correction removes the overlap.
_Avoid_: double loan

## Repair

**Repair Record** (รายการซ่อม/บำรุงรักษา):
A record that one Asset was taken out of use to be repaired (ซ่อม) or maintained (บำรุงรักษา),
from its Repair Start to its Repair Outcome. It never changes a Permanent Assignment.
_Avoid_: work order, repair ticket

**Under Repair** (อยู่ระหว่างซ่อม / อยู่ระหว่างบำรุงรักษา):
An Asset with a Repair Record that has no Repair Outcome yet, of either kind; what the business
rules call having an Active Repair.
_Avoid_: active repair, under maintenance

**Repair Start** (ส่งซ่อม):
The fact that an Asset went for repair or maintenance.

**Start Date** (วันที่ส่งซ่อม):
The Thai calendar day a Repair Record began.

**Repair Outcome** (ผลการซ่อม):
How a Repair Record ended: ใช้งานได้, or ซ่อมไม่ได้ (ใช้งานไม่ได้ for maintenance). ซ่อมไม่ได้ does not
retire the Asset.
_Avoid_: repair return, รับคืนจากซ่อม

**Outcome Date** (วันที่ได้ผล):
The Thai calendar day a Repair Record ended.

**Repairer** (ผู้ซ่อม):
Who did the work: an internal technician, or an external shop or technician known by name.
_Avoid_: repair vendor

**Repair Source** (ที่มา):
The Loan Return recorded ชำรุด, or the Asset Verification Found ชำรุด, that led to a Repair Record,
when there was one.

**Repair Correction** (แก้ไขรายการที่บันทึกผิด):
A traceable fix to a Repair fact that was wrong as recorded, up to voiding a fact that never
happened (ยกเลิกรายการ). It is not a business event.

**Repair Conflict** (ช่วงซ่อมทับกัน):
A Repair Record whose period overlaps another Repair Record or a LoanItem of the same Asset,
usually because a backdated fact was recorded later. Ending and starting on the same day is not
one.

**Next Recommended Maintenance Date** (วันที่แนะนำบำรุงรักษาครั้งถัดไป):
A date noted with a Repair Outcome. Nothing is scheduled from it.

## Verification

**Verification Round** (รอบตรวจ):
One check of a fixed set of Assets, named and labelled with a Thai fiscal year (ปีงบประมาณ). Opening
one (เปิดรอบตรวจ) takes its Scope Snapshot; it is then open (เปิดอยู่) from its start date (วันที่เริ่มตรวจ)
until it is closed. While it is open, its name, fiscal year and notes may be changed (แก้ไขข้อมูลรอบ);
its start date and Scope Snapshot never are. A fiscal year may have several Rounds, one open at a time.
A Round opened by mistake and holding no result may be voided (ยกเลิกรอบ); it stays shown as ยกเลิกแล้ว.
Asset Stocktake is not a term: a Stocktake counts Materials.
_Avoid_: asset stocktake, asset audit

**Scope Snapshot** (รายการในรอบ):
The Assets a Verification Round covers, each with the identity and Current Assignment the register
showed when it joined the Round. A Round opens over the whole register (ทั้งทะเบียน) or over the Assets
whose Current Assignment is in chosen OrganizationUnits and Locations. Nothing recorded later changes it.

**Late Addition** (เพิ่มเข้ารอบภายหลัง):
An Asset added to an open Verification Round after it started, noting who added it, when and why.
A Round never adds an Asset by itself. A Stock Material added to an open Stocktake Round after it
started is one too, and joins as a Stocktake Item with the Snapshot Quantity of that moment.

**Asset Verification** (ผลตรวจ):
The current result for one Asset in one Verification Round, Found or Not Found, with its earlier
Verification Revisions. Opening an Asset from its QR label is not one.
_Avoid_: scan result

**Found** (พบ):
An Asset Verification saying the Asset was seen, with its Condition and, when given, its Observed
Location.

**Not Found** (ไม่พบในการตรวจ):
An Asset Verification saying the Asset was not seen in this Round. It does not say the Asset is
lost or Retired.
_Avoid_: สูญหาย

**Not Yet Verified** (ยังไม่ได้ตรวจ):
An Asset in a Round's Scope Snapshot with no Asset Verification. It stays so when the Round closes;
it is not Not Found.

**Verification Date** (วันที่ตรวจ):
The Thai calendar day an Asset was checked, which may be earlier than its Recorded At.

**Re-verification** (ตรวจซ้ำ):
Checking an Asset again in the same Round on purpose, which makes a new current result and keeps
the earlier one.

**Verification Revision**:
One recorded result of an Asset Verification; the latest is the current result. An Asset's
revisions in a Round, newest first and voided ones included, are its ประวัติผลตรวจ.

**Verification Correction** (แก้ไขรายการที่บันทึกผิด):
A traceable fix to a Verification Revision that was wrong as recorded, such as a result recorded for
the wrong Asset, by voiding it (ยกเลิกรายการ) in an open Round. It is not a Re-verification. A voided
revision stays shown as ยกเลิกแล้ว, struck through, and the latest revision not voided becomes the
current result again, or the Asset is Not Yet Verified.

**Observed Location** (สถานที่ที่พบ):
The Location where a Found Asset was seen. Left out, it means the Location matched the register.

**Discrepancy** (ข้อแตกต่าง):
A difference an Asset Verification notes between the Asset and the register: Location ไม่ตรงทะเบียน,
ชำรุด, ป้าย/QR หายหรือชำรุด, or ข้อมูลไม่ตรงทะเบียน. Location ไม่ตรงทะเบียน compares the Observed Location
with the Permanent Assignment in effect on the Verification Date. One result may note several. A
Discrepancy changes nothing in the register; a Reassignment or Repair Record may follow from it.

**Sent for Repair** (ส่งซ่อมแล้ว):
A current result whose ชำรุด a Repair Record not voided cites as its Repair Source. It is read from
that record, never set by hand: voiding the record, or a new current result, ends it.

**Reassigned** (ย้ายแล้ว):
A current result whose Location ไม่ตรงทะเบียน a Reassignment not voided cites. It is read from that
Reassignment, never set by hand: voiding the Reassignment, or a new current result, ends it.

**Awaiting Action** (ยังไม่มี action ต่อ):
A current result with a Discrepancy that no record follows yet: ชำรุด without Sent for Repair, or
Location ไม่ตรงทะเบียน without Reassigned. A result of a Retired Asset is never Awaiting Action.

**Closed Round** (ปิดรอบแล้ว):
A Verification Round no longer taking results, kept as a historical record until a Reopen. Not a
Closed Loan. A Stocktake Round that is closed is one too: it takes no count, Recount, Count
Correction, Late Addition, edit or void, but a Stock Adjustment may still be recorded from its
counts. Each closing of a Stocktake Round keeps the Round's figures of that moment in its history.

**Reopen** (เปิดรอบอีกครั้ง):
Opening a Closed Round again, with a reason, so its results can be changed and it can be closed
again. It is always a person's act, never the system's, and each closing and Reopen stays in the
Round's history.

## Retirement

**Retirement** (จำหน่าย):
A business event recording that an Asset left use for good through an external disposal process
that has already finished, from its Retirement Date. The system keeps the result; it runs no
part of the process. It is not a deletion: the Asset and all its history stay.
_Avoid_: disposal workflow, write-off, delete asset

**Retired** (จำหน่ายแล้ว):
An Asset with a Retirement not voided. It is read from that Retirement, never set by hand. A
Retired Asset takes no new business event, but it can still be found, opened from its QR label,
read with its whole history and corrected. Not Found, Not Returned and ซ่อมไม่ได้ never make an
Asset Retired. An Asset that is not Retired is ยังไม่จำหน่าย.

**Retirement Date** (วันที่จำหน่าย):
The Thai calendar day a Retirement took effect, which may be earlier than its Recorded At but never
later than today.

**Retirement Method** (วิธีจำหน่าย):
How an Asset was disposed of: ขาย, แลกเปลี่ยน, โอนให้หน่วยงานอื่น, แปรสภาพหรือทำลาย or จำหน่ายเป็นสูญ.
โอนให้หน่วยงานอื่น hands the Asset to another agency; it is not a Reassignment.

**Retirement Reference** (เอกสารอ้างอิง):
The external document behind a Retirement, such as the number and date of an order, noted as text
when there is one. The system neither stores nor produces the document.

**Retirement Correction** (แก้ไขรายการที่บันทึกผิด):
A traceable fix, with a reason, to a Retirement that was wrong as recorded, up to voiding one that
never happened (ยกเลิกรายการ), which leaves the Asset no longer Retired. It is not a business event.
A voided Retirement stays shown as ยกเลิกแล้ว, struck through.

**Retirement Conflict** (วันจำหน่ายขัดกับประวัติ):
A Retirement whose Retirement Date is earlier than the business date of another fact of the same
Asset not voided, such as a Reassignment, a Loan, a Loan Return, a Repair Record or a Found result,
usually because the Retirement was backdated. Facts on the same day are not one. It goes away once
a correction fixes whichever fact was wrong; the system never guesses which one.

## Materials

**Stock Material** (วัสดุ):
A consumable kept as a quantity rather than piece by piece, under an identity of its own that no
name, Brand, Model or Specification stands for. Things whose stock must be counted apart are
separate Stock Materials.
_Avoid_: สินค้า

**Brand** (ยี่ห้อ):
The maker's name on a Stock Material, chosen from a shared list that those allowed may add to, and
absent when unknown. It says nothing about where the Stock Material was received from.
_Avoid_: Manufacturer

**Model** (รุ่น):
The maker's model name or number of a Stock Material, as text.

**Specification** (คุณลักษณะ):
The further details that set a Stock Material apart, such as size, colour or grade, as text. A
variant is part of its Specification, not a separate thing.

**Material Category** (หมวดวัสดุ):
A group from a flat shared list that sorts Stock Materials, at most one for each and possibly none
(ไม่มีหมวด). It never decides what a Stock Material is.

**Unit** (หน่วยนับ):
A name for how a quantity is counted, such as แผ่น, รีม or ลิตร, from a shared list.

**Base Unit** (หน่วยนับหลัก):
The one Unit in which a Stock Material's stock is kept and every quantity of it is finally counted. It
no longer changes once the Stock Material has a Stock Movement, nor while it has a current count in any
Stocktake Round; a wrong one is changed after its counts are voided.

**Alternate Unit** (หน่วยนับอื่น):
Another Unit a Stock Material may be handled in, with its own Conversion Factor.
_Avoid_: packaging unit

**Conversion Factor** (อัตราแปลง):
How many Base Units one Alternate Unit holds, given straight to the Base Unit and shown as
"1 กล่อง = 5 รีม". An Inactive Alternate Unit given no new factor when the Base Unit changes has
none, shown as "-"; reactivating it needs one (#178).

**Whole-number Unit** (นับเป็นจำนวนเต็มเท่านั้น):
A Unit of a Stock Material, or the Request Unit of a Requestable Material, in which every quantity
must be whole. The system never rounds a
quantity to make it fit.

**Original Quantity** and **Original Unit**:
The quantity and Unit of a transaction as they were entered.

**Base Quantity**:
A transaction's quantity in the Base Unit.

**Conversion Snapshot**:
The Conversion Factor a transaction used, kept with it so that later changes never alter its Base
Quantity.

**Inactive** (หยุดใช้):
A Stock Material, Brand, Material Category, Unit or Requestable Material no longer offered for new
work. Nothing about it
is deleted, and stock an Inactive Stock Material still holds can still be handled. Reactivating
(เปิดใช้อีกครั้ง) brings back the same one. One not Inactive is ใช้งานอยู่.
_Avoid_: archived

**Rename** (เปลี่ยนชื่อ):
Changing how a Brand, Material Category, Unit or Requestable Material is spelled, never what it
means. Every Stock Material
using it shows the new name, while each history keeps the name as it was when recorded; the entry's
own history keeps the old name and the new (#183).

**Duplicate Candidate** (รายการที่อาจซ้ำ):
An existing Stock Material, Inactive ones included, whose name looks like that of one being created
or corrected, shown as a warning. A person decides whether it is a different thing, confirming
"เป็นคนละรายการ" to save; the system never merges.

**Minimum Stock** (จำนวนขั้นต่ำ):
An optional threshold in the Base Unit below which a Stock Material's stock counts as low. Setting it
moves no stock.
_Avoid_: reorder point, safety stock

**Material Correction** (แก้ไขรายการที่บันทึกผิด):
A traceable fix, with a reason, to the name, Brand, Model or Specification of a Stock Material that
was wrong as recorded, which stays the same thing. It never rewrites history: a different thing is a
new Stock Material.

**Other Details** (ข้อมูลอื่น):
A Stock Material's Material Category, Minimum Stock and note, or a Requestable Material's
description, whole-number setting and Request Unit, which a Supply Officer changes (แก้ไขข้อมูลอื่น)
without a reason, each change recorded in its history. A change that changes nothing is refused
(#210).

## Material Requests

**Requestable Material** (วัสดุสำหรับขอเบิก):
What a Requester asks for, named in the words of the work, such as "กระดาษ A4", with one Request
Unit. It is not a Stock Material and never says which Stock Material is issued; a different meaning
is a new Requestable Material.

**Request Unit** (หน่วยที่ขอ):
The one Unit in which a Requestable Material is asked for, and in which its Requested Quantities are
counted.

**Compatible Stock Material** (วัสดุที่ใช้จ่ายได้):
A Stock Material that a Supply Officer has confirmed can fulfil a Requestable Material, and that
handles its Request Unit. A name, Material Category, Brand or Model is never proof of it. Ending one
(เลิก) keeps it, with its history, as ended (เลิกแล้ว) beside the current ones (ใช้อยู่); adding it
again makes it current again (#204).

**No Compatible Stock Material** (ยังไม่มีวัสดุที่ใช้จ่าย):
A Requestable Material with no Compatible Stock Material, which Requesters are not offered.

**Material Request** (คำขอเบิก):
A Requester's request for one or more Requestable Materials, known by its Request Number. It never
changes stock. A Requester's menu ขอเบิกวัสดุ lists their own in คำขอของฉัน and makes a new one in
สร้างคำขอเบิก (#206). The Supply Officer and the Administrator see every Material Request, with its
Requester, in the menu คำขอเบิก (#208).
_Avoid_: requisition, ใบเบิก

**Request Number** (เลขที่คำขอ):
The running number that names a Material Request.

**Requested Item** (รายการที่ขอ):
One Requestable Material in a Material Request, with its Requested Quantity. It stays apart from
whatever Stock Material is later issued for it.

**Requested Quantity** (จำนวนที่ขอ):
How much of a Requested Item the Requester asked for, in the Request Unit as recorded.

**Pending** (รอพิจารณา):
A Requested Item with no Decision yet, not Cancelled. A Material Request is Pending while any of its
Requested Items is.

**Cancel** (ยกเลิก):
The Requester withdrawing what has not been handed over of a Requested Item: all of one that is
Pending or ให้จ่าย, the Remaining-to-Issue of one that is Partly Issued (ยกเลิกส่วนที่เหลือ), or
every such Requested Item of a Material Request. Nothing is deleted, a Decision stays in the history
and what was issued stays issued; a Requested Item that is ไม่ให้จ่าย, or has no Remaining-to-Issue,
has nothing to withdraw. A Requested Item withdrawn before anything was issued is Cancelled
(ยกเลิกแล้ว), and so is a Material Request whose Requested Items all are.

**Decision** (ผลการพิจารณา):
The Supply Officer's answer to one Requested Item, made with พิจารณา: ให้จ่าย, with an Allowed
Quantity and its Planned Allocations, or ไม่ให้จ่าย. It says what the office means to hand out; it
moves no stock, holds none back and is not a formal approval. Its reason (เหตุผล/หมายเหตุ), which the
Requester sees, is required when it gives less than was asked. A Material Request with no Pending
Requested Item and no Material Issue is พิจารณาแล้ว when any is ให้จ่าย, and ไม่ให้จ่าย when none is
and not all are Cancelled.
_Avoid_: approval, อนุมัติ

**Decision Revision** (แก้ผลการพิจารณา):
A Supply Officer replacing the Decision of a Requested Item, no part of which was Cancelled, with a
new one, always with a reason and never with an Allowed Quantity below the Issued Quantity. Each
earlier Decision stays as it was made, with who made it and when, and a Requested Item never goes
back to Pending.

**Allowed Quantity** (จำนวนที่ให้จ่าย):
How much of a Requested Item a Decision lets the office issue, in the Request Unit: the sum of its
Planned Allocations, never more than the Requested Quantity. One below the Requested Quantity is
shown as ให้จ่ายบางส่วน.

**Planned Allocation** (วัสดุที่จะจ่าย):
One Compatible Stock Material that a Decision plans to issue, with a quantity counted in the Request
Unit, kept with its Conversion Snapshot and Base Quantity. It is a plan only: Current Stock neither
limits it nor changes by it, and what is really issued may differ.

**Awaiting Issue** (รอจ่าย):
How much of a Stock Material the Planned Allocations of Requested Items with a Remaining-to-Issue
still plan, in its Base Unit: for each, what it plans less what was issued of that Stock Material,
and never more than the Requested Item's Remaining-to-Issue. The business rules call it Outstanding
Decisions, while Outstanding alone is a Loan's word. It is shown beside Current Stock when a
Decision is made, and is never taken off Current Stock or counted for Low Stock.
_Avoid_: reserved quantity, จอง

## Material Stock

**Material Receipt** (รายการรับวัสดุ):
A record that Stock Materials actually came into the office's stock: the Received Date, where they
came from when that is known, and one Receipt Line for each quantity. It is no purchase, approval or
payment, and the system produces no document from it.
_Avoid_: ใบรับ, goods receipt, purchase order

**Receipt Line**:
One Stock Material of a Material Receipt, with its quantity in a Unit of that Stock Material. The
quantity is what entered usable stock; what was refused or broken on arrival is not counted. A Stock
Material appears twice only in different Units.

**Draft** (ร่าง):
A Material Receipt or an Opening Balance still being filled in. It moves no stock, any Supply
Officer may change it, and it can be removed for good.

**Received** (รับแล้ว):
A Material Receipt confirmed (ยืนยันรับวัสดุ) as having happened. From then it holds its Receipt
Number and its Stock Movements, and changes only through a Receipt Correction.

**Receipt Number** (เลขที่รับ):
The running number a Material Receipt is given when it becomes Received. It never restarts with a
year.

**Received Date** (วันที่รับ):
The Thai calendar day the Stock Materials of a Material Receipt came in, which may be earlier than
its Recorded At but never later than today.

**Source Party** (แหล่งที่มา):
The company, shop, agency or other organisation a Material Receipt's Stock Materials came from,
chosen from a shared list that a Supply Officer may add to, and absent when unknown. It is only a
name to trace a Material Receipt by, never part of what a Stock Material is. A Material Receipt that
names the wrong one is fixed on the Material Receipt, not by a Rename. It may carry a short note,
which a Supply Officer changes apart from a Rename (แก้ไขหมายเหตุ).
_Avoid_: Vendor, Supplier

**Source Type** (วิธีได้มา):
How a Material Receipt's Stock Materials were obtained, chosen from a shared list that a Supply
Officer may add to, and absent when not stated.

**Receipt Reference** (เอกสารอ้างอิง):
The external document behind a Material Receipt, such as the number and date of a delivery note,
noted as text when there is one. The system neither stores nor produces the document.

**Unit Price** (ราคาต่อหน่วย):
What one Original Unit of a Receipt Line cost, noted when known. The amounts shown from it are for
reference only: the system puts no value on stock.

**Opening Balance** (ยอดตั้งต้น):
The quantity of a Stock Material the office already held when the system began keeping its stock,
taken from a stated source (ที่มาของยอด) such as a stock book, a spreadsheet or an earlier count, as
it stood on its As-of Date. It is a Draft until it is confirmed (ยืนยันยอดตั้งต้น), then ยืนยันแล้ว
under a running number of its own. A Stock Material has at most one in effect, before any other
Stock Movement; one with none starts from nothing. It is not a Material Receipt and never a way to
fix stock later.

**As-of Date** (ยอด ณ วันที่):
The Thai calendar day, never later than today, up to whose end an Opening Balance already counts
everything that happened. A Material Receipt, Material Issue, Material Return or Stock Adjustment of
that Stock Material is dated after it.

**Stock Movement** (รายการเคลื่อนไหว):
One change to a Stock Material's stock, made by a business record such as a Received Material
Receipt, an Opening Balance or a Material Issue and traced back to it, keeping its Original
Quantity, Original Unit, Conversion Snapshot and Base Quantity, its Effective Date and its Recorded
At. Nobody writes or changes one directly, and none is ever removed.

**Reversal** (กลับรายการ):
A Stock Movement that takes back an earlier one in full, on that one's Effective Date. A correction
or a void (ยกเลิกรายการ) of the record behind the earlier one makes it; the earlier Stock Movement
stays.

**Receipt Correction** (แก้ไขรายการที่บันทึกผิด):
A traceable fix, with a reason, to a Received Material Receipt that was wrong as recorded: changing
a Receipt Line or the Received Date, adding a Receipt Line left out, or voiding (ยกเลิกรายการ) a
Receipt Line or the whole Material Receipt that never happened, which stays shown as ยกเลิกแล้ว. A
fix that changes stock adds a Reversal and, where something did happen, a new Stock Movement; a fix
to the Source Party, Source Type, Receipt Reference, note or Unit Price moves no stock. One that
would leave Current Stock below nothing is refused. A fix to the quantity alone keeps the Receipt
Line's Conversion Snapshot, unless the Conversion Factor recorded then was itself wrong and the fix
takes today's (คำนวณใหม่ด้วยอัตราแปลงปัจจุบัน). A confirmed Opening Balance is fixed the same way.

**Current Stock** (คงเหลือ):
How much of a Stock Material the office holds now, in its Base Unit, worked out from its Stock
Movements. The office keeps one stock: it is not split by room, cabinet or person. A Stock Material
with no Stock Movement yet has none to show (ยังไม่มีรายการเคลื่อนไหว).
_Avoid_: balance on hand, available stock

**Low Stock** (ต่ำกว่าขั้นต่ำ):
A Stock Material whose Current Stock is less than its Minimum Stock. One with no Minimum Stock, or
with no Stock Movement yet, is never Low Stock.

**Running Balance** (คงเหลือหลังรายการ):
The stock right after a Stock Movement, worked out from every Stock Movement of its Stock Material up
to it in Effective Date order, those of one day in the order they were recorded. Hiding the rows of
other Fiscal Years never restarts it.

**Negative Running Balance** (คงเหลือติดลบย้อนหลัง):
A Running Balance below nothing at an earlier date while today's Current Stock is not, usually
because a record dated in the past was entered later. Stock never really goes below nothing, so it
means some record's date or quantity is wrong or a record is missing. It is shown for someone to
check and goes away once a correction fixes whichever record was wrong; the system never guesses
which one. It is counted by date: a date is below nothing when the Running Balance after its last
Stock Movement is, and the Stock Material's first such date is the one shown with it. A write that
would make a date below nothing that is not so now is warned about and saved only once the person
confirms "ยืนยันอีกครั้ง"; the system never refuses it (ADR 0006).

**Fiscal Year** (ปีงบประมาณ):
The period from 1 October to 30 September that a Stock Movement's Effective Date, or a Material
Receipt's Received Date, falls in, named by the Buddhist-era year in which it ends. It is worked
out, never entered, and a new one moves no stock.

## Material Issues

**Material Issue** (การจ่ายวัสดุ):
One handing-over of material for one Material Request, recorded by the Supply Officer with จ่ายวัสดุ
when it happens and known by its Issue Number. It takes what its Issue Lines hand over out of
Current Stock, and is the only thing a Material Request does that moves stock. It has no Draft: it is
saved from a summary of every line with ยืนยันการจ่าย. It may name who took the material (ผู้รับวัสดุ)
when that was not the Requester.
_Avoid_: เบิกจ่าย, ตัดสต็อก

**Issue Line**:
One Stock Material handed over for one Requested Item in a Material Issue, in the Unit it was
handed over in, kept with its Conversion Snapshot and Base Quantity. A Requested Item may have
several, in one Material Issue or in many. One whose Stock Material the Decision then in force did
not plan is shown as จ่ายต่างจากแผน.

**Issue Number** (เลขที่จ่าย):
The running number that names a Material Issue.

**Issue Date** (วันที่จ่าย):
The Thai calendar day a Material Issue's material was handed over: never later than today, never
before the day its Material Request was made, and after the As-of Date of any Opening Balance in
effect of a Stock Material it hands over. It is the Effective Date of the Material Issue's Stock
Movements.

**Issued Quantity** (จ่ายแล้ว):
How much of a Requested Item its Issue Lines have handed over so far, in the Request Unit: each
Issue Line counts by the Conversion Factors of its Stock Material as they stood when it was issued.
It never passes the Allowed Quantity, and a Decision Revision never puts the Allowed Quantity below
it.
_Avoid_: fulfilled quantity

**Remaining-to-Issue** (ค้างจ่าย):
What a Requested Item may still be handed, in the Request Unit: its Allowed Quantity less its Issued
Quantity, and none once the rest is Cancelled. It holds no stock back and is not worked out from
Current Stock. Awaiting Issue is the other view of it, per Stock Material in the Base Unit.
_Avoid_: reserved quantity, backorder

**Partly Issued** (จ่ายบางส่วน):
A Requested Item with an Issued Quantity and a Remaining-to-Issue. A Material Request with no
Pending Requested Item is Partly Issued while it has a Material Issue and any Requested Item still
has a Remaining-to-Issue. It is not ให้จ่ายบางส่วน, which is an Allowed Quantity below the Requested
Quantity.

**Issue Complete** (จ่ายเสร็จแล้ว):
A Requested Item with an Issued Quantity and no Remaining-to-Issue: all of its Allowed Quantity was
handed over, or the rest was Cancelled. A Material Request is Issue Complete when it has such a
Requested Item, none is Pending and none has a Remaining-to-Issue. The state is never called
จ่ายแล้ว, which is the Issued Quantity's label.
_Avoid_: จ่ายครบแล้ว

**Issue Correction** (แก้ไขรายการที่บันทึกผิด):
A traceable fix, with a reason, to a Material Issue that was wrong as recorded: changing an Issue
Line or the Issue Date, adding an Issue Line left out, or voiding (ยกเลิกรายการ) an Issue Line or the
whole Material Issue that never happened, which stays shown as ยกเลิกแล้ว. A change is saved from a
summary of what changes with ยืนยันการแก้ไข. A fix that changes stock adds a Reversal and, where
something was handed over, a new Stock Movement; a fix to who took the material or the note moves no
stock. It never takes an Issue Line below what Material Returns name
of it. What a fix takes off the Issued Quantity is Remaining-to-Issue again, unless the rest of the
Requested Item was Cancelled. It is not a Material Return.

## Material Returns and Adjustments

**Material Return** (รับคืนวัสดุ):
Material handed out that came back to the office, recorded by the Supply Officer and known by its
Return Number. It belongs to one Material Request whose Issue Lines it names, or, for material
handed out before the system kept Material Issues, to none, with its source (ที่มา) stated. It is
an event of its own: it never changes a Material Issue, the Issued Quantity or the Remaining-to-Issue.
It has no Draft: it is saved from a summary of every line with ยืนยันการรับคืน. It may name who
brought the material back (ผู้นำมาคืน) when that was not the Requester.
One without a Material Request is recorded from the "รับคืนวัสดุ" list with รับคืนวัสดุที่ไม่มีคำขอ and
shows ไม่มีคำขอ in place of the Material Request.
A Material Return recorded wrongly is voided (ยกเลิกรายการ) and recorded again. It is not a Loan
Return.
_Avoid_: คืนคลัง

**Return Line**:
One Stock Material that came back in a Material Return, Usable or Unusable, in a Unit of that Stock
Material, kept with its Conversion Snapshot and Base Quantity. One that names an Issue Line is of the
same Stock Material, and all the Return Lines naming an Issue Line never come to more than it handed
over. An Issue Line may be named twice in a Material Return, once Usable and once Unusable.

**Usable** (ใช้ต่อได้) and **Unusable** (ใช้ต่อไม่ได้):
Whether what came back on a Return Line can be handed out again. Only a Usable Return Line adds to
Current Stock; an Unusable one moves no stock, since the material already left it when it was
issued. It is not a Loan's Condition.

**Return Number** (เลขที่รับคืน):
The running number that names a Material Return.

**Material Return Date** (วันที่รับคืน):
The Thai calendar day the material came back: never later than today and never before the Issue
Date of a Material Issue it names, and, for one without a Material Request, after the As-of Date of
the Opening Balance in effect of each Stock Material it names. It is the Effective Date of the Material Return's Stock
Movements. It is not a Loan's Return Date.

**Returned Quantity** (คืนแล้ว):
How much of a Requested Item has come back so far, in the Request Unit, counted by the Conversion
Factors of the Issue Lines it came back from. It is shown apart from the Issued Quantity and changes
neither it nor the Remaining-to-Issue.

**Replacement** (จ่ายทดแทน):
A record of material handed out in place of what came back Unusable on Return Lines, as the Supply
Officer decides with a reason, known by its running number (เลขที่จ่ายทดแทน) and dated
(วันที่จ่ายทดแทน) no earlier than the Material Return Date. Each of its lines is the same Stock
Material or another Compatible Stock Material of the Requested Item, never more than came back
Unusable and was not yet replaced (ทดแทนได้อีก). It has no Draft: it is saved from a summary of every
line with ยืนยันการจ่ายทดแทน, and may name who took the material (ผู้รับวัสดุ).
It takes stock out but is counted apart (ทดแทนแล้ว), never in the Issued Quantity, and leaves the
Allowed Quantity as it was. Material that came back Usable is never replaced. A wrong Replacement is
voided (ยกเลิกรายการ).

**Stock Adjustment** (ปรับยอดวัสดุ):
A record, with a reason, that the stock of Stock Materials is more or less than the Stock Movements
say, for a fact that no other record explains, such as material found spoiled, expired or lost, or
a difference with no known cause. It is known by its Adjustment Number and dated by the day the fact
was found (วันที่ปรับยอด). Each of its lines, an Adjustment Line, names a Stock Material once, with
whether there is more of it (เพิ่ม) or less (ลด), a quantity and a Unit. It may carry a note of where
the evidence is kept (หมายเหตุหลักฐาน). An Adjustment Line may cite the current count of a Stocktake Item whose
Count Difference it follows from, one line in effect for a count; a Stocktake Round never makes a
Stock Adjustment by itself. It has
no Draft: it is saved from a summary of every line with
ยืนยันการปรับยอด. A mistake in a known record is fixed by that record's correction, not by a Stock
Adjustment, and a wrong Stock Adjustment is voided (ยกเลิกรายการ).
_Avoid_: ปรับสต็อก, แก้ยอดคงเหลือ, stock edit

**Adjustment Number** (เลขที่ปรับยอด):
The running number that names a Stock Adjustment.

## Material Stocktake

**Stocktake Round** (รอบตรวจนับวัสดุ):
One count of a fixed set of Stock Materials, named and labelled with a Thai fiscal year
(ปีงบประมาณ). The label is entered, not worked out as a Stock Movement's Fiscal Year is, since a
year-end count is often opened after the year has ended. Opening one (เปิดรอบตรวจนับ) fixes its
Stocktake Items; it is then open (เปิดอยู่) from its start date (วันที่เริ่มตรวจนับ) until it is closed,
and one is open at a time. While it is open, its name, fiscal year and notes may be changed; its
start date never is. One opened by mistake and holding no count may be voided (ยกเลิกรอบ) and stays
shown as ยกเลิกแล้ว. It may be closed with Stocktake Items still Not Counted. It moves no stock. It is
not a Verification Round.

**Stocktake Item** (รายการตรวจนับ):
One Stock Material in a Stocktake Round, with the identity the catalog showed and its Snapshot
Quantity when it joined. A Round opens over the whole catalog (วัสดุทุกหมวด) or over chosen Material
Categories, ไม่มีหมวด among them, and takes every Stock Material there that is not Inactive, with or
without a Stock Movement, and every Inactive one that still holds stock. None is ever taken out of
its Round, and nothing recorded later changes what it joined with.

**Snapshot Quantity** (ยอดตามระบบเมื่อเปิดรอบ):
The Current Stock the system showed for a Stocktake Item at the moment it joined its Stocktake
Round, in the Base Unit. It is kept as it was: no later record, one dated in the past included, ever
changes it. For a Stock Material with no Stock Movement yet it is nothing (0), shown with
ยังไม่มีรายการเคลื่อนไหว, and so is its Expected Quantity.

**Count Revision**:
One recorded count of a Stocktake Item: its Physical Quantity, its Counted At and its Expected
Quantity. The latest one not voided is the Item's current count, shown as ผลการนับ. An Item that has
one is counted (นับแล้ว). An Item's Count Revisions, newest first and voided ones included, are its
ประวัติการนับ.

**Physical Quantity** (จำนวนที่นับได้):
How much of a Stock Material was counted by hand, entered as one quantity in one of its Units and
kept with its Conversion Snapshot and Base Quantity. It counts only material that can still be
handed out: material found spoiled or expired is left out of it and said in the count's note, so it
shows as a Count Difference. A count of nothing (0) is a count; it is not Not Counted.

**Counted At** (วันเวลาที่นับ):
The date and time a Physical Quantity was counted, which may be earlier than its Recorded At, as
when a count written on paper is entered later. It is never before the Stocktake Item joined its
Round and never later than now.

**Expected Quantity** (ยอดตามระบบ ณ เวลานับ):
The Current Stock the system knew at a count's Counted At, in the Base Unit: every Stock Movement
recorded up to that moment. It is kept with its Count Revision and never worked out again, so a
record entered later leaves it as it was.

**Count Difference** (ผลต่าง):
A current count's Physical Quantity less its Expected Quantity: ขาด when less was counted, เกิน when
more, ตรง when the same. A count that is ขาด or เกิน has one (มีผลต่าง). It is worked out, never
entered, and changes no stock; a Stock Adjustment may follow from it. It is not an Asset Verification's Discrepancy.

**Not Counted** (ยังไม่ได้นับ):
A Stocktake Item with no current count. It stays so when its Round closes; it is not a Physical Quantity of
nothing.

**Recount** (นับซ้ำ):
Counting a Stocktake Item again in the same open Round on purpose, which makes a new current count
and keeps the earlier Count Revision. It needs no reason.

**Count Correction** (แก้ไขรายการที่บันทึกผิด):
A traceable fix to a current count that was wrong as recorded, such as a count entered for the wrong
Stock Material, by voiding it (ยกเลิกรายการ) with a reason in an open Round. It is not a Recount. The
voided Count Revision stays shown as ยกเลิกแล้ว, and the latest one not voided becomes the current
count again, or the Stocktake Item is Not Counted. A Stock Adjustment that cites a count voided or
replaced by a Recount stays as it is.

**Movement to Review** (รายการเคลื่อนไหวที่ต้องตรวจสอบ):
A Stock Movement that a current count's Expected Quantity leaves out, being recorded after its
Counted At, or begun before the count was saved and finished after it, yet dated on or before the day
of the count: on that day (วันเดียวกับที่นับ), or earlier and entered late (ย้อนหลัง), a Reversal
included. The Stock Movement of a Stock Adjustment that cites that count is never one. It is shown
with the count for someone to check; the system changes no count for it, never says which record is
wrong and never reopens a Round. A Stocktake Round says how many of its Items have one
(มีรายการเคลื่อนไหวที่ต้องตรวจสอบ), however many each has. A Recount ends it, since the new count's
Expected Quantity takes those Stock Movements in.

**Adjusted** (ปรับยอดแล้ว):
A current count whose Count Difference an Adjustment Line in effect cites. It is read from that
Stock Adjustment, never set by hand: voiding it, or a new current count, ends it. The quantity
adjusted may differ from the Count Difference and is shown beside it.

**Awaiting Adjustment** (ยังไม่ได้ปรับยอด):
A current count that is ขาด or เกิน and not Adjusted. It is not a Material Request's Pending.

**Count Sheet** (ใบตรวจนับ):
A Stocktake Round's Stocktake Items printed for counting by hand, each with its name, Brand, Model,
Specification and Base Unit and room to write the quantity and the time. It shows no quantity from
the system: the Expected Quantity is known only once the count has its Counted At.

## Roles

**Requester** (ผู้ขอเบิก):
The role that asks for Requestable Materials and follows and Cancels its own Material Requests; also
the account that made a given Material Request.
_Avoid_: ผู้ใช้งานทั่วไป

**Supply Officer** (เจ้าหน้าที่พัสดุ):
The role that keeps the Stock Material catalog, its Brands, Material Categories and Units, and the
Requestable Materials with their Compatible Stock Materials, and that makes the Decision on each
Requested Item and records each Material Issue.

**Asset Custodian** (ผู้ดูแลทะเบียนครุภัณฑ์):
The role that keeps the Asset register, including its assignment work.
_Avoid_: Responsible Person, ผู้รับผิดชอบ

**Verification Staff** (ผู้ตรวจ):
The role that checks Assets in an open Verification Round and records Asset Verifications, and that
counts Stocktake Items in an open Stocktake Round. It reads Stock Materials and their Stock
Movements and changes no stock.
