/**
 * Infrastructure error classes. A job whose failure carries one of these produced no product verdict: the worker reports
 * it `blocked` with `details.errorClass`, and the coordinator opens no incident and queues no repair for it.
 *
 * The list is closed and deliberately short. Only errors that are unambiguous from this codebase's own markers are
 * classified; everything else (assertion failures, product HTTP errors, non-zero test exits, timeouts of the system
 * under test, transport errors in the middle of a run) stays unclassified and is reported `failed` exactly as before.
 */
import {isErrorClass, type ErrorClass} from '../../../contracts/src/index.ts';

export {ERROR_CLASSES, isErrorClass, type ErrorClass} from '../../../contracts/src/index.ts';

/** Attach an explicit class to an error at the one place where its meaning is certain. Returns the same error. */
export function markErrorClass<T>(error: T, errorClass: ErrorClass): T {
  if (error && typeof error === 'object') {
    try {
      (error as any).errorClass = errorClass;
    } catch {}
    return error;
  }
  return Object.assign(Error(String(error)), {errorClass}) as T;
}

/** Connection-level codes meaning nothing answered at all (as opposed to a reset or timeout mid-exchange). */
const UNREACHABLE = new Set(['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN']);
/** Gateway statuses meaning the service behind the proxy is not there. 500 (product error) and 504 (slow product) are not. */
const UPSTREAM_STATUSES = new Set([502, 503]);

/**
 * Is this failure of a request made BEFORE any check ran unambiguously "the target is not there"? Callers must only use it
 * for such pre-assertion requests: the same error in the middle of a run can be a product crash and must stay `failed`.
 */
export function upstreamUnavailable(input: {status?: number; error?: unknown}): boolean {
  if (typeof input.status === 'number') return UPSTREAM_STATUSES.has(input.status);
  const e: any = input.error;
  const code = e?.cause?.code ?? e?.code;
  return typeof code === 'string' && UNREACHABLE.has(code);
}

/**
 * Classify an error thrown out of an engine. Returns undefined unless the error is unambiguously infrastructural.
 * Pure: inspects only the error object.
 */
export function classifyEngineError(error: unknown): ErrorClass | undefined {
  const e: any = error;
  if (!e || typeof e !== 'object') return undefined;
  if (isErrorClass(e.errorClass)) return e.errorClass;
  // child_process spawn failure: the runner (python3 supervisor, adb, a tool) never started.
  if (typeof e.syscall === 'string' && e.syscall.startsWith('spawn') && (e.code === 'ENOENT' || e.code === 'EACCES')) return 'tool-crash';
  // A fault in TestingAgent's own code. undici's `TypeError: fetch failed` is a transport error (it carries a cause)
  // and stays unclassified: a target that stops answering mid-run may have been crashed by the product.
  if ((e instanceof TypeError || e instanceof ReferenceError) && e.cause === undefined && e.message !== 'fetch failed') return 'engine-exception';
  return undefined;
}

/**
 * Status of a job whose engine threw. `alreadyBlocked` covers the outcomes the worker already reports `blocked`
 * (abort, lease expiry, device gone, policy refusal, device unavailable); those keep their current shape and get no
 * class. Otherwise a classified error becomes `blocked` + errorClass, and everything else stays `failed`.
 */
export function exceptionOutcome(error: unknown, alreadyBlocked: boolean): {status: 'blocked' | 'failed'; errorClass?: ErrorClass} {
  if (alreadyBlocked) return {status: 'blocked'};
  const errorClass = classifyEngineError(error);
  return errorClass ? {status: 'blocked', errorClass} : {status: 'failed'};
}

/** The TestingAgent frames of an error's stack, as `at function (packages/.../file.ts:line)`, without absolute paths. */
export function errorTrace(error: unknown): string[] {
  const stack = typeof (error as any)?.stack === 'string' ? (error as any).stack as string : '';
  return stack.split('\n').slice(1, 40).flatMap(line => {
    const m = /^\s*at\s+(?:async\s+)?(?:(.+?)\s+\()?(?:file:\/\/)?([^()\s]+?):(\d+):\d+\)?\s*$/.exec(line);
    const file = m && !m[2].includes('node_modules') && /(?:^|\/)((?:packages|apps)\/[A-Za-z0-9_./-]+\.ts)$/.exec(m[2])?.[1];
    return file ? [`at ${(m[1] ?? 'module').replace(/[^A-Za-z0-9_$.<> -]/g, '').slice(0, 80)} (${file}:${m[3]})`] : [];
  }).slice(0, 12);
}

/**
 * D-42: the first TestingAgent code location in an error's stack, as `packages/…/file.ts:function` (no line or column,
 * so the identity survives edits elsewhere in the file; no absolute path, so it is the same on every site). Frames in
 * node_modules and Node internals are skipped. Undefined when the stack has no TestingAgent frame.
 */
export function errorSite(error: unknown): string | undefined {
  const stack = typeof (error as any)?.stack === 'string' ? (error as any).stack as string : '';
  for (const line of stack.split('\n').slice(1, 40)) {
    const m = /^\s*at\s+(?:async\s+)?(?:(.+?)\s+\()?(?:file:\/\/)?([^()\s]+?):\d+:\d+\)?\s*$/.exec(line);
    if (!m || m[2].includes('node_modules') || m[2].startsWith('node:')) continue;
    const rel = /(?:^|\/)((?:packages|apps|scripts)\/[A-Za-z0-9_./-]+\.[cm]?[jt]sx?)$/.exec(m[2])?.[1];
    if (!rel) continue;
    const fn = (m[1] ?? '').replace(/^new\s+/, '').replace(/\s*\[as [^\]]+\]$/, '').split(' ').pop()?.replace(/[^A-Za-z0-9_$.<>-]/g, '').slice(0, 80);
    return fn ? `${rel}:${fn}` : rel;
  }
  return undefined;
}
