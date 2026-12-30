import js from '@eslint/js';
import tseslint from 'typescript-eslint';

// An awaited call, such as pool.query, whose first argument is a string or template with this text.
const awaitedCallWith = (text) =>
  `ExpressionStatement:matches([expression.argument.arguments.0.value=/${text}/], [expression.argument.arguments.0.quasis.0.value.raw=/${text}/])`;

// A later block replaces no-restricted-syntax whole, so the blocks on apps/api/src share these.
const NO_PROMISED_REPLY = {
  selector: "TSTypeReference[typeName.name='Promise'] TSTypeReference[typeName.name='FastifyReply']",
  message:
    'A FastifyReply is thenable, so awaiting it yields undefined. Return a decision (such as a boolean) and let the route handler send the reply.',
};

// SQL text, as a string or in a template, that matches this pattern.
const sqlText = (sql, message, flags = '') => ({
  selector: `:matches(Literal[value=/${sql}/${flags}], TemplateElement[value.raw=/${sql}/${flags}])`,
  message,
});
const writesTo = (tables, owner) =>
  sqlText(`\\b(INSERT INTO|UPDATE|DELETE FROM)\\s+(${tables})\\b`, `Write this table through ${owner}, the module that owns it (#76).`);
// #100: a rule that reads another feature's facts belongs to that feature's read module. The table
// follows FROM, JOIN or USING, or the earlier tables of a comma join, in either case. A name built
// with ${…} or a Kysely builder call goes unseen.
const readsFrom = (tables, owners) =>
  sqlText(
    `\\b(FROM|JOIN|USING)\\s+(\\w+(\\s+(AS\\s+)?\\w+)?\\s*,\\s*)*(${tables})\\b`,
    `Read this table through ${owners}, the modules that own it (#100).`,
    'i'
  );
const LOAN_TABLES = 'loans|loan_\\w+';
const REPAIR_TABLES = 'repair_\\w+';
// #157 retro: Retired has one SQL source, in retirement-read.service.ts (CODING_STANDARDS, a derived condition).
const RETIREMENT_TABLES = 'retirements|retirement_\\w+';
const WRITES_TO_LOAN_TABLES = writesTo(LOAN_TABLES, 'loan.service.ts');
const WRITES_TO_ASSIGNMENT_CHANGES = writesTo('assignment_changes', 'assignment.service.ts');
const WRITES_TO_REPAIR_TABLES = writesTo(REPAIR_TABLES, 'repair.service.ts');
const READS_LOAN_TABLES = readsFrom(LOAN_TABLES, 'services/loan*.ts');
const READS_REPAIR_TABLES = readsFrom(REPAIR_TABLES, 'services/repair*.ts');
const WRITES_TO_RETIREMENT_TABLES = writesTo(RETIREMENT_TABLES, 'retirement.service.ts');
const READS_RETIREMENT_TABLES = readsFrom(RETIREMENT_TABLES, 'services/retirement*.ts');
// #176 retro: the Stock Material tables belong to services/stock-material*.ts.
const STOCK_MATERIAL_TABLES = 'stock_material\\w*';
const WRITES_TO_STOCK_MATERIAL_TABLES = writesTo(STOCK_MATERIAL_TABLES, 'stock-material.service.ts');
const READS_STOCK_MATERIAL_TABLES = readsFrom(STOCK_MATERIAL_TABLES, 'services/stock-material*.ts');
// #176, #179: the Unit, Brand and Material Category lists belong to catalog-list.service.ts, which other modules read
// through catalog-list*.ts (catalog-list-entries.ts for a join); #183 decision 1 brought the Unit list in, #232 the
// Source Party and Source Type lists.
const CATALOG_LIST_TABLES =
  'units|unit_history|brands|brand_history|material_categories|material_category_history|source_parties|source_party_history|source_types|source_type_history';
