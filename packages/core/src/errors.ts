/**
 * Error model shared by every context. Extension messaging is JSON-only, so
 * errors always travel as {@link SerializedError} and are revived with
 * {@link deserializeError}.
 */

export type ErrorCode =
  | 'internal'
  | 'timeout'
  | 'unhandled_method'
  | 'not_implemented'
  | 'invalid_request'
  | 'cancelled'
  | 'unsupported_audio'
  | 'audio_decode_failed'
  | 'engine_not_ready'
  | 'model_not_installed'
  | 'model_load_failed'
  | 'model_download_failed'
  | 'checksum_mismatch'
  | 'storage_error'
  | 'network_error'
  | 'transcription_failed';

export interface SerializedError {
  readonly code: ErrorCode;
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface AppErrorOptions {
  readonly cause?: unknown;
  readonly details?: Readonly<Record<string, unknown>>;
}

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly details: Readonly<Record<string, unknown>> | undefined;

  constructor(code: ErrorCode, message: string, options: AppErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'AppError';
    this.code = code;
    this.details = options.details;
  }
}

export function isAppError(value: unknown): value is AppError {
  return value instanceof AppError;
}

export function serializeError(value: unknown): SerializedError {
  if (value instanceof AppError) {
    return {
      code: value.code,
      message: value.message,
      ...(value.details === undefined ? {} : { details: value.details }),
    };
  }

  if (value instanceof Error) {
    return { code: 'internal', message: value.message };
  }

  return { code: 'internal', message: typeof value === 'string' ? value : 'Unknown error' };
}

export function deserializeError(value: SerializedError): AppError {
  return new AppError(value.code, value.message, {
    ...(value.details === undefined ? {} : { details: value.details }),
  });
}