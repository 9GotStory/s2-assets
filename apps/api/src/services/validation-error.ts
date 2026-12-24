import type { ValidationProblem } from './refusal-reason.ts';

// The validation failure the registry services raise; routes answer it with 400 VALIDATION_FAILED.
// This module imports types alone, so any service can use it without an import cycle.

export class ValidationError extends Error {
  statusCode: number;
  code: string;
  // #367: why, as a code, when a material form can cause it. Only a route that answers `problems` sends it.
  problem?: ValidationProblem;

  constructor(message: string, problem?: ValidationProblem) {
    super(message);
    this.name = 'ValidationError';
    this.statusCode = 400;
    this.code = 'VALIDATION_FAILED';
    this.problem = problem;
  }
}
