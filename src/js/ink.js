// 손글씨(펜·마커) 그리기와 지우개 판정
// 좌표는 페이지 크기 대비 0~1 비율, 굵기는 페이지 너비 대비 비율

export function drawStroke(ctx, s, W, H) {
  const pts = s.points;
  if (!pts?.length) return;
  const base = s.width * W;
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = s.color;
  ctx.fillStyle = s.color;
  if (s.tool === 'marker') {
    ctx.globalAlpha = 0.38;
    ctx.globalCompositeOperation = 'multiply';
    ctx.lineWidth = base;
    ctx.lineCap = 'square';
    ctx.beginPath();
    ctx.moveTo(pts[0][0] * W, pts[0][1] * H);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0] * W, pts[i][1] * H);
    if (pts.length === 1) ctx.lineTo(pts[0][0] * W + 0.1, pts[0][1] * H);
    ctx.stroke();
  } else {
    if (pts.length === 1) {
      ctx.beginPath();
      ctx.arc(pts[0][0] * W, pts[0][1] * H, base * pw(pts[0][2]) / 2, 0, Math.PI * 2);
      ctx.fill();
    } else {
      // 압력에 따라 굵기가 변하는 선: 중점을 잇는 곡선으로 부드럽게
      const n = pts.length;
      const mx = i => (pts[i][0] + pts[i + 1][0]) / 2 * W;
      const my = i => (pts[i][1] + pts[i + 1][1]) / 2 * H;
      // 첫 구간: 시작점 → 첫 중점
      ctx.lineWidth = base * pw(pts[0][2]);
      ctx.beginPath();
      ctx.moveTo(pts[0][0] * W, pts[0][1] * H);
      ctx.lineTo(mx(0), my(0));
      ctx.stroke();
      for (let i = 1; i < n - 1; i++) {
        ctx.lineWidth = base * pw(pts[i][2]);
        ctx.beginPath();
        ctx.moveTo(mx(i - 1), my(i - 1));
        ctx.quadraticCurveTo(pts[i][0] * W, pts[i][1] * H, mx(i), my(i));
        ctx.stroke();
      }
      // 마지막 구간: 마지막 중점 → 끝점
      ctx.lineWidth = base * pw(pts[n - 1][2]);
      ctx.beginPath();
      ctx.moveTo(mx(n - 2), my(n - 2));
      ctx.lineTo(pts[n - 1][0] * W, pts[n - 1][1] * H);
      ctx.stroke();
    }
  }
  ctx.restore();
}

function pw(p) { const v = p == null ? 0.5 : p; return 0.45 + v * 1.1; }

export function strokeBBox(s) {
  let x0 = 1, y0 = 1, x1 = 0, y1 = 0;
  for (const [x, y] of s.points) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
  const pad = s.width;
  return { x: x0 - pad, y: y0 - pad, w: x1 - x0 + pad * 2, h: y1 - y0 + pad * 2 };
}

// 점 (x,y)가 선 근처인지 (r: 페이지 너비 비율 반경, aspect: H/W)
export function hitStroke(s, x, y, r, aspect) {
  const pts = s.points;
  const rr = r + s.width / 2;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[i + 1] || pts[i];
    if (distSeg(x, y * aspect, a[0], a[1] * aspect, b[0], b[1] * aspect) <= rr) return true;
  }
  return false;
}

function distSeg(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const L = dx * dx + dy * dy;
  let t = L ? ((px - ax) * dx + (py - ay) * dy) / L : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

// 필기 목록용 작은 미리보기 이미지
export function strokeThumb(strokes, w = 150, h = 70) {
  const c = document.createElement('canvas');
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  c.width = w * dpr; c.height = h * dpr;
  c.style.width = w + 'px'; c.style.height = h + 'px';
  const ctx = c.getContext('2d');
  let bx0 = 1, by0 = 1, bx1 = 0, by1 = 0;
  for (const s of strokes) { const b = strokeBBox(s); bx0 = Math.min(bx0, b.x); by0 = Math.min(by0, b.y); bx1 = Math.max(bx1, b.x + b.w); by1 = Math.max(by1, b.y + b.h); }
  const aspect = strokes[0]?.aspect || 1.414;
  const bw = Math.max(0.02, bx1 - bx0), bh = Math.max(0.02, (by1 - by0)) * aspect;
  const scale = Math.min((w - 8) / bw, (h - 8) / bh);
  const W = scale, H = scale * aspect;
  ctx.scale(dpr, dpr);
  ctx.translate((w - bw * scale) / 2 - bx0 * W, (h - bh * scale) / 2 - by0 * H);
  for (const s of strokes) drawStroke(ctx, s, W, H);
  return c;
}
