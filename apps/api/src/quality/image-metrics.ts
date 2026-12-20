// 회색조 이미지 품질 지표, sharp 없이 버퍼만으로 계산하는 순수 함수 (SPEC 7.10)

export interface GrayImage {
  width: number;
  height: number;
  // 행 우선 1채널 밝기 0~255
  data: Uint8Array;
}

export interface ImageMetrics {
  // 기울기 크기 p99.5, 밝기 단위
  edge: number;
  // Immerkær 노이즈 표준편차 추정
  noise: number;
  // (p50 - p0.5) / 255
  contrast: number;
  // 추정 기울기 절댓값, 도
  skew: number;
  // 내용 경계 상자에서 네 변까지 여백 비율의 최솟값
  margin: number;
}

const SKEW_RANGE_DEG = 5;
const SKEW_COARSE_STEP = 0.5;
const SKEW_FINE_STEP = 0.1;
// 내용 행과 열로 보는 어두운 픽셀 비율
const CONTENT_LINE_RATIO = 0.005;

function assertImage(image: GrayImage): void {
  if (image.width < 3 || image.height < 3 || image.data.length !== image.width * image.height) {
    throw new Error(`이미지 크기 오류: ${image.width}x${image.height}, 버퍼 ${image.data.length}`);
  }
}

// 밝기 히스토그램 기준 분위수, p 비율 이상을 처음 채우는 밝기
export function brightnessQuantile(image: GrayImage, p: number): number {
  const histogram = new Array<number>(256).fill(0);
  for (const value of image.data) histogram[value] = (histogram[value] ?? 0) + 1;
  const target = p * image.data.length;
  let cumulative = 0;
  for (let level = 0; level < 256; level += 1) {
    cumulative += histogram[level] ?? 0;
    if (cumulative >= target) return level;
  }
  return 255;
}

function at(image: GrayImage, x: number, y: number): number {
  return image.data[y * image.width + x] ?? 0;
}

// 가운데 차분 기울기 크기의 상위 분위수, 흐릴수록 강한 경계의 기울기가 낮아짐
export function edgeStrength(image: GrayImage, quantile = 0.995): number {
  assertImage(image);
  const magnitudes = new Float64Array((image.width - 2) * (image.height - 2));
  let index = 0;
  for (let y = 1; y < image.height - 1; y += 1) {
    for (let x = 1; x < image.width - 1; x += 1) {
      const gx = at(image, x + 1, y) - at(image, x - 1, y);
      const gy = at(image, x, y + 1) - at(image, x, y - 1);
      magnitudes[index] = Math.hypot(gx, gy);
      index += 1;
    }
  }
  magnitudes.sort();
  return magnitudes[Math.min(magnitudes.length - 1, Math.floor(quantile * magnitudes.length))] ?? 0;
}

// Immerkær(1996) 빠른 노이즈 분산 추정, 경계 영향이 작은 라플라시안 차 마스크
export function noiseSigma(image: GrayImage): number {
  assertImage(image);
  let sum = 0;
  for (let y = 1; y < image.height - 1; y += 1) {
    for (let x = 1; x < image.width - 1; x += 1) {
      const response =
        at(image, x - 1, y - 1) - 2 * at(image, x, y - 1) + at(image, x + 1, y - 1) -
        2 * at(image, x - 1, y) + 4 * at(image, x, y) - 2 * at(image, x + 1, y) +
        at(image, x - 1, y + 1) - 2 * at(image, x, y + 1) + at(image, x + 1, y + 1);
      sum += Math.abs(response);
    }
  }
  return (sum * Math.sqrt(Math.PI / 2)) / (6 * (image.width - 2) * (image.height - 2));
}

// 배경(p50)과 가장 어두운 글자(p0.5)의 차
export function contrastRatio(image: GrayImage): number {
  return (brightnessQuantile(image, 0.5) - brightnessQuantile(image, 0.005)) / 255;
}

// 글자로 보는 밝기 기준, 배경과 가장 어두운 글자의 중간
export function inkThreshold(image: GrayImage): number {
  return (brightnessQuantile(image, 0.5) + brightnessQuantile(image, 0.005)) / 2;
}

