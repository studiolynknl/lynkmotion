export type OpErrorCode =
  | 'INVALID_OP' | 'INVALID' | 'NOT_FOUND' | 'CLIP_OVERLAP' | 'SOURCE_RANGE' | 'WRONG_TRACK_KIND'
  | 'LOCKED_TRACK' | 'TRACK_NOT_EMPTY' | 'MEDIA_IN_USE' | 'DUPLICATE_ID' | 'NO_ADJACENT_CLIP' | 'BAD_TIME' | 'NO_WORDS'
  | 'AT_NOT_ALLOWED' | 'UNSUPPORTED_CLIP' | 'NOT_FILLED' | 'ROTATED' | 'NO_FACES';

export interface OpError {
  opIndex: number;
  op?: string;
  code: OpErrorCode;
  path?: string;
  message: string;
  hint?: string;
}

export class OpFailure extends Error {
  constructor(public code: OpErrorCode, message: string, public hint?: string, public path?: string) {
    super(message);
  }
}

export function fail(code: OpErrorCode, message: string, hint?: string, path?: string): never {
  throw new OpFailure(code, message, hint, path);
}
