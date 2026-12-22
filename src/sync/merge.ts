
function eq(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

function matchMap(base: string[], other: string[]): Map<number, number> {
  const n = base.length;
  const m = other.length;
  const dp: Int32Array[] = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = base[i] === other[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const map = new Map<number, number>();
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (base[i] === other[j]) {
      map.set(i, j);
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      i++;
    } else {
      j++;
    }
  }
  return map;
}

export function merge3(baseS: string, localS: string, remoteS: string): { clean: boolean; text: string } {
  const O = baseS.split('\n');
  const A = localS.split('\n');
  const B = remoteS.split('\n');
  const aMatch = matchMap(O, A);
  const bMatch = matchMap(O, B);

  const stable: { o: number; a: number; b: number }[] = [];
  for (let o = 0; o < O.length; o++) {
    const a = aMatch.get(o);
    const b = bMatch.get(o);
    if (a !== undefined && b !== undefined) stable.push({ o, a, b });
  }

  const out: string[] = [];
  let clean = true;
  let oPrev = -1;
  let aPrev = -1;
  let bPrev = -1;

  const emit = (oS: number, oE: number, aS: number, aE: number, bS: number, bE: number): void => {
    const oSeg = O.slice(oS, oE);
    const aSeg = A.slice(aS, aE);
    const bSeg = B.slice(bS, bE);
    const aChanged = !eq(aSeg, oSeg);
    const bChanged = !eq(bSeg, oSeg);
    if (!aChanged) out.push(...bSeg);
    else if (!bChanged) out.push(...aSeg);
    else if (eq(aSeg, bSeg)) out.push(...aSeg);
    else {
      clean = false;
      out.push('<<<<<<< local', ...aSeg, '=======', ...bSeg, '>>>>>>> server');
    }
  };

  for (const s of stable) {
    emit(oPrev + 1, s.o, aPrev + 1, s.a, bPrev + 1, s.b);
    out.push(O[s.o]);
    oPrev = s.o;
    aPrev = s.a;
    bPrev = s.b;
  }
  emit(oPrev + 1, O.length, aPrev + 1, A.length, bPrev + 1, B.length);

  return { clean, text: out.join('\n') };
}
