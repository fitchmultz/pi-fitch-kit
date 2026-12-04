// expr-eval-fork initializes both tables in Parser, but omits them from parser.d.ts.
export type { Parser } from "expr-eval-fork";

declare module "expr-eval-fork" {
	interface Parser {
		binaryOps: Record<string, (left: unknown, right: unknown) => unknown>;
		ternaryOps: Record<
			string,
			(condition: unknown, consequent: unknown, alternate: unknown) => unknown
		>;
	}
}
