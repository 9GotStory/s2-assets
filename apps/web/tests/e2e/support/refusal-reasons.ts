import type { RefusalReason as SentReason } from '../../../../api/src/services/refusal-reason.ts';
import type { RefusalReason as ShownReason } from '../../../src/components/refusalText.ts';

// #367: every reason the API can send has its Thai text in the web app, with the figures that text reads. Nothing runs
// here: this file is part of the web app's typecheck (`tsc -p tests/e2e`), which fails on the last line when a code is
// added to the API alone, or one of its figures is renamed or dropped.

// The reasons with one code each.
type EachCode<Reason extends { code: string }> = Reason extends unknown ? { [Code in Reason['code']]: Omit<Reason, 'code'> & { code: Code } }[Reason['code']] : never;

type HasText<Reason extends ShownReason> = Reason;

export type EverySentReasonHasText = HasText<EachCode<SentReason>>;