const WRITES_TO_CATALOG_LIST_TABLES = writesTo(CATALOG_LIST_TABLES, 'catalog-list.service.ts');
const READS_CATALOG_LIST_TABLES = readsFrom(CATALOG_LIST_TABLES, 'services/catalog-list*.ts');
// #234 retro: SQL that names its table as ${CATALOG_LISTS[kind].table} goes unseen by the patterns above, and
// material-receipt.service.ts read a list that way.
const NAMES_CATALOG_LIST_TABLE = {
  selector:
    ":matches(MemberExpression[property.name='table'][object.object.name='CATALOG_LISTS'], VariableDeclarator[init.object.name='CATALOG_LISTS'] > ObjectPattern > Property[key.name='table'])",
  message: 'Read a catalog list through services/catalog-list*.ts, the modules that own its table (#234 retro).',
};
// #234 retro: the Opening Balance, Material Receipt and Stock Movement tables belong to their own modules. A Draft's
// confirm adds its Stock Movements through stock-movements.ts.
const OPENING_BALANCE_TABLES = 'opening_balance\\w*';
const WRITES_TO_OPENING_BALANCE_TABLES = writesTo(OPENING_BALANCE_TABLES, 'opening-balance.service.ts');
const READS_OPENING_BALANCE_TABLES = readsFrom(OPENING_BALANCE_TABLES, 'services/opening-balance*.ts');
const MATERIAL_RECEIPT_TABLES = 'material_receipt\\w*';
const WRITES_TO_MATERIAL_RECEIPT_TABLES = writesTo(MATERIAL_RECEIPT_TABLES, 'material-receipt.service.ts');
const READS_MATERIAL_RECEIPT_TABLES = readsFrom(MATERIAL_RECEIPT_TABLES, 'services/material-receipt*.ts');
const WRITES_TO_STOCK_MOVEMENTS = writesTo('stock_movements', 'stock-movements.ts');
const READS_STOCK_MOVEMENTS = readsFrom('stock_movements', 'stock-movements.ts and current-stock.ts');
// F011-T1 (#271): the Decisions of Requested Items belong to the Material Request module; a decide writes them through
// material-request-decision.service.ts, and the state leaf and the reads read them. F011-T2 (#272): their Planned
// Allocations too.
const DECISION_TABLES = 'requested_item_decisions|planned_allocations';
const WRITES_TO_DECISIONS = writesTo(DECISION_TABLES, 'material-request-decision.service.ts');
const READS_DECISIONS = readsFrom(DECISION_TABLES, 'services/material-request*.ts');
// F012-T1 (#305 R13): the Material Issues and their Issue Lines belong to the Material Issue module: a Material Issue is
// written through material-issue.service.ts, and the Stock Movement and Material Request modules read them through its
// leaves (material-issue-joins.ts, material-issue-issued-quantity.ts). F012-T2 (#306 R7): the Material Request module
// also reads a Material Request's Material Issues through material-issue-read.service.ts.
const MATERIAL_ISSUE_TABLES = 'material_issue\\w*';
const WRITES_TO_MATERIAL_ISSUE_TABLES = writesTo(MATERIAL_ISSUE_TABLES, 'material-issue.service.ts');
const READS_MATERIAL_ISSUE_TABLES = readsFrom(MATERIAL_ISSUE_TABLES, 'services/material-issue*.ts');
// F013-T1 (#333 R1): 0038's Material Returns, Replacements and Stock Adjustments, each with its lines and history, belong
// to their own modules: a record is written through its service, and the others read it through its leaves.
const MATERIAL_RETURN_TABLES = 'material_return\\w*';
const WRITES_TO_MATERIAL_RETURN_TABLES = writesTo(MATERIAL_RETURN_TABLES, 'material-return.service.ts');
const READS_MATERIAL_RETURN_TABLES = readsFrom(MATERIAL_RETURN_TABLES, 'services/material-return*.ts');
const REPLACEMENT_TABLES = 'replacement\\w*';
const WRITES_TO_REPLACEMENT_TABLES = writesTo(REPLACEMENT_TABLES, 'replacement.service.ts');
const READS_REPLACEMENT_TABLES = readsFrom(REPLACEMENT_TABLES, 'services/replacement*.ts');
const STOCK_ADJUSTMENT_TABLES = 'stock_adjustment\\w*';
const WRITES_TO_STOCK_ADJUSTMENT_TABLES = writesTo(STOCK_ADJUSTMENT_TABLES, 'stock-adjustment.service.ts');
const READS_STOCK_ADJUSTMENT_TABLES = readsFrom(STOCK_ADJUSTMENT_TABLES, 'services/stock-adjustment*.ts');
// F014-T1 (#393): 0039's Stocktake Rounds, with their Items, history and counts, belong to the Stocktake module. F014-T2
// (#394): its counts are written through stocktake-count.service.ts.
const STOCKTAKE_TABLES = 'stocktake_\\w*';
const WRITES_TO_STOCKTAKE_TABLES = writesTo(STOCKTAKE_TABLES, 'stocktake-round.service.ts and stocktake-count.service.ts');
const READS_STOCKTAKE_TABLES = readsFrom(STOCKTAKE_TABLES, 'services/stocktake*.ts');
// #238 retro: a statement that waited on FOR UPDATE or FOR SHARE rereads only the row it locked, and a subquery in it
// keeps the snapshot from before the wait. A derived state helper may gain one later, as materialReceiptState did in T7.
const LOCKS = '\\bFOR (UPDATE|SHARE)\\b';
const SUBQUERY = '\\(\\s*SELECT\\b|\\bEXISTS\\b';
const LOCK_READS_ITS_ROW = {
  selector: `:matches(TemplateLiteral:has(> TemplateElement[value.raw=/${LOCKS}/i]):matches(:has(> CallExpression[callee.name=/State$/]), :has(> TemplateElement[value.raw=/${SUBQUERY}/i])), Literal[value=/${LOCKS}/i][value=/${SUBQUERY}/i])`,
  message:
    'Lock with SELECT 1 … FOR UPDATE and read a derived state or a subquery in a statement of its own: one that waited on the lock rereads only the locked row, and its subquery keeps the snapshot from before the wait (#238 review).',
};
// #181 retro: names are compared by one expression, comparedName in compared-name.ts, which the unique indexes of the
// Unit, Brand and Material Category lists share (CODING_STANDARDS, a derived condition); a copy drifts unseen.
const OWN_COMPARED_NAME = sqlText(
  'regexp_replace\\s*\\(\\s*btrim',
  'Compare names with comparedName from compared-name.ts, the one source of the expression (#181).',
  'i'
);
// #276 retro: a current Compatible Stock Material has one SQL source, currentlyCompatible in
// requestable-material-for-decision.ts (CODING_STANDARDS, a derived condition); #276 shipped a copy to review.
const OWN_CURRENT_COMPATIBLE = sqlText(
  '\\bis_current\\b',
  'Use currentlyCompatible from requestable-material-for-decision.ts, the one source of a current Compatible Stock Material (#276).'
);
// #339 retro 1: a cast over parseDecimal's refusal read a recount past 10^14 as undefined, and answered 500 unexplained.
const NO_CAST_DECIMAL = {
  selector: "TSAsExpression > CallExpression[callee.name='parseDecimal']",
  message: "Check parseDecimal's ok, or take a stored value with scaledOfStored from exact-decimal.ts, which names a value that is not one (#339).",
};
const apiSyntaxRule = (...guards) => ({ 'no-restricted-syntax': ['error', NO_PROMISED_REPLY, OWN_COMPARED_NAME, ...guards] });
// What every module of apps/api/src keeps, but for the modules that own a table.
const API_GUARDS = [
  WRITES_TO_LOAN_TABLES,
  WRITES_TO_ASSIGNMENT_CHANGES,
  WRITES_TO_REPAIR_TABLES,
  READS_LOAN_TABLES,
  READS_REPAIR_TABLES,
  WRITES_TO_RETIREMENT_TABLES,
  READS_RETIREMENT_TABLES,
  WRITES_TO_STOCK_MATERIAL_TABLES,
  READS_STOCK_MATERIAL_TABLES,
  WRITES_TO_CATALOG_LIST_TABLES,
  READS_CATALOG_LIST_TABLES,
  NAMES_CATALOG_LIST_TABLE,
  WRITES_TO_OPENING_BALANCE_TABLES,
  READS_OPENING_BALANCE_TABLES,
  WRITES_TO_MATERIAL_RECEIPT_TABLES,
  READS_MATERIAL_RECEIPT_TABLES,
  WRITES_TO_STOCK_MOVEMENTS,
  READS_STOCK_MOVEMENTS,
  WRITES_TO_DECISIONS,
  READS_DECISIONS,
  WRITES_TO_MATERIAL_ISSUE_TABLES,
  READS_MATERIAL_ISSUE_TABLES,
  WRITES_TO_MATERIAL_RETURN_TABLES,
  READS_MATERIAL_RETURN_TABLES,
  WRITES_TO_REPLACEMENT_TABLES,
  READS_REPLACEMENT_TABLES,
  WRITES_TO_STOCK_ADJUSTMENT_TABLES,
  READS_STOCK_ADJUSTMENT_TABLES,
  WRITES_TO_STOCKTAKE_TABLES,
  READS_STOCKTAKE_TABLES,
  LOCK_READS_ITS_ROW,
  OWN_CURRENT_COMPATIBLE,
  NO_CAST_DECIMAL,
];
// The rule of a module that owns tables: every guard but those of its own tables (#234 retro: a list per block missed
// each table added after it).
const apiRuleOwning = (...owned) => apiSyntaxRule(...API_GUARDS.filter((guard) => !owned.includes(guard)));

