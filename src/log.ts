/** 콘솔 컬러 헬퍼 — TTY가 아니면(파이프·리다이렉트) ANSI 코드를 붙이지 않는다. */

const isTTY = process.stdout.isTTY === true;

function wrap(code: string): (s: string) => string {
  return (s: string) => (isTTY ? `\x1b[${code}m${s}\x1b[0m` : s);
}

export const c = {
  bold: wrap('1'),
  dim: wrap('2'),
  green: wrap('32'),
  red: wrap('31'),
  yellow: wrap('33'),
  cyan: wrap('36'),
};

export function fmtDur(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`;
}

export type Logger = (line: string) => void;
