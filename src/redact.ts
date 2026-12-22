// Masks key formats we know before text leaves the computer. This is an extra net, not a guarantee.

export const MASK = "[redacted]";

// Every repetition that something must follow has an upper limit. Without it, a long text could take minutes.
const patterns: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----|$)/g, MASK],
  // Our own keys count wherever they appear, even glued to other text.
  [/rpc_[A-Za-z0-9_-]{20,}/g, MASK],
  [/(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]{8,1000}\.[A-Za-z0-9_-]{8,4000}\.[A-Za-z0-9_-]{8,}/g, MASK],
  [/(?<![A-Za-z0-9])sk-(?=[A-Za-z0-9_-]{0,200}\d)[A-Za-z0-9_-]{20,}/g, MASK],
  [/(?<![A-Za-z0-9])(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}/g, MASK],
  [/gh[pousr]_[A-Za-z0-9]{30,}/g, MASK],
  [/github_pat_[A-Za-z0-9_]{30,}/g, MASK],
  [/glpat-[A-Za-z0-9_-]{20,}/g, MASK],
  [/(?<![A-Za-z0-9])npm_[A-Za-z0-9]{30,}/g, MASK],
  [/(?<![A-Za-z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])/g, MASK],
  [/(?<![A-Za-z0-9])AIza[A-Za-z0-9_-]{35}/g, MASK],
  [/(?<![A-Za-z0-9])xox[abeoprs]-[A-Za-z0-9-]{10,}/g, MASK],
  [/(?<![A-Za-z0-9])[A-Za-z0-9]{70,100}AZDO[A-Za-z0-9]{4}(?![A-Za-z0-9])/g, MASK],
  [/(?<![A-Za-z0-9])(Bearer\s{1,10})(?!\[redacted\])[A-Za-z0-9._~+/-]{20,}=*/gi, `$1${MASK}`],
  [/((?:AccountKey|SharedAccessKey)=)[A-Za-z0-9+/]{20,}=*/gi, `$1${MASK}`],
];

export function redact(text: string, exact: readonly string[] = []): string {
  let out = text;
  for (const value of exact) if (value.length >= 8) out = out.replaceAll(value, MASK);
  for (const [pattern, replacement] of patterns) out = out.replace(pattern, replacement);
  return out;
}