// An awaited expect, by its matcher, and whether it goes through .not.
const matcher = (name) => `[expression.argument.callee.property.name='${name}']`;
const NEGATED = "[expression.argument.callee.object.property.name='not']";
const NOT_NEGATED = "[expression.argument.callee.object.property.name!='not']";
// #209 retro: a status filter's select and a list's back link change the URL, and the next step acts on the URL the
// page last showed (CODING_STANDARDS, "A journey step waits for the URL it changes"). #393 retro: a list's pager, whose
// buttons end in -next and -previous, changes it too; the Asset search's #next-page-btn keeps its page out of the URL.
const URL_STEP = `ExpressionStatement:matches([expression.argument.callee.property.name='selectOption'][expression.argument.callee.object.arguments.0.value=/-filter$/], [expression.argument.callee.property.name='click'][expression.argument.callee.object.arguments.0.value=/^#(back-.*-link|.*-(next|previous))$/])`;
const URL_WAIT = "CallExpression:matches([callee.property.name='toHaveURL'], [callee.property.name='waitForURL'])";
const ABSENCE = `ExpressionStatement:matches(${matcher('toHaveCount')}[expression.argument.arguments.0.value=0]${NOT_NEGATED}, ${matcher('toBeHidden')}${NOT_NEGATED}, ${matcher('toBeVisible')}${NEGATED}, ${matcher('toBeAttached')}${NEGATED})`;

// #155 retro: a loop of refused payloads that asserts only a 400 or VALIDATION_FAILED stays green when
// another rule refuses one of them. Each payload names the rule that refuses it, in the message or details.
// A loop over a named array goes unseen. An array cast with `as` or `satisfies` counts as written: #271's
// `[...] as [Record<string, unknown>, string][]` passed this rule, asserting only each field's name (#271 retro).
const REFUSAL_LOOP_NAMES_NO_RULE = {
  selector:
    "ForOfStatement:matches([right.type='ArrayExpression'], [right.expression.type='ArrayExpression']):has(:matches(Literal[value=400], Literal[value='VALIDATION_FAILED'])):not(:has(Identifier[name=/^(message|details)$/]))",
  message: 'Assert which rule refused each payload, by its message or details: a code alone stays green when another rule refuses it (CODING_STANDARDS.md, #155).',
};

// #210 retro: a validation refusal's message held as any string stays green when another rule refuses the request;
// a loop over a named array of payloads slipped past REFUSAL_LOOP_NAMES_NO_RULE this way. A helper that checks each
// part of the message off res.json().message is let through.
// #309 retro item 2 (decision 7470430272): every refusal code, not VALIDATION_FAILED alone. A 403's message held as any
// string passed REFUSAL_BODY_HALF in #309 (review S1), and 38 such assertions stood in 13 files.
const REFUSAL_MESSAGE_ANY = {
  selector:
    ":function > BlockStatement:not(:has(MemberExpression[property.name='message'])) ObjectExpression:has(> Property[key.name='code']):has(> Property[key.name='message'][value.callee.object.name='expect'][value.callee.property.name='any'])",
  message: "Assert the refusal's message itself, not expect.any(String): the code holds for every rule that answers it (CODING_STANDARDS.md, #210 and #309 retros).",
};

// #397 retro item 2 (decision 8192021339): a refusal's message held as one bare word, such as a field's name, stays green
// when another rule names that field, or a longer name that holds it.
const REFUSAL_MESSAGE_ONE_WORD = {
  selector:
    "Property[key.name='message'][value.callee.object.name='expect'][value.callee.property.name='stringContaining'][value.arguments.0.value=/^[a-z0-9_.]+$/]",
  message: "Assert the refusal's own wording, such as 'Invalid query: state: ' or 'name is required': a field's name alone is in every message about it (CODING_STANDARDS.md, #397 retro).",
};

// #235 retro: an absence check on a number, such as a Receipt Number of one or two digits, over a body that holds a
// request id or a UUID, matches inside them by chance (CODING_STANDARDS.md, "A test of absence needs a state where the
// thing would be there"; #80 had '090'). The check searches for a value only the broken answer can hold, such as a name.
const ABSENCE_OF_A_NUMBER = {
  selector: `CallExpression[callee.property.name='toContain'][callee.object.property.name='not'][callee.object.object.callee.name='expect']:matches([callee.object.object.arguments.0.property.name='body'], [callee.object.object.arguments.0.callee.object.name='JSON']) > :matches(Identifier[name=/[Nn]umber$/], MemberExpression[property.name=/[Nn]umber$/], Literal[raw=/^['"][0-9]+['"]$/])`,
  message: 'Check absence with a value only the broken answer holds, such as a name: a number matches inside a request id or a UUID (CODING_STANDARDS.md, #80, #235 retro).',
};

// #306 retro item 4 (comment 7434398862): a helper that sets a test up asserts its status with the answer's body as
// the message, so a refused setup says why. In #306 `issued()` failed with "expected 409 to be 201" alone, and the
// NOT_ISSUABLE problems took a console.log and two more runs to read.
const HELPER_STATUS_WITHOUT_BODY = {
  selector: "CallExpression[callee.name='expect'][arguments.length=1][arguments.0.property.name='statusCode']",
  message: 'Give the status assert the body as its message, expect(res.statusCode, res.body), so a refused setup says why (#306 retro).',
};

// #210 retro: J2.1's Brand inserted by SQL had no history, and the maintenance page that lists it crashed.
const E2E_BUSINESS_INSERT = {
  selector:
    "CallExpression[callee.property.name='query'] > :matches(Literal[value=/^\\s*INSERT INTO (?!users |user_roles )/i], TemplateLiteral:has(> TemplateElement:first-child[value.raw=/^\\s*INSERT INTO (?!users |user_roles )/i])).arguments:first-child",
  message: "Make business data through its service, with its history: an INSERT by SQL leaves the record a page reads half made (#210 retro). SQL inserts only users and user_roles.",
};

