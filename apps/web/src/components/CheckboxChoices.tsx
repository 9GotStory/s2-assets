import React from 'react';

export interface CheckboxChoicesProps {
  // Names each box: `${idPrefix}-${id}`.
  idPrefix: string;
  legend: string;
  choices: { id: string; label: string }[];
  chosen: string[];
  onChange: (chosen: string[]) => void;
}

/** The entries of one list that a Round to open covers, as boxes to tick; none ticked leaves it uncut (#125 Q3, #392 Q3). */
export const CheckboxChoices: React.FC<CheckboxChoicesProps> = ({ idPrefix, legend, choices, chosen, onChange }) => (
  <fieldset style={{ border: '1px solid #e5e7eb', borderRadius: '6px', padding: '0.5rem 0.75rem', margin: '0 0 0.75rem 0', minWidth: 0 }}>
    <legend style={{ fontSize: '0.875rem', fontWeight: 600, color: '#374151' }}>{legend}</legend>
    {choices.length === 0 ? (
      <span style={{ fontSize: '0.875rem', color: '#6b7280' }}>ไม่มีรายการ</span>
    ) : (
      <div style={{ maxHeight: '12rem', overflowY: 'auto', display: 'grid', gap: '0.25rem' }}>
        {choices.map(({ id, label }) => (
          <label key={id} style={{ fontSize: '0.875rem', color: '#111827', overflowWrap: 'anywhere' }}>
            <input
              type="checkbox"
              id={`${idPrefix}-${id}`}
              checked={chosen.includes(id)}
              onChange={(e) => onChange(e.target.checked ? [...chosen, id] : chosen.filter((other) => other !== id))}
            />{' '}
            {label}
          </label>
        ))}
      </div>
    )}
  </fieldset>
);
