import React from 'react';
import { Link } from 'react-router';
import { InEffectHolderLink } from './InEffectHolderLink';
import { RETURN_MATERIAL_LABEL, returnNumberLine } from './materialReturnFacts';
import { refusalText, type RefusalNames, type RefusalProblem } from './refusalText';

/**
 * #369: one reason a write was refused, in Thai, with the record that holds a Stock Material linked, and each Material
 * Return it names (#370).
 */
export const RefusalReasonLine: React.FC<{ problem: RefusalProblem; names: RefusalNames }> = ({ problem, names }) => (
  <>
    {refusalText(problem, names)}
    <InEffectHolderLink problem={problem} />
    {(problem.held_by ?? problem.voided_material_returns ?? []).map(({ material_return_id: returnId, return_number: number }) => (
      <React.Fragment key={returnId}>
        {' '}
        <Link to={`/material-returns/${returnId}`} style={{ color: '#2563eb', textDecoration: 'underline' }}>
          {RETURN_MATERIAL_LABEL} {returnNumberLine(number)}
        </Link>
      </React.Fragment>
    ))}
  </>
);

/** #369: `problems` as the items of a list. */
export const RefusalItems: React.FC<{ problems: RefusalProblem[]; names: RefusalNames }> = ({ problems, names }) => (
  <>
    {problems.map((problem, index) => (
      <li key={index}>
        <RefusalReasonLine problem={problem} names={names} />
      </li>
    ))}
  </>
);

/** #369, #370: `problems` where they show on a line of a form, or above its lines; nothing when there are none. */
export const LineRefusals: React.FC<{ problems: RefusalProblem[] | undefined; names: RefusalNames; testId: string }> = ({ problems = [], names, testId }) =>
  problems.length === 0 ? null : (
    <div data-testid={testId}>
      {problems.map((problem, index) => (
        <p key={index} role="alert" style={{ fontSize: '0.8125rem', color: '#991b1b', margin: '0.25rem 0 0 0' }}>
          <RefusalReasonLine problem={problem} names={names} />
        </p>
      ))}
    </div>
  );

/** What to do about the reasons a confirm was refused: they are put right on the Draft's own form. */
export const CORRECT_DRAFT_REMEDY = 'กรุณาแก้ไขร่างตามรายการนี้';

/**
 * #367: every reason a write was refused, in Thai: what a form's `refusedList` shows for the refusal `body`, or null when
 * it carries no problems. Their heading says that `action` is not done and, as `remedy`, what to do about them (#383).
 */
export const refusalProblems = (
  body: { problems?: RefusalProblem[] } | null,
  names: RefusalNames,
  action: string,
  testId: string,
  remedy = 'กรุณาแก้ตามรายการนี้'
): React.ReactNode =>
  Array.isArray(body?.problems) ? (
    <>
      <p style={{ margin: '0 0 0.5rem 0' }}>
        ยัง{action}ไม่ได้ {remedy}
      </p>
      <ul data-testid={testId} style={{ margin: 0, paddingLeft: '1.25rem' }}>
        <RefusalItems problems={body.problems} names={names} />
      </ul>
    </>
  ) : null;