// The guards of every journey file; a later block replaces no-restricted-syntax whole, so both e2e blocks share them.
const E2E_GUARDS = [
  {
    selector: "ExpressionStatement:not(:last-child) > AwaitExpression > CallExpression[callee.property.name='unrouteAll']",
    message: 'Remove routes by name until the journey ends: unrouteAll takes the catch-all route with it (#66).',
  },
  {
    // #206 retro: React Query 5's focusManager listens for visibilitychange on window, and an event dispatched
    // on document does not reach it.
    selector: "CallExpression[callee.object.name='document'][callee.property.name='dispatchEvent']:has(NewExpression > Literal[value='visibilitychange'])",
    message: "Dispatch visibilitychange on window: React Query's focusManager listens there, and one on document refetches nothing (#206).",
  },
  {
    // Playwright 1.63 marks networkidle DISCOURAGED for tests and points to web assertions.
    selector: "Literal[value='networkidle']",
    message: 'Wait with a web assertion on what the page shows: Playwright discourages networkidle in tests (#75).',
  },
  {
    // #75: a read that lands between the two statements finds the user with no role.
    selector: `${awaitedCallWith('DELETE FROM user_roles')} + ${awaitedCallWith('INSERT INTO user_roles')}`,
    message: 'Change a role with one UPDATE, so that no read of an open page finds the user without one (#75).',
  },
  {
    // #76: the page has read nothing yet, so the absence holds whatever its facts say.
    selector: `ExpressionStatement${matcher('goto')} + ${ABSENCE}`,
    message: 'Assert what the loaded page shows before what it does not: right after goto, nothing is there yet (#76).',
  },
  {
    // #334 retro item 2: a page that offers no button in any state has no state for a count of 0 to fail in, as F012-T2
    // (#306) had already found; #334 wrote it again on a Material Return's page.
    selector: "CallExpression[callee.property.name='toHaveCount'][arguments.0.value=0] > MemberExpression.callee > CallExpression.object[callee.name='expect'] > CallExpression.arguments[callee.property.name='getByRole'][arguments.length=1][arguments.0.value='button']",
    message: "Assert a named action absent where an allowed actor sees it; a page with no button in any state takes no assert, and the review reads its code (CODING_STANDARDS.md, a test of absence needs a state where the thing would be there; #334 retro).",
  },
  {
    // #208 retro: a spec's own copy of the helpers lost switchActor, and its journey met the cookie race again.
    selector: "VariableDeclarator > Identifier.id[name=/^(loginAs|switchActor)$/], FunctionDeclaration > Identifier.id[name=/^(loginAs|switchActor)$/]",
    message: 'Take loginAs and switchActor from actorSwitch in tests/e2e/support/actors.ts, the one actor switch of every journey (#208 retro).',
  },
  {
    // #233 retro: six specs each held a copy of the session delay, and a journey that left it on ran past its budget.
    selector: "VariableDeclarator > Identifier.id[name=/^(delaySessionCheck|endSessionDelay)$/], FunctionDeclaration > Identifier.id[name=/^(delaySessionCheck|endSessionDelay)$/]",
    message: 'Take delaySessionCheck and endSessionDelay from tests/e2e/support/session-check.ts, the one session delay of every journey (#233 retro).',
  },
  {
    // #397 retro item 3 (decision 8192021339): five journey files each held the event that has a page read again.
    selector: "ArrowFunctionExpression > CallExpression.body[callee.property.name='dispatchEvent']:has(NewExpression > Literal[value='visibilitychange'])",
    message: 'Take readAgain from tests/e2e/support/page-state.ts, which has the page read its data again (#397 retro).',
  },
  {
    // #397 retro item 5 (decision 8192021339): check() reads the box right after its click, before the page has rendered
    // the URL the box follows, and fails.
    selector: `ExpressionStatement[expression.argument.callee.property.name=/^(check|uncheck)$/] + ExpressionStatement:has(${URL_WAIT})`,
    message: 'Click a checkbox that follows the URL with click(), then wait with toHaveURL: check() reads the box before the page renders the new URL (#397 retro).',
  },
  {
    // #272 retro 4: cookies cleared while the page's read was in flight came back with its answer (Journey F011-T2.3).
    selector: "CallExpression[callee.property.name='clearCookies']",
    message: "Sign out with signOutAfterRead from tests/e2e/support/sign-out.ts, which waits for the answers in flight first: each signed-in answer renews the session cookie (#272 retro 4).",
  },
  {
    selector: `${URL_STEP} + :not(:has(${URL_WAIT})), ${URL_STEP}:last-child`,
    message: 'Wait for the URL a filter select, a back link or a pager changes with toHaveURL in the next statement: the page acts on the URL it last showed (#209, #393 retros).',
  },
  {
    // #393 retro: Journey F013-T3.2 pressed the review 10 ms after it chose a Stock Material, whose line shows once its
    // Units are read, and met a form with no line (CODING_STANDARDS, "... and for what a read brings").
    selector: `ExpressionStatement[expression.argument.callee.property.name='click']:has(:matches(TemplateElement[value.raw=/-choose-/], Literal[value=/-choose-/])) + ExpressionStatement[expression.argument.callee.property.name='click']`,
    message: 'Wait for the line a chosen Stock Material adds before the next click: it shows only after a read answers (#393 retro).',
  },
  {
    // #287 retro 3: T7.18 first waited 500 ms for the page to apply a held session check, and review replaced the wait
    // with the DECODER barrier (installDecoderBarrier, releaseHeldBody in asset.spec.ts).
    selector: "CallExpression[callee.property.name='waitForTimeout']",
    message: 'Wait for the event itself: a response (waitForResponse, then finished()), a held read (holdRead) or a held body (the DECODER barrier); a fixed wait passes on a slow host for the wrong reason. A window that proves nothing comes takes an eslint-disable-next-line naming that (#287 retro).',
  },
];

// #102 retro: a container stop under host load outlasted a 30 s afterAll while every test passed.
const AFTER_ALL_TIMEOUT = {
  selector: "CallExpression[callee.name='afterAll'][arguments.length>1]",
  message: 'Leave the afterAll timeout to hookTimeout in apps/api/vitest.config.ts: stopping a container can outlast a shorter one (#102).',
};

// #206 retro: a refusal test asserts the body's code and message beside its status (CODING_STANDARDS.md, "A refusal
// test sends a request only its rule refuses"): a code alone stays green when the error handler answers the thrown
// error in its own envelope, and a message alone when another rule's message holds the same words. Assert both in one
// toMatchObject({ code, message }).
// A toMatchObject of a code holds its message too. A code or message read off res.json() is let through when the
// innermost function around it asserts the other field anywhere, as a helper that checks each part of a message does.
const bodyWithout = (field) => `:function > BlockStatement:not(:has(Property[key.name='${field}'])):not(:has(MemberExpression[property.name='${field}']))`;
// #208 retro: the field may sit under the envelope, as res.json().error.code does for a 403 or a 500.
const BODY_FIELD = (field) => `CallExpression[callee.name='expect'] > MemberExpression.arguments[property.name='${field}']:has(CallExpression[callee.property.name='json'])`;
const REFUSAL_BODY_HALF = [
  {
    selector: "CallExpression[callee.property.name='toMatchObject'] > ObjectExpression.arguments:has(> Property[key.name='code']):not(:has(> Property[key.name='message']))",
    message: "Assert the refusal's message beside its code: toMatchObject({ code, message }) (CODING_STANDARDS.md, #206).",
  },
  {
    selector: `${bodyWithout('message')} ${BODY_FIELD('code')}`,
    message: "Assert the refusal's message beside its code: toMatchObject({ code, message }) (CODING_STANDARDS.md, #206).",
  },
  {
    selector: `${bodyWithout('code')} ${BODY_FIELD('message')}`,
    message: "Assert the refusal's code beside its message: toMatchObject({ code, message }) (CODING_STANDARDS.md, #206).",
  },
];

