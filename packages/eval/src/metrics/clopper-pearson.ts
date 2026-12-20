// 이항 비율의 클로퍼 피어슨 단측 신뢰 상한, 자동 승인 오류율의 불확실성 표시용 (SPEC 6.7)

function logChoose(n: number, k: number): number {
  let sum = 0;
  for (let i = 1; i <= k; i += 1) sum += Math.log(n - k + i) - Math.log(i);
  return sum;
}

// P(X <= x), X ~ Binomial(n, p)
export function binomialCdf(x: number, n: number, p: number): number {
  if (p <= 0) return 1;
  if (p >= 1) return x >= n ? 1 : 0;
  let total = 0;
  for (let k = 0; k <= x; k += 1) {
    total += Math.exp(logChoose(n, k) + k * Math.log(p) + (n - k) * Math.log(1 - p));
  }
  return Math.min(1, total);
}

// x건 / n건에서 P(X <= x) = 1 - confidence 가 되는 p, n이 0이면 null
export function clopperPearsonUpper(x: number, n: number, confidence = 0.95): number | null {
  if (!Number.isInteger(x) || !Number.isInteger(n) || x < 0 || n < 0 || x > n) {
    throw new Error(`잘못된 건수 ${x}/${n}`);
  }
  if (n === 0) return null;
  if (x === n) return 1;
  const alpha = 1 - confidence;
  let low = x / n;
  let high = 1;
  for (let i = 0; i < 100; i += 1) {
    const mid = (low + high) / 2;
    if (binomialCdf(x, n, mid) > alpha) low = mid;
    else high = mid;
  }
  return (low + high) / 2;
}
