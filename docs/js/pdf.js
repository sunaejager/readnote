// PDF.js 불러오기 (한글 PDF를 위해 cMap 포함)
let lib = null;
const base = new URL('../lib/pdfjs/', import.meta.url).href;

export async function pdfjs() {
  if (lib) return lib;
  lib = await import('../lib/pdfjs/pdf.min.mjs');
  lib.GlobalWorkerOptions.workerSrc = base + 'pdf.worker.min.mjs';
  return lib;
}

// askPassword: 암호가 걸린 PDF면 호출됨 (wrong=true면 틀린 암호) → 암호 문자열 또는 null(취소)
export async function openPdf(data, { password, askPassword } = {}) {
  const L = await pdfjs();
  const task = L.getDocument({
    data,
    password,
    cMapUrl: base + 'cmaps/',
    cMapPacked: true,
    standardFontDataUrl: base + 'standard_fonts/',
    isEvalSupported: false,
  });
  let used = password || '';
  task.onPassword = async (update, reason) => {
    const wrong = reason === L.PasswordResponses.INCORRECT_PASSWORD;
    const pw = askPassword ? await askPassword(wrong) : null;
    if (pw == null) { task.destroy(); return; }
    used = pw;
    update(pw);
  };
  const doc = await task.promise;
  doc.usedPassword = used;
  return doc;
}

// 사람이 읽을 수 있는 오류 설명
export function pdfErrorMessage(e, name) {
  const n = e?.name || '';
  if (n === 'PasswordException' || /password/i.test(e?.message || '')) return `‘${name}’는 암호가 걸려 있어 열지 못했어요.`;
  if (n === 'InvalidPDFException') return `‘${name}’는 PDF 형식이 아니거나 손상된 파일이에요.`;
  if (/AbortException|destroyed/i.test(n + (e?.message || ''))) return `‘${name}’ 열기를 취소했어요.`;
  return `‘${name}’를 열지 못했어요 (${n || '오류'}: ${(e?.message || String(e)).slice(0, 80)})`;
}

export async function makeThumb(pdf, width = 220) {
  const page = await pdf.getPage(1);
  const vp1 = page.getViewport({ scale: 1 });
  const vp = page.getViewport({ scale: width / vp1.width });
  const c = document.createElement('canvas');
  c.width = Math.round(vp.width); c.height = Math.round(vp.height);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
  await page.render({ canvasContext: ctx, viewport: vp }).promise;
  return c.toDataURL('image/jpeg', 0.72);
}

export async function sha256(buf) {
  if (!crypto.subtle) return '';
  const d = await crypto.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(d)).map(b => b.toString(16).padStart(2, '0')).join('');
}
