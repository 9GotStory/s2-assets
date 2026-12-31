import { thaiDate } from './assignmentFacts';

// The facts of an Acquisition (การได้มา) the list and the register forms' choice show (#420). Any of them may be
// missing, but not all.
export interface AcquisitionFacts {
  id: string;
  acquisition_type: string | null;
  acquisition_date: string | null;
  total_amount: string | null;
  currency: string | null;
  source_reference: string | null;
  notes: string | null;
}

export interface AcquisitionListItem extends AcquisitionFacts {
  recorded_at: string;
  // How many Assets are linked to it; null when the viewer may not know.
  asset_count: number | null;
}

export interface AcquisitionList {
  items: AcquisitionListItem[];
  limit: number;
  offset: number;
  total_count: number;
  has_more: boolean;
}

// The longest search GET /acquisitions takes.
export const ACQUISITION_SEARCH_MAX_LENGTH = 500;
export const ACQUISITION_SEARCH_HINT = 'ค้นหาจากประเภท เอกสาร / สัญญาอ้างอิง หรือหมายเหตุ';

/** "125,000.50 THB": the total of the whole Acquisition, grouped by thousands, or null when not recorded. A total is saved with its currency. */
export const acquisitionTotal = ({ total_amount: total, currency }: AcquisitionFacts): string | null => {
  if (total === null) {
    return null;
  }
  const [whole, fraction] = total.split('.');
  return `${whole.replace(/\B(?=(\d{3})+$)/g, ',')}.${fraction} ${currency}`;
};

/** One line that tells an Acquisition from the others: every fact it has, the ones a search matches included. */
export const acquisitionLine = (acquisition: AcquisitionFacts): string => {
  const { acquisition_type: type, acquisition_date: date, source_reference: reference, notes } = acquisition;
  return [type, date === null ? null : thaiDate(date), reference, acquisitionTotal(acquisition), notes].filter((fact) => fact !== null).join(' · ');
};

// The Acquisition a register form was opened with is not there, or its address holds no id.
export const UNKNOWN_ACQUISITION_MESSAGE = 'ไม่พบการได้มาที่เลือกไว้ กรุณาเอาออกแล้วค้นหาใหม่';
