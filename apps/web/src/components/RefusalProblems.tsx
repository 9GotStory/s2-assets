import React from 'react';
import { InEffectHolderLink } from './InEffectHolderLink';
import { refusalText, type RefusalNames, type RefusalProblem } from './refusalText';

/** #369: one reason a write was refused, in Thai, with the record that holds a Stock Material linked. */
export const RefusalReasonLine: React.FC<{ problem: RefusalProblem; names: RefusalNames }> = ({ problem, names }) => (
  <>
    {refusalText(problem, names)}
    <InEffectHolderLink problem={problem} />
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

/**
 * #367: every reason a write was refused, in Thai: what a form's `refusedList` shows for the refusal `body`, or null when
 * it carries no problems. `heading` says what to do about them.
 */
export const refusalProblems = (body: { problems?: RefusalProblem[] } | null, names: RefusalNames, heading: string, testId: string): React.ReactNode =>
  Array.isArray(body?.problems) ? (
    <>
      <p style={{ margin: '0 0 0.5rem 0' }}>{heading}</p>
      <ul data-testid={testId} style={{ margin: 0, paddingLeft: '1.25rem' }}>
        <RefusalItems problems={body.problems} names={names} />
      </ul>
    </>
  ) : null;