// #342 retro item 2 (decision 7992819192): a test that asserts a 4xx by its status and reads nothing of the refusal's
// body, which REFUSAL_BODY_HALF cannot see. It reads the whole test: one `code`, `message` or `error` anywhere in it lets
// every status in it through, and so do the `candidates` of a Duplicate Candidate warning, whose body holds no code. A test
// made by it.each goes unseen.
const REFUSAL_BODY_READ = '/^(code|message|error|candidates)$/';
const REFUSAL_STATUS_ALONE = {
  selector: `CallExpression[callee.name=/^(it|test)$/] > :function > BlockStatement:not(:has(Property[key.name=${REFUSAL_BODY_READ}])):not(:has(MemberExpression[property.name=${REFUSAL_BODY_READ}])) CallExpression[callee.property.name=/^(toBe|toEqual)$/][callee.object.callee.name='expect']:has(Identifier[name='statusCode']):has(Literal[value>=400][value<500])`,
  message: "Assert the refusal's code and message beside its status: a status alone stays green when another rule or the error handler answers it (CODING_STANDARDS.md, #342 retro).",
};

// #396 retro item 4 (decision 8186613843): `expect((await <request>).statusCode).toBe(4xx)` keeps no answer, so nothing can
// read its body. REFUSAL_STATUS_ALONE let the 401 of #396's Count Sheet through, as the test read the body of its 403.
const REFUSAL_ANSWER_DROPPED = {
  selector:
    "CallExpression[callee.property.name=/^(toBe|toEqual)$/]:has(> Literal.arguments[value>=400][value<500]) > MemberExpression.callee > CallExpression.object[callee.name='expect'] > MemberExpression.arguments:first-child[property.name='statusCode'][object.type='AwaitExpression']",
  message: "Keep the refusal's answer and assert its code and message beside its status: a status alone stays green when another rule or the error handler answers it (CODING_STANDARDS.md, #396 retro).",
};

// #370 retro item 2 (decision 8089819825): a test that asserts a refusal's `problems` and no status. The `code` and
// `message` of a problem let it through both rules above, while the refusal's own go unread: three tests of #370 passed
// them so in review S1. #371 retro item 1 (decision 8096644452): nor one that asserts the status and no body of its own,
// `expect(<res>.json())`: three order tests of #371 passed so in review S1. One such body lets the whole test through, so
// the review still checks each refusal in it. A test made by it.each goes unseen.
const REFUSAL_PROBLEMS_ALONE = {
  selector:
    "CallExpression[callee.name=/^(it|test)$/] > :function > BlockStatement:matches(:not(:has(Identifier[name='statusCode'])), :not(:has(CallExpression[callee.name='expect'] > CallExpression.arguments[callee.property.name='json']))) CallExpression[callee.name='expect'] > MemberExpression.arguments[property.name='problems']:has(CallExpression[callee.property.name='json'])",
  message:
    "Assert the refusal's status, and expect(<res>.json()) with its code and message, beside its problems: another refusal may answer the same problems (CODING_STANDARDS.md, #370 and #371 retros).",
};

// #371 retro item 1 (decision 8096644452): a cap case built of one entry many times, which a rule on repeats may refuse too
// (#371's review S2: 201 copies of one Return Line). #398 retro item 4 (decision 8206692002): Array(n).fill(…) makes
// copies too, and #398's cap case passed so. One inside a matcher, as .toEqual(Array(8).fill(201)), is an expected value.
const CAP_OF_COPIES = {
  selector:
    "CallExpression[callee.object.name='Array'][callee.property.name='from'] > ArrowFunctionExpression.arguments[params.length=0][body.type=/^(Identifier|Literal)$/], " +
    "CallExpression[callee.property.name='fill'][callee.object.callee.name='Array']:not(CallExpression[callee.property.name=/^to[A-Z]/] *)",
  message: 'Make each entry over the cap distinct, such as () => ({ ...line, id: crypto.randomUUID() }): a rule on repeats may refuse copies (CODING_STANDARDS.md, #371 retro).',
};

// Integration files from before REFUSAL_STATUS_ALONE (#342 retro).
const REFUSAL_STATUS_ALONE_EXEMPT = [
  'apps/api/tests/integration/acquisition.routes.test.ts',
  'apps/api/tests/integration/asset-verification.test.ts',
  'apps/api/tests/integration/asset.routes.test.ts',
  'apps/api/tests/integration/assignment-conflict.test.ts',
  'apps/api/tests/integration/assignment-correction.test.ts',
  'apps/api/tests/integration/authorization.test.ts',
  'apps/api/tests/integration/bulk-reassignment.test.ts',
  'apps/api/tests/integration/catalog-list-maintenance.test.ts',
  'apps/api/tests/integration/catalog-list.test.ts',
  'apps/api/tests/integration/compatible-stock-material.test.ts',
  'apps/api/tests/integration/due-date-extension.test.ts',
  'apps/api/tests/integration/evidence.routes.test.ts',
  'apps/api/tests/integration/initial-assignment.test.ts',
  'apps/api/tests/integration/loan-asset-list.test.ts',
  'apps/api/tests/integration/loan-conflict.test.ts',
  'apps/api/tests/integration/loan-correction.test.ts',
  'apps/api/tests/integration/loan-list.test.ts',
  'apps/api/tests/integration/loan-return.test.ts',
  'apps/api/tests/integration/loan.test.ts',
  'apps/api/tests/integration/material-issue-void-order.test.ts',
  'apps/api/tests/integration/material-receipt-void-order.test.ts',
  'apps/api/tests/integration/material-receipt-void.test.ts',
  'apps/api/tests/integration/material-receipt.test.ts',
  'apps/api/tests/integration/material-request-cancel.test.ts',
  'apps/api/tests/integration/material-request-decision.test.ts',
  'apps/api/tests/integration/material-request.test.ts',
  'apps/api/tests/integration/material-return-order.test.ts',
  'apps/api/tests/integration/material-return-void-order.test.ts',
  'apps/api/tests/integration/material-return-without-request-order.test.ts',
  'apps/api/tests/integration/not-returned.test.ts',
  'apps/api/tests/integration/opening-balance-adjustment-holder-order.test.ts',
  'apps/api/tests/integration/opening-balance-correction-order.test.ts',
  'apps/api/tests/integration/opening-balance-correction.test.ts',
  'apps/api/tests/integration/opening-balance-replacement-holder-order.test.ts',
  'apps/api/tests/integration/opening-balance-return-holder.test.ts',
  'apps/api/tests/integration/opening-balance.test.ts',
  'apps/api/tests/integration/reassignment-from-verification.test.ts',
  'apps/api/tests/integration/reassignment.test.ts',
  'apps/api/tests/integration/reference-context.test.ts',
  'apps/api/tests/integration/repair-asset-list.test.ts',
  'apps/api/tests/integration/repair-conflict.test.ts',
  'apps/api/tests/integration/repair-correction.test.ts',
  'apps/api/tests/integration/repair-list.test.ts',
  'apps/api/tests/integration/repair-outcome.test.ts',
  'apps/api/tests/integration/repair-source-verification.test.ts',
  'apps/api/tests/integration/repair-source.test.ts',
  'apps/api/tests/integration/repair.test.ts',
  'apps/api/tests/integration/replacement-order.test.ts',
  'apps/api/tests/integration/replacement-read.test.ts',
  'apps/api/tests/integration/requestable-material-inactive.test.ts',
  'apps/api/tests/integration/requestable-material-rename-details.test.ts',
  'apps/api/tests/integration/requestable-material.test.ts',
  'apps/api/tests/integration/retirement-conflict.test.ts',
  'apps/api/tests/integration/retirement-correction.test.ts',
  'apps/api/tests/integration/retirement-guards.test.ts',
  'apps/api/tests/integration/retirement.test.ts',
  'apps/api/tests/integration/source-party-type-lists.test.ts',
  'apps/api/tests/integration/stock-adjustment-order.test.ts',
  'apps/api/tests/integration/stock-material-brand-category.test.ts',
  'apps/api/tests/integration/stock-material-duplicate-correction.test.ts',
  'apps/api/tests/integration/stock-material-inactive.test.ts',
  'apps/api/tests/integration/stock-material-units.test.ts',
  'apps/api/tests/integration/stock-material.test.ts',
  'apps/api/tests/integration/stock-movements.test.ts',
  'apps/api/tests/integration/unit-list.test.ts',
  'apps/api/tests/integration/verification-correction.test.ts',
  'apps/api/tests/integration/verification-discrepancy.test.ts',
  'apps/api/tests/integration/verification-late-addition.test.ts',
  'apps/api/tests/integration/verification-round-lifecycle.test.ts',
  'apps/api/tests/integration/verification-round.test.ts',
];

