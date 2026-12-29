import React from 'react';
import { Link } from 'react-router';
import { STOCK_MOVEMENT_SOURCES, type StockMovementSource } from './stockMovementFacts';

/** The record behind a Stock Movement by its number, linked to its page when the reader is given its id. */
export const StockMovementSourceLink: React.FC<{ source: StockMovementSource }> = ({ source: { kind, id, number } }) => {
  const { path, numberLabel } = STOCK_MOVEMENT_SOURCES[kind];
  const text = `${numberLabel} ${number}`;
  return id === null ? (
    text
  ) : (
    <Link to={`${path}/${id}`} style={{ color: '#2563eb', textDecoration: 'underline' }}>
      {text}
    </Link>
  );
};
