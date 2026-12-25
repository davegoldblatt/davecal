export function compareCodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function compareChangeSeq(
  a: string | null | undefined,
  b: string | null | undefined,
): number {
  if (a === b) return 0;
  if (!a) return -1;
  if (!b) return 1;
  if (/^\d+$/.test(a) && /^\d+$/.test(b)) {
    const ba = BigInt(a);
    const bb = BigInt(b);
    if (ba < bb) return -1;
    if (ba > bb) return 1;
    return 0;
  }
  return compareCodeUnits(a, b);
}