interface InkPoints {
  xs: Float64Array;
  ys: Float64Array;
}

function inkPoints(image: GrayImage, threshold: number): InkPoints {
  const xs: number[] = [];
  const ys: number[] = [];
  for (let y = 0; y < image.height; y += 1) {
    for (let x = 0; x < image.width; x += 1) {
      if (at(image, x, y) < threshold) {
        xs.push(x - image.width / 2);
        ys.push(y - image.height / 2);
      }
    }
  }
  return { xs: Float64Array.from(xs), ys: Float64Array.from(ys) };
}

// 각도만큼 되돌렸을 때 행 히스토그램 분산, 글줄이 수평이면 커짐
function projectionVariance(points: InkPoints, height: number, degrees: number): number {
  const radians = (degrees * Math.PI) / 180;
  const sin = Math.sin(radians);
  const cos = Math.cos(radians);
  const bins = new Float64Array(2 * height);
  for (let i = 0; i < points.xs.length; i += 1) {
    const row = Math.round(-(points.xs[i] ?? 0) * sin + (points.ys[i] ?? 0) * cos + height);
    if (row >= 0 && row < bins.length) bins[row] = (bins[row] ?? 0) + 1;
  }
  let sum = 0;
  let squares = 0;
  for (const count of bins) {
    sum += count;
    squares += count * count;
  }
  const mean = sum / bins.length;
  return squares / bins.length - mean * mean;
}

function bestAngle(points: InkPoints, height: number, from: number, to: number, step: number): number {
  let best = 0;
  let bestVariance = -1;
  const steps = Math.round((to - from) / step);
  for (let k = 0; k <= steps; k += 1) {
    const degrees = from + k * step;
    const variance = projectionVariance(points, height, degrees);
    if (variance > bestVariance) {
      bestVariance = variance;
      best = degrees;
    }
  }
  return best;
}

// 투영 프로파일 기울기 추정, 범위 밖 기울기는 범위 끝으로 포화
export function skewDegrees(image: GrayImage): number {
  assertImage(image);
  const points = inkPoints(image, inkThreshold(image));
  if (points.xs.length === 0) return 0;
  const coarse = bestAngle(points, image.height, -SKEW_RANGE_DEG, SKEW_RANGE_DEG, SKEW_COARSE_STEP);
  const from = Math.max(-SKEW_RANGE_DEG, coarse - SKEW_COARSE_STEP);
  const to = Math.min(SKEW_RANGE_DEG, coarse + SKEW_COARSE_STEP);
  const fine = bestAngle(points, image.height, from, to, SKEW_FINE_STEP);
  return Math.round(Math.abs(fine) * 10) / 10;
}

// 내용 경계 상자의 최소 여백 비율, 내용이 없으면 0.5
export function contentMargin(image: GrayImage): number {
  assertImage(image);
  const threshold = inkThreshold(image);
  const rows = new Array<number>(image.height).fill(0);
  const cols = new Array<number>(image.width).fill(0);
  for (let y = 0; y < image.height; y += 1) {
    for (let x = 0; x < image.width; x += 1) {
      if (at(image, x, y) < threshold) {
        rows[y] = (rows[y] ?? 0) + 1;
        cols[x] = (cols[x] ?? 0) + 1;
      }
    }
  }
  const rowMin = CONTENT_LINE_RATIO * image.width;
  const colMin = CONTENT_LINE_RATIO * image.height;
  const top = rows.findIndex((count) => count > rowMin);
  const left = cols.findIndex((count) => count > colMin);
  if (top === -1 || left === -1) return 0.5;
  const bottom = rows.findLastIndex((count) => count > rowMin);
  const right = cols.findLastIndex((count) => count > colMin);
  return Math.min(top / image.height, (image.height - 1 - bottom) / image.height, left / image.width, (image.width - 1 - right) / image.width);
}

export function computeImageMetrics(image: GrayImage): ImageMetrics {
  return {
    edge: edgeStrength(image),
    noise: noiseSigma(image),
    contrast: contrastRatio(image),
    skew: skewDegrees(image),
    margin: contentMargin(image),
  };
}
