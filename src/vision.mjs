// Inline image extractor & fetcher for Gemini v1beta (PNG / JPEG / WebP).
const SUPPORTED_MIME = new Map([
  ["image/png", "image/png"],
  ["image/jpeg", "image/jpeg"],
  ["image/jpg", "image/jpeg"],
  ["image/webp", "image/webp"],
]);

const EXT_TO_MIME = new Map([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
]);

function inferMime(contentType, urlOrName) {
  if (contentType) {
    const base = String(contentType).split(";")[0].trim().toLowerCase();
    if (SUPPORTED_MIME.has(base)) return SUPPORTED_MIME.get(base);
  }
  const clean = String(urlOrName || "").split("?")[0].toLowerCase();
  for (const [ext, mime] of EXT_TO_MIME.entries()) {
    if (clean.endsWith(ext)) return mime;
  }
  return null;
}

function sniffMagicMime(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "image/png";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

export function extractImageAttachments(msg) {
  const out = [];
  const seen = new Set();

  for (const att of msg?.attachments || []) {
    const url = att?.proxy_url || att?.url;
    if (!url || seen.has(url)) continue;
    const mime = inferMime(att.content_type, att.filename || url);
    if (!mime) continue;
    seen.add(url);
    out.push({
      url,
      mimeType: mime,
      filename: att.filename || "image",
      size: Number.isFinite(att.size) ? att.size : null,
    });
  }

  for (const emb of msg?.embeds || []) {
    const imgUrl = emb?.image?.proxy_url || emb?.image?.url || emb?.thumbnail?.proxy_url || emb?.thumbnail?.url;
    if (!imgUrl || seen.has(imgUrl)) continue;
    const mime = inferMime("", imgUrl);
    if (!mime) continue;
    seen.add(imgUrl);
    out.push({
      url: imgUrl,
      mimeType: mime,
      filename: "embed-image",
      size: null,
    });
  }

  return out;
}

export async function fetchInlineImages(
  candidates,
  { maxImages = 2, maxBytes = 4 * 1024 * 1024, timeoutMs = 8000, fetchImpl = fetch } = {}
) {
  if (!Array.isArray(candidates) || candidates.length === 0 || maxImages <= 0) return [];
  const selected = candidates.slice(-maxImages);
  const parts = [];

  for (const item of selected) {
    if (item.size && item.size > maxBytes) continue;
    try {
      const res = await fetchImpl(item.url, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) {
        await res.body?.cancel?.().catch(() => {});
        continue;
      }
      const lenHeader = Number.parseInt(res.headers.get("content-length") || "", 10);
      if (Number.isFinite(lenHeader) && lenHeader > maxBytes) {
        await res.body?.cancel?.().catch(() => {});
        continue;
      }
      const arrBuf = await res.arrayBuffer();
      const buf = Buffer.from(arrBuf);
      if (buf.length === 0 || buf.length > maxBytes) continue;
      const mime =
        sniffMagicMime(buf) ||
        inferMime(res.headers.get("content-type"), item.filename || item.url) ||
        item.mimeType;
      if (!SUPPORTED_MIME.has(mime)) continue;
      parts.push({
        label: item.filename || "image",
        messageId: item.messageId || null,
        inlineData: {
          mimeType: mime,
          data: buf.toString("base64"),
        },
      });
    } catch {
      // Non-fatal: skip broken/expired media URLs
    }
  }
  return parts;
}