// Integration files from before REFUSAL_BODY_HALF (#206 retro).
const REFUSAL_BODY_HALF_EXEMPT = [
  'apps/api/tests/integration/asset-verification.test.ts',
  'apps/api/tests/integration/assignment-conflict.test.ts',
  'apps/api/tests/integration/assignment-correction.test.ts',
  'apps/api/tests/integration/bulk-reassignment.test.ts',
  'apps/api/tests/integration/catalog-list-maintenance.test.ts',
  'apps/api/tests/integration/catalog-list.test.ts',
  'apps/api/tests/integration/compatible-stock-material.test.ts',
  'apps/api/tests/integration/due-date-extension.test.ts',
  'apps/api/tests/integration/initial-assignment.test.ts',
  'apps/api/tests/integration/loan-conflict.test.ts',
  'apps/api/tests/integration/loan-correction.test.ts',
  'apps/api/tests/integration/loan-list.test.ts',
  'apps/api/tests/integration/loan-return.test.ts',
  'apps/api/tests/integration/loan.test.ts',
  'apps/api/tests/integration/not-returned.test.ts',
  'apps/api/tests/integration/reassignment-from-verification.test.ts',
  'apps/api/tests/integration/reassignment.test.ts',
  'apps/api/tests/integration/reference-context.test.ts',
  'apps/api/tests/integration/reference-migration.test.ts',
  'apps/api/tests/integration/repair-conflict.test.ts',
  'apps/api/tests/integration/repair-correction.test.ts',
  'apps/api/tests/integration/repair-list.test.ts',
  'apps/api/tests/integration/repair-outcome.test.ts',
  'apps/api/tests/integration/repair-source.test.ts',
  'apps/api/tests/integration/repair-source-verification.test.ts',
  'apps/api/tests/integration/repair.test.ts',
  'apps/api/tests/integration/requestable-material.test.ts',
  'apps/api/tests/integration/retirement-conflict.test.ts',
  'apps/api/tests/integration/retirement-correction.test.ts',
  'apps/api/tests/integration/retirement-guards.test.ts',
  'apps/api/tests/integration/retirement.test.ts',
  'apps/api/tests/integration/retirement-verification.test.ts',
  'apps/api/tests/integration/stock-material-brand-category.test.ts',
  'apps/api/tests/integration/stock-material-duplicate-correction.test.ts',
  'apps/api/tests/integration/stock-material-inactive.test.ts',
  'apps/api/tests/integration/stock-material-minimum-stock.test.ts',
  'apps/api/tests/integration/stock-material.test.ts',
  'apps/api/tests/integration/stock-material-units.test.ts',
  'apps/api/tests/integration/transaction.test.ts',
  'apps/api/tests/integration/unit-list.test.ts',
  'apps/api/tests/integration/verification-correction.test.ts',
  'apps/api/tests/integration/verification-discrepancy.test.ts',
  'apps/api/tests/integration/verification-late-addition.test.ts',
  'apps/api/tests/integration/verification-round-lifecycle.test.ts',
  'apps/api/tests/integration/verification-round.test.ts',
];

// Integration files from before REFUSAL_ANSWER_DROPPED (#396 retro).
const REFUSAL_ANSWER_DROPPED_EXEMPT = [
  'apps/api/tests/integration/asset-verification.test.ts',
  'apps/api/tests/integration/assignment-conflict.test.ts',
  'apps/api/tests/integration/assignment-correction.test.ts',
  'apps/api/tests/integration/bulk-reassignment.test.ts',
  'apps/api/tests/integration/catalog-list-maintenance.test.ts',
  'apps/api/tests/integration/catalog-list.test.ts',
  'apps/api/tests/integration/compatible-stock-material.test.ts',
  'apps/api/tests/integration/due-date-extension.test.ts',
  'apps/api/tests/integration/initial-assignment.test.ts',
  'apps/api/tests/integration/loan-asset-list.test.ts',
  'apps/api/tests/integration/loan-conflict.test.ts',
  'apps/api/tests/integration/loan-correction.test.ts',
  'apps/api/tests/integration/loan-list.test.ts',
  'apps/api/tests/integration/loan-return.test.ts',
  'apps/api/tests/integration/loan.test.ts',
  'apps/api/tests/integration/material-issue-void-order.test.ts',
  'apps/api/tests/integration/material-receipt-correction.test.ts',
  'apps/api/tests/integration/material-receipt-void.test.ts',
  'apps/api/tests/integration/material-receipt.test.ts',
  'apps/api/tests/integration/material-request.test.ts',
  'apps/api/tests/integration/material-return-without-request-order.test.ts',
  'apps/api/tests/integration/negative-running-balance.test.ts',
  'apps/api/tests/integration/not-returned.test.ts',
  'apps/api/tests/integration/opening-balance-adjustment-holder-order.test.ts',
  'apps/api/tests/integration/opening-balance-correction.test.ts',
  'apps/api/tests/integration/opening-balance-replacement-holder-order.test.ts',
  'apps/api/tests/integration/opening-balance.test.ts',
  'apps/api/tests/integration/reassignment-from-verification.test.ts',
  'apps/api/tests/integration/reassignment.test.ts',
  'apps/api/tests/integration/reference-context.test.ts',
  'apps/api/tests/integration/repair-asset-list.test.ts',
  'apps/api/tests/integration/repair-conflict.test.ts',
  'apps/api/tests/integration/repair-correction.test.ts',
  'apps/api/tests/integration/repair-list.test.ts',
  'apps/api/tests/integration/repair-outcome.test.ts',
  'apps/api/tests/integration/repair-source-verification.test.ts',
  'apps/api/tests/integration/repair.test.ts',
  'apps/api/tests/integration/requestable-material-inactive.test.ts',
  'apps/api/tests/integration/requestable-material-rename-details.test.ts',
  'apps/api/tests/integration/requestable-material.test.ts',
  'apps/api/tests/integration/retirement-conflict.test.ts',
  'apps/api/tests/integration/retirement-correction.test.ts',
  'apps/api/tests/integration/retirement.test.ts',
  'apps/api/tests/integration/source-party-type-lists.test.ts',
  'apps/api/tests/integration/stock-adjustment-order.test.ts',
  'apps/api/tests/integration/stock-material-brand-category.test.ts',
  'apps/api/tests/integration/stock-material-duplicate-correction.test.ts',
  'apps/api/tests/integration/stock-material-inactive.test.ts',
  'apps/api/tests/integration/stock-material-units.test.ts',
  'apps/api/tests/integration/stock-material.test.ts',
  'apps/api/tests/integration/unit-list.test.ts',
  'apps/api/tests/integration/verification-correction.test.ts',
  'apps/api/tests/integration/verification-discrepancy.test.ts',
  'apps/api/tests/integration/verification-late-addition.test.ts',
  'apps/api/tests/integration/verification-round-lifecycle.test.ts',
  'apps/api/tests/integration/verification-round.test.ts',
];

