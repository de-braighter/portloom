import type { ProblemDetail, ProblemDetailFieldError } from './types.js';

export class PortloomProblemError extends Error {
  readonly problem: ProblemDetail;
  readonly status: number;
  readonly errorCode?: string;
  readonly fieldErrors: Record<string, string[]>;

  constructor(problem: ProblemDetail) {
    const message = problem.detail ?? problem.title ?? `Request failed with status ${problem.status}`;
    super(message);
    this.name = 'PortloomProblemError';
    this.problem = problem;
    this.status = problem.status;
    this.errorCode = problem.errorCode;
    this.fieldErrors = bindProblemErrorsToFields(problem);
  }
}

export function normalizeFieldPointer(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('/')) {
    return trimmed
      .slice(1)
      .split('/')
      .map((seg, idx) => {
        const unescaped = seg.replace(/~1/g, '/').replace(/~0/g, '~');
        if (/^\d+$/.test(unescaped)) {
          return `[${unescaped}]`;
        }
        return idx === 0 ? unescaped : `.${unescaped}`;
      })
      .join('');
  }
  return trimmed;
}

function appendError(
  target: Record<string, string[]>,
  field: string,
  message: string,
): void {
  const key = normalizeFieldPointer(field);
  if (!key) {
    return;
  }
  const bucket = target[key] ?? [];
  if (!bucket.includes(message)) {
    bucket.push(message);
  }
  target[key] = bucket;
}

/**
 * Extracts normalized per-field validation messages from an RFC 9457 ProblemDetail payload.
 * Supports `fieldErrors` (record or array), `errors`, `violations`, and `invalidParams`.
 */
export function bindProblemErrorsToFields(
  problem: ProblemDetail | undefined,
): Record<string, string[]> {
  const result: Record<string, string[]> = {};
  if (!problem) {
    return result;
  }

  if (problem.fieldErrors) {
    if (Array.isArray(problem.fieldErrors)) {
      for (const item of problem.fieldErrors as ProblemDetailFieldError[]) {
        if (item?.field && item?.message) {
          appendError(result, item.field, item.message);
        }
      }
    } else if (typeof problem.fieldErrors === 'object') {
      for (const [field, value] of Object.entries(problem.fieldErrors)) {
        if (typeof value === 'string') {
          appendError(result, field, value);
        } else if (Array.isArray(value)) {
          for (const msg of value) {
            if (typeof msg === 'string') {
              appendError(result, field, msg);
            }
          }
        }
      }
    }
  }

  if (Array.isArray(problem.errors)) {
    for (const err of problem.errors) {
      const field = err.field ?? err.path ?? err.pointer ?? err.name;
      const message = err.message ?? err.detail ?? err.reason;
      if (field && message) {
        appendError(result, field, message);
      }
    }
  }

  if (Array.isArray(problem.violations)) {
    for (const v of problem.violations) {
      const field = v.field ?? v.propertyPath;
      if (field && v.message) {
        appendError(result, field, v.message);
      }
    }
  }

  if (Array.isArray(problem.invalidParams)) {
    for (const p of problem.invalidParams) {
      if (p.name && p.reason) {
        appendError(result, p.name, p.reason);
      }
    }
  }

  return result;
}

export function createProblemDetail(
  status: number,
  title: string,
  detail: string,
  extras?: Partial<ProblemDetail>,
): ProblemDetail {
  const code = extras?.errorCode;
  const slug = code ? code.toLowerCase().replace(/_/g, '-') : `http-${status}`;
  return {
    type: `https://portloom.dev/problems/${slug}`,
    title,
    status,
    detail,
    ...extras,
  };
}

export function parseProblemDetail(status: number, body: unknown, fallbackText?: string): ProblemDetail {
  if (typeof body === 'object' && body !== null && !Array.isArray(body)) {
    const obj = body as Record<string, unknown>;
    return {
      ...(obj as ProblemDetail),
      status: typeof obj.status === 'number' ? obj.status : status,
      title: typeof obj.title === 'string' ? obj.title : fallbackText ?? `HTTP ${status}`,
      detail: typeof obj.detail === 'string' ? obj.detail : typeof obj.message === 'string' ? obj.message : undefined,
    };
  }
  return createProblemDetail(status, fallbackText ?? `HTTP ${status}`, typeof body === 'string' ? body : fallbackText ?? 'Request failed');
}
