/**
 * RFC 9457 Problem Details error model matching the Portloom wire contract.
 */

export const PROBLEM_BASE_URI = "https://portloom.dev/problems/";

export interface FieldError {
  field: string;
  message: string;
}

export interface ProblemPayload {
  type: string;
  title: string;
  status: number;
  detail: string;
  errorCode?: string;
  fieldErrors?: FieldError[];
  [key: string]: unknown;
}

export class ProblemError extends Error {
  public readonly status: number;
  public readonly title: string;
  public readonly errorCode: string;
  public readonly metadata: Record<string, unknown>;
  public readonly violations: FieldError[];

  public constructor(params: {
    status: number;
    title: string;
    errorCode: string;
    detail: string;
    metadata?: Record<string, unknown>;
    violations?: FieldError[];
    cause?: unknown;
  }) {
    super(params.detail, params.cause !== undefined ? { cause: params.cause } : undefined);
    this.name = "ProblemError";
    this.status = params.status;
    this.title = params.title;
    this.errorCode = params.errorCode;
    this.metadata = params.metadata ?? {};
    this.violations = params.violations ?? [];
  }
}

export function createValidationError(entity: string, ...violations: FieldError[]): ProblemError {
  let detail = `${entity} failed domain validation`;
  const first = violations[0];
  if (violations.length === 1 && first) {
    detail = `${entity}.${first.field} ${first.message}`;
  } else if (violations.length > 1 && first) {
    detail = `${entity} failed validation (${violations.length} violations; first: ${first.field} ${first.message})`;
  }
  return new ProblemError({
    status: 400,
    title: "Domain Validation Failed",
    errorCode: "DOMAIN_VALIDATION_FAILED",
    detail,
    metadata: { entity, violations },
    violations,
  });
}

export function createFieldValidationError(
  entity: string,
  field: string,
  message: string,
): ProblemError {
  return createValidationError(entity, { field, message });
}

export function createInvalidStateError(
  aggregate: string,
  transition: string,
  currentState: string,
  allowedStates: string[] | null,
): ProblemError {
  const allowed = allowedStates ?? [];
  return new ProblemError({
    status: 409,
    title: "Invalid State Transition",
    errorCode: "INVALID_STATE_TRANSITION",
    detail: `Transition '${transition}' on ${aggregate} is not allowed from state '${currentState}' (allowed: [${allowed.join(" ")}])`,
    metadata: {
      aggregate,
      transition,
      currentState,
      allowedStates: allowed,
    },
  });
}

export function createOptimisticLockError(
  aggregate: string,
  aggregateId: string,
  expectedVersion: number,
  actualVersion: number,
): ProblemError {
  return new ProblemError({
    status: 409,
    title: "Optimistic Lock Conflict",
    errorCode: "OPTIMISTIC_LOCK_CONFLICT",
    detail: `Concurrent modification detected on ${aggregate} '${aggregateId}': expected version ${expectedVersion} but found ${actualVersion}`,
    metadata: {
      aggregate,
      aggregateId,
      expectedVersion,
      actualVersion,
    },
  });
}

export function createNotFoundError(resourceType: string, resourceId: string): ProblemError {
  return new ProblemError({
    status: 404,
    title: "Resource Not Found",
    errorCode: "RESOURCE_NOT_FOUND",
    detail: `${resourceType} with id '${resourceId}' was not found`,
    metadata: {
      resourceType,
      resourceId,
    },
  });
}

export function createUnauthorizedError(detail: string): ProblemError {
  return new ProblemError({
    status: 401,
    title: "Unauthorized",
    errorCode: "AUTHENTICATION_REQUIRED",
    detail,
  });
}

export function createForbiddenError(requiredScope: string, operationId: string): ProblemError {
  return new ProblemError({
    status: 403,
    title: "Forbidden",
    errorCode: "INSUFFICIENT_SCOPE",
    detail: `Operation '${operationId}' requires scope '${requiredScope}'`,
    metadata: {
      requiredScope,
      operationId,
    },
  });
}

export function createTenantClaimRequiredError(sliceName: string): ProblemError {
  return new ProblemError({
    status: 403,
    title: "Tenant Claim Required",
    errorCode: "TENANT_CLAIM_REQUIRED",
    detail: `Verified actor must carry a non-empty 'tenantId' claim to access slice '${sliceName}'`,
  });
}

export function createPayloadTooLargeError(maxBytes: number): ProblemError {
  return new ProblemError({
    status: 413,
    title: "Payload Too Large",
    errorCode: "PAYLOAD_TOO_LARGE",
    detail: `Request body exceeds maximum allowed size of ${maxBytes} bytes.`,
  });
}

export function createUpstreamError(
  upstream: string,
  statusCode: number,
  retryable: boolean,
  detail: string,
  cause?: unknown,
): ProblemError {
  return new ProblemError({
    status: 503,
    title: "Upstream Unavailable",
    errorCode: "UPSTREAM_UNAVAILABLE",
    detail: `Upstream '${upstream}' unavailable: ${detail}`,
    metadata: {
      upstream,
      statusCode,
      retryable,
    },
    cause,
  });
}

export function createDomainError(
  errorCode: string,
  detail: string,
  metadata: Record<string, unknown> = {},
): ProblemError {
  return new ProblemError({
    status: 422,
    title: "Domain Error",
    errorCode,
    detail,
    metadata,
  });
}

export function isErrorCode(err: unknown, code: string): boolean {
  return err instanceof ProblemError && err.errorCode === code;
}

export function toProblemPayload(err: unknown): { status: number; body: ProblemPayload } {
  if (err instanceof ProblemError) {
    const slug = err.errorCode.toLowerCase().replaceAll("_", "-");
    let detail = err.message || err.errorCode;
    if (err.status >= 500 && err.errorCode === "INTERNAL_ERROR") {
      if (detail !== "An unexpected internal error occurred.") {
        console.error("portloom internal error:", detail);
      }
      detail = "An unexpected internal error occurred.";
    }
    const body: ProblemPayload = {
      type: `${PROBLEM_BASE_URI}${slug}`,
      title: err.title,
      status: err.status,
      detail,
      errorCode: err.errorCode,
      ...err.metadata,
    };
    if (err.violations.length > 0) {
      body.fieldErrors = err.violations;
    }
    return { status: err.status, body };
  }
  console.error("portloom internal error:", err instanceof Error ? err.message : String(err));
  return {
    status: 500,
    body: {
      type: `${PROBLEM_BASE_URI}internal-error`,
      title: "Internal Server Error",
      status: 500,
      detail: "An unexpected internal error occurred.",
      errorCode: "INTERNAL_ERROR",
    },
  };
}

export function createProblemResponse(err: unknown): Response {
  const { status, body } = toProblemPayload(err);
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/problem+json" },
  });
}