// A later block replaces no-restricted-syntax whole, so the blocks on the integration files share these.
const integrationRule = (...guards) => ({
  'no-restricted-syntax': ['error', AFTER_ALL_TIMEOUT, REFUSAL_LOOP_NAMES_NO_RULE, REFUSAL_MESSAGE_ANY, REFUSAL_MESSAGE_ONE_WORD, REFUSAL_PROBLEMS_ALONE, CAP_OF_COPIES, ABSENCE_OF_A_NUMBER, ...guards],
});

// The rules that came after some integration files, each with those files: a ticket that touches one takes it off the list.
const LATER_RULES = [
  { guards: REFUSAL_BODY_HALF, exempt: REFUSAL_BODY_HALF_EXEMPT },
  { guards: [REFUSAL_STATUS_ALONE], exempt: REFUSAL_STATUS_ALONE_EXEMPT },
  { guards: [REFUSAL_ANSWER_DROPPED], exempt: REFUSAL_ANSWER_DROPPED_EXEMPT },
];

// One block for each set of those rules, none and all included, on the files that no rule of the set exempts. The last
// block that takes a file decides its rules, and a set comes after each set it holds, so a file gets every rule that does
// not exempt it.
const laterRuleBlocks = LATER_RULES.reduce((sets, rule) => [...sets, ...sets.map((set) => [...set, rule])], [[]]).map((set) => ({
  files: ['apps/api/tests/integration/**/*.ts'],
  ignores: set.flatMap(({ exempt }) => exempt),
  rules: integrationRule(...set.flatMap(({ guards }) => guards)),
}));

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/coverage/**',
      '**/test-results/**',
      '**/playwright-report/**',
      '**/.tmp*/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['**/*.ts', '**/*.tsx'],
    rules: {
      'no-empty': ['error', { allowEmptyCatch: true }],
      // #371 retro item 2 (decision 8096644452): the Edit tool drops a space its new text ends with, which left four
      // `x =await` and `f(a,{` in #371. ESLint 9 has these three deprecated: a major upgrade may drop them.
      'comma-spacing': 'error',
      'keyword-spacing': 'error',
      'space-infix-ops': 'error',
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/ban-ts-comment': 'off',
      '@typescript-eslint/no-unused-vars': [
        'warn',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_',
          ignoreRestSiblings: true,
        },
      ],
    },
  },
  {
    // A FastifyReply is thenable: awaiting a Promise<FastifyReply> waits until the reply is sent and
    // yields undefined, so a helper that hands one back lets its route run on after a 403 (#51).
    files: ['apps/api/src/**/*.ts'],
    rules: apiSyntaxRule(...API_GUARDS),
  },
  {
    // The one source of the name comparison.
    files: ['apps/api/src/services/compared-name.ts'],
    rules: { 'no-restricted-syntax': ['error', NO_PROMISED_REPLY, ...API_GUARDS] },
  },
  {
    files: ['apps/api/src/services/loan*.ts'],
    rules: apiRuleOwning(READS_LOAN_TABLES),
  },
  {
    files: ['apps/api/src/services/loan.service.ts'],
    rules: apiRuleOwning(WRITES_TO_LOAN_TABLES, READS_LOAN_TABLES),
  },
  {
    files: ['apps/api/src/services/assignment.service.ts'],
    rules: apiRuleOwning(WRITES_TO_ASSIGNMENT_CHANGES),
  },
  {
    files: ['apps/api/src/services/repair*.ts'],
    rules: apiRuleOwning(READS_REPAIR_TABLES),
  },
  {
    files: ['apps/api/src/services/repair.service.ts'],
    rules: apiRuleOwning(WRITES_TO_REPAIR_TABLES, READS_REPAIR_TABLES),
  },
  {
    files: ['apps/api/src/services/retirement*.ts'],
    rules: apiRuleOwning(READS_RETIREMENT_TABLES),
  },
  {
    files: ['apps/api/src/services/retirement.service.ts'],
    rules: apiRuleOwning(WRITES_TO_RETIREMENT_TABLES, READS_RETIREMENT_TABLES),
  },
  {
    files: ['apps/api/src/services/stock-material*.ts'],
    rules: apiRuleOwning(READS_STOCK_MATERIAL_TABLES),
  },
  {
    files: ['apps/api/src/services/stock-material.service.ts'],
    rules: apiRuleOwning(WRITES_TO_STOCK_MATERIAL_TABLES, READS_STOCK_MATERIAL_TABLES),
  },
  {
    files: ['apps/api/src/services/catalog-list*.ts'],
    rules: apiRuleOwning(READS_CATALOG_LIST_TABLES, NAMES_CATALOG_LIST_TABLE),
  },
  {
    files: ['apps/api/src/services/catalog-list.service.ts'],
    rules: apiRuleOwning(WRITES_TO_CATALOG_LIST_TABLES, READS_CATALOG_LIST_TABLES, NAMES_CATALOG_LIST_TABLE),
  },
  {
    files: ['apps/api/src/services/opening-balance*.ts'],
    rules: apiRuleOwning(READS_OPENING_BALANCE_TABLES),
  },
  {
    files: ['apps/api/src/services/opening-balance.service.ts'],
    rules: apiRuleOwning(WRITES_TO_OPENING_BALANCE_TABLES, READS_OPENING_BALANCE_TABLES),
  },
  {
    files: ['apps/api/src/services/material-receipt*.ts'],
    rules: apiRuleOwning(READS_MATERIAL_RECEIPT_TABLES),
  },
  {
    files: ['apps/api/src/services/material-receipt.service.ts'],
    rules: apiRuleOwning(WRITES_TO_MATERIAL_RECEIPT_TABLES, READS_MATERIAL_RECEIPT_TABLES),
  },
  {
    files: ['apps/api/src/services/stock-movements.ts', 'apps/api/src/services/current-stock.ts'],
    rules: apiRuleOwning(READS_STOCK_MOVEMENTS),
  },
  {
    files: ['apps/api/src/services/stock-movements.ts'],
    rules: apiRuleOwning(WRITES_TO_STOCK_MOVEMENTS, READS_STOCK_MOVEMENTS),
  },
  {
    files: ['apps/api/src/services/material-request*.ts'],
    rules: apiRuleOwning(READS_DECISIONS),
  },
  {
    files: ['apps/api/src/services/material-request-decision.service.ts'],
    rules: apiRuleOwning(WRITES_TO_DECISIONS, READS_DECISIONS),
  },
  {
    files: ['apps/api/src/services/material-issue*.ts'],
    rules: apiRuleOwning(READS_MATERIAL_ISSUE_TABLES),
  },
  {
    files: ['apps/api/src/services/material-issue.service.ts'],
    rules: apiRuleOwning(WRITES_TO_MATERIAL_ISSUE_TABLES, READS_MATERIAL_ISSUE_TABLES),
  },
  {
    files: ['apps/api/src/services/material-return*.ts'],
    rules: apiRuleOwning(READS_MATERIAL_RETURN_TABLES),
  },
  {
    files: ['apps/api/src/services/material-return.service.ts'],
    rules: apiRuleOwning(WRITES_TO_MATERIAL_RETURN_TABLES, READS_MATERIAL_RETURN_TABLES),
  },
  {
    // F013-T5 (#337): the Replacement module, which owns 0038's Replacement tables.
    files: ['apps/api/src/services/replacement*.ts'],
    rules: apiRuleOwning(READS_REPLACEMENT_TABLES),
  },
  {
    files: ['apps/api/src/services/replacement.service.ts'],
    rules: apiRuleOwning(WRITES_TO_REPLACEMENT_TABLES, READS_REPLACEMENT_TABLES),
  },
  {
    // F013-T8 (#340): the Stock Adjustment module, which owns 0038's Stock Adjustment tables.
    files: ['apps/api/src/services/stock-adjustment*.ts'],
    rules: apiRuleOwning(READS_STOCK_ADJUSTMENT_TABLES),
  },
  {
    files: ['apps/api/src/services/stock-adjustment.service.ts'],
    rules: apiRuleOwning(WRITES_TO_STOCK_ADJUSTMENT_TABLES, READS_STOCK_ADJUSTMENT_TABLES),
  },
  {
    // F014-T1 (#393): the Stocktake module, which owns 0039's Stocktake tables.
    files: ['apps/api/src/services/stocktake*.ts'],
    rules: apiRuleOwning(READS_STOCKTAKE_TABLES),
  },
  {
    files: ['apps/api/src/services/stocktake-round.service.ts', 'apps/api/src/services/stocktake-count.service.ts'],
    rules: apiRuleOwning(WRITES_TO_STOCKTAKE_TABLES, READS_STOCKTAKE_TABLES),
  },
  {
    // The modules that wrote is_current before the #276 retro: its writes, the page's list of every pair, the
    // offered and Request Unit reads, and the one source itself.
    files: [
      'apps/api/src/services/requestable-material.service.ts',
      'apps/api/src/services/requestable-material-read.service.ts',
      'apps/api/src/services/requestable-material-offered.ts',
      'apps/api/src/services/requestable-material-request-units.ts',
      'apps/api/src/services/requestable-material-for-decision.ts',
    ],
    rules: apiRuleOwning(OWN_CURRENT_COMPATIBLE),
  },
  {
    // #76: data kept across a key change shows one query's values under another's.
    files: ['apps/web/src/**/*.ts', 'apps/web/src/**/*.tsx'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: "Property[key.name='placeholderData'] > :matches(ArrowFunctionExpression[params.length=1], Identifier[name='keepPreviousData'])",
          message: 'Keep placeholder data only after comparing previousQuery: these values may belong to another key (#76).',
        },
        {
          // #237 retro: a form loads its query's data into its fields while its version is null, so a version cleared
          // before the refetch loads back the data it already holds, and the refetch that lands after it loads nothing.
          selector: "ExpressionStatement[expression.callee.name=/^set\\w*Version$/] ~ :has(CallExpression[callee.property.name='refetch'])",
          message: 'Clear the version once the refetch has succeeded: cleared before it, the form reloads the data it holds (#237 retro).',
        },
        {
          // #335 retro: a failed read again keeps the query's last data, so a grant read from it alone stays true beside
          // the 403 (the summary of /material-returns/new stayed open, 5788123).
          selector:
            "MemberExpression[property.name=/^can_/][object.type='MemberExpression'][object.property.name='data']:not(LogicalExpression[operator='&&']:has(MemberExpression[property.name='isSuccess'], UnaryExpression[operator='!'] > MemberExpression[property.name='isError']) *)",
          message: "Read a grant as `query.isSuccess && query.data.can_…`: a failed read again keeps the last data, and the grant with it (#335 retro).",
        },
      ],
    },
  },
  {
    // #66 and the guards after it: see E2E_GUARDS.
    files: ['apps/web/tests/e2e/**/*.ts'],
    rules: { 'no-restricted-syntax': ['error', ...E2E_GUARDS, E2E_BUSINESS_INSERT] },
  },
  {
    // asset.spec.ts makes its Assets by SQL from before E2E_BUSINESS_INSERT (#210 retro); a ticket that touches those
    // fixtures moves them to the services and drops this block.
    files: ['apps/web/tests/e2e/asset.spec.ts'],
    rules: { 'no-restricted-syntax': ['error', ...E2E_GUARDS] },
  },
  ...laterRuleBlocks,
  {
    // The helpers that set tests up, which hold no test of their own.
    files: ['apps/api/tests/integration/support/**/*.ts'],
    rules: integrationRule(...REFUSAL_BODY_HALF, HELPER_STATUS_WITHOUT_BODY),
  },
  {
    // #368 retro: a test database that is not ready is removed before its hook times out, only when it comes from here.
    files: ['apps/api/tests/**/*.ts'],
    ignores: ['apps/api/tests/integration/support/test-database.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          name: '@testcontainers/postgresql',
          message: 'Import PostgreSqlContainer from tests/integration/support/test-database.ts, which sets its startup timeout (#368 retro).',
        },
      ],
    },
  },
  {
    files: ['**/tests/**','**/tests/**/*', '**/*.test.ts', '**/*.spec.ts'],
    rules: {
      'prefer-const': 'off',
      '@typescript-eslint/no-unused-vars': 'off',
      '@typescript-eslint/no-non-null-asserted-optional-chain': 'off',
    },
  }
);
