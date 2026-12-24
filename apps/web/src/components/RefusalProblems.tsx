import React from 'react';
import { InEffectHolderLink } from './InEffectHolderLink';
import { refusalText, type RefusalNames, type RefusalProblem } from './refusalText';

/**
 * #367: every reason a write was refused, in Thai, with the record that holds a Stock Material linked: what a form's
 * `refusedList` shows for the refusal `body`, or null when it carries no problems. `heading` says what to do about them.
 */
export const refusalProblems = (body: { problems?: RefusalProblem[] } | null, names: RefusalNames, heading: string, testId: string): React.ReactNode =>
  Array.isArray(body?.problems) ? (
    <>
      <p style={{ margin: '0 0 0.5rem 0' }}>{heading}</p>
      <ul data-testid={testId} style={{ margin: 0, paddingLeft: '1.25rem' }}>
        {body.problems.map((problem, index) => (
          <li key={index}>
            {refusalText(problem, names)}
            <InEffectHolderLink problem={problem as object} />
          </li>
        ))}
      </ul>
    </>
  ) : null;
