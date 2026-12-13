// Supabase Storage can resize/compress images on the fly via its image-transformation
// endpoint, so list/preview thumbnails don't have to download the full original file
// (which can be tens of MB for print-ready exports). Falls back to the original URL
// untouched for anything that isn't a Supabase "object/public" URL (old seed data:
// URIs, non-Supabase links, etc).
// Ảnh vừa upload trong tab này: link Drive -> link tới file ngay trên máy. Dùng để
// hiện ảnh tức thì thay vì chờ Drive tạo ảnh xem trước. Chỉ sống trong tab hiện tại.
const localPreviews = new Map();
const LOCAL_PREVIEW_MAX_BYTES = 60 * 1024 * 1024;
const LOCAL_PREVIEW_MAX_SIDE = 1000; // cùng cỡ với ảnh xem trước của Drive (sz=w1000)

// Thu nhỏ ảnh trước khi dùng làm ảnh xem trước. Vẽ thẳng file gốc (ví dụ PNG
// 4500x5100) làm ảnh nền khiến trình duyệt vẽ lỗi: ảnh bị cắt, phủ mảng trắng.
async function makeSmallPreview(file) {
  const bitmap = await createImageBitmap(file);
  try {
    const scale = Math.min(1, LOCAL_PREVIEW_MAX_SIDE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    // PNG để giữ nền trong suốt của file design.
    return await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
  } finally {
    bitmap.close?.();
  }
}

// Không tạo được ảnh thu nhỏ thì thôi: ảnh sẽ hiện từ Drive như bình thường.
export async function setLocalPreview(url, file) {
  if (!file?.type?.startsWith('image/') || file.size > LOCAL_PREVIEW_MAX_BYTES) return;
  try {
    const blob = await makeSmallPreview(file);
    if (blob) localPreviews.set(url, URL.createObjectURL(blob));
  } catch { /* định dạng trình duyệt không đọc được */ }
}

export function thumbUrl(url, { width = 200, height = 200, quality = 60 } = {}) {
  if (localPreviews.has(url)) return localPreviews.get(url);
  if (!url || !url.includes('/storage/v1/object/public/')) return url;
  const base = url.replace('/storage/v1/object/public/', '/storage/v1/render/image/public/');
  const sep = base.includes('?') ? '&' : '?';
  return `${base}${sep}width=${width}&height=${height}&resize=cover&quality=${quality}`;
}

// Supabase refuses to transform source images past a certain size ("source image file
// is too large to process" — real print-ready exports routinely exceed it), and the
// transformation endpoint is not available on every plan. When the thumbnail fails the
// <img> falls back to the original, untransformed file instead of just going blank.
// Wire this up via: data-fallback="<originalUrl>" onerror="window.__thumbFallback(this)"
//
// That fallback used to load the original no matter how big it was, so a 200px thumbnail
// in a list could pull a file of tens of MB out of Supabase Storage every time the list
// was shown — a major source of the project's egress. An original that lives in Supabase
// Storage is now only loaded as a thumbnail when it is small: its size is read first with
// a HEAD request (which downloads no file data). Larger originals leave the thumbnail
// blank; the link around it still opens the real file. Pass a different limit in bytes as
// the second argument, e.g. onerror="window.__thumbFallback(this, 300000)" for list rows.
// Files stored elsewhere (Google Drive, data: URIs) cost no Supabase egress and still
// fall back as before.
const SUPABASE_OBJECT_PATH = '/storage/v1/object/';
const DEFAULT_FALLBACK_MAX_BYTES = 2_000_000;

const fallbackSizes = new Map(); // original URL -> Promise<size in bytes, or null if unknown>

function originalSize(url) {
  if (!fallbackSizes.has(url)) {
    fallbackSizes.set(
      url,
      fetch(url, { method: 'HEAD' })
        .then((res) => (res.ok ? Number(res.headers.get('content-length')) || null : null))
        .catch(() => null),
    );
  }
  return fallbackSizes.get(url);
}

if (typeof window !== 'undefined' && !window.__thumbFallback) {
  window.__thumbFallback = async function thumbFallback(img, maxBytes = DEFAULT_FALLBACK_MAX_BYTES) {
    const fallback = img.dataset.fallback;
    if (!fallback || img.dataset.fallbackTried) {
      img.style.visibility = 'hidden';
      return;
    }
    img.dataset.fallbackTried = '1'; // never loop: the original itself may fail to load
    if (fallback.includes(SUPABASE_OBJECT_PATH)) {
      const size = await originalSize(fallback);
      // Unknown size counts as too big: never download blind.
      if (size === null || size > maxBytes) {
        img.style.visibility = 'hidden';
        img.title = 'Không có ảnh xem trước (file gốc quá lớn). Bấm để mở file gốc.';
        return;
      }
    }
    img.src = fallback;
  };
}

// Paints a loaded <img>'s src onto a background-image div instead (see
// designDetail.js `designFileSlotHtml`) — used so the on-page design-file
// preview has no "Save image as…" / "Open image in new tab" of its own to
// right-click: there's no visible <img>, only a div background, so every
// click/right-click on the preview only ever reaches the wrapping <a> (the
// real full-quality file), never the compressed preview resource directly.
// Wire up via: data-thumb-target="<id of the bg div>" onload="window.__thumbToBg(this)"
if (typeof window !== 'undefined' && !window.__thumbToBg) {
  window.__thumbToBg = function thumbToBg(img) {
    const targetId = img.dataset.thumbTarget;
    const target = targetId && document.getElementById(targetId);
    if (target) target.style.backgroundImage = `url("${img.src}")`;
  };
}
