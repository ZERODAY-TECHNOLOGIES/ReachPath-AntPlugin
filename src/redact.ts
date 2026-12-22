// Masks key formats we know before text leaves the computer. This is an extra net, not a guarantee.

export const MASK = "[redacted]";

const patterns: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g, MASK],
  [/\brpc_[A-Za-z0-9_-]{20,}/g, MASK],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, MASK],
  [/\bsk-(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{20,}/g, MASK],
  [/\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}/g, MASK],
  [/\bgh[pousr]_[A-Za-z0-9]{30,}/g, MASK],
  [/\bgithub_pat_[A-Za-z0-9_]{30,}/g, MASK],
  [/\bglpat-[A-Za-z0-9_-]{20,}/g, MASK],
  [/\bnpm_[A-Za-z0-9]{30,}/g, MASK],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, MASK],
  [/\bAIza[A-Za-z0-9_-]{35}/g, MASK],
  [/\bxox[abeoprs]-[A-Za-z0-9-]{10,}/g, MASK],
  [/\b[A-Za-z0-9]{70,}AZDO[A-Za-z0-9]{4}\b/g, MASK],
  [/\b(Bearer\s+)(?!\[redacted\])[A-Za-z0-9._~+/-]{20,}=*/gi, `$1${MASK}`],
  [/\b((?:AccountKey|SharedAccessKey)=)[A-Za-z0-9+/]{20,}=*/gi, `$1${MASK}`],
];

export function redact(text: string, exact: readonly string[] = []): string {
  let out = text;
  for (const value of exact) if (value.length >= 8) out = out.replaceAll(value, MASK);
  for (const [pattern, replacement] of patterns) out = out.replace(pattern, replacement);
  return out;
}
