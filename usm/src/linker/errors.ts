export type CompileErrorCode =
  | "INVALID_MODULE_HEADER"
  | "RULE_SELF_TEST_FAILED"
  | "UNKNOWN_RULE_REFERENCE"
  | "RULE_PARAM_MISMATCH"
  | "RULE_PARAM_TYPE_MISMATCH"
  | "NON_MONOTONIC_CONSTRAINT"
  | "UNKNOWN_CONTRACT_OR_OPERATION"
  | "UNKNOWN_VAR_PATH"
  | "OPERATOR_TYPE_MISMATCH"
  | "DERIVATION_CYCLE"
  | "UNKNOWN_STATE_TARGET"
  | "INVALID_TIMER_DURATION"
  | "UNREACHABLE_STATE"
  | "UNHANDLED_SURFACE_INTENT"
  | "TRAPPED_OVERLAY_DIALOG"
  | "HATEOAS_AFFORDANCE_MISMATCH"
  | "PORT_CONTRACT_MISMATCH"
  | "INVALID_DECISION_CELL"
  | "INCOMPLETE_DECISION_TABLE"
  | "UNREACHABLE_DECISION_ROW"
  | "DECISION_BRANCH_MISMATCH"
  | "UNKNOWN_MANIFEST_PROPERTY"
  | "MISSING_I18N_KEY"
  | "INVALID_EXPRESSION_SYNTAX";

export class SkeletonCompileError extends Error {
  constructor(
    public readonly code: CompileErrorCode,
    message: string,
    public readonly location?: string
  ) {
    super(location ? `[${code}] (${location}) ${message}` : `[${code}] ${message}`);
    this.name = "SkeletonCompileError";
  }
}
