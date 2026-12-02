import { cadValueHasUnit } from './valueExpressions';

const kLiteralValue = /^[+\-−]?\s*(?:\d+\s+\d+\s*\/\s*\d+|\d+[.,]?\d*|[.,]\d+)(?:e[+-]?\d+)?\s*([a-z]+|°|"|″)?$/i;

/**
 * Whether a stored expression is worth the ƒ marker: it uses a variable, a function or an operator.
 * A plain number with a unit, as `12 cm` typed in a cm design, is stored to keep its unit but is no formula.
 */
export function isFormulaExpression(expression: string): boolean {
  const literal = kLiteralValue.exec(expression.trim());
  if (!literal) return true;
  return literal[1] !== undefined && !cadValueHasUnit(literal[1]);
}
