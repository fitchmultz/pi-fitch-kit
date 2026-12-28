export const DECIMAL_PRECISION = 40;
export const MAX_EXPRESSION_LENGTH = 4096;
export const CALCULATOR_DESCRIPTION = `Calculate arithmetic, scientific functions and statistics with ${DECIMAL_PRECISION}-significant-digit decimal precision. Returns a decimal string or a flat array of decimal strings.`;
export const CALCULATOR_EXPRESSION_DESCRIPTION =
	"Numeric expression: + - * / % ^ **, PI, E, roots, trig (including two-argument atan2), abs/ceil/floor/round, min/max/hypot (values or one array), n! or fac(x) (0–1000). Use sum([...]) for totals; mean/median/stdev/stdevs take one array (stdev is population, stdevs is sample). log/ln are natural; log2/log10 choose a base. Use expm1(x) for exp(x)-1 and log1p(x) for ln(1+x) when x is small. Trig uses radians; radians(degrees) and degrees(radians) convert angles. percent(rate, amount) gives rate% of amount. roundTo(value, places) rounds halves away from zero; use a flat array for multiple independent results.";
