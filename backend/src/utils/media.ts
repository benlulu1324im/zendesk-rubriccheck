export const SUPPORTED_MANUAL_MEDIA_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif',
  'application/pdf',
]);

export const MAX_MANUAL_ATTACHMENT_BYTES = 12 * 1024 * 1024; // 12 MB per manual file
export const MAX_MANUAL_TOTAL_BYTES = 15 * 1024 * 1024; // 15 MB cumulative per manual scan
export const MAX_PDF_PAGES = 25;
export const MAX_IMAGE_DIMENSION = 16_384;
export const MAX_IMAGE_PIXELS = 40_000_000;

export type MediaSafetyCheckResult =
  | { ok: true; pageCount?: number; width?: number; height?: number }
  | {
      ok: false;
      code:
        | 'EMPTY_ATTACHMENT'
        | 'INVALID_ATTACHMENT'
        | 'ENCRYPTED_PDF'
        | 'PDF_TOO_MANY_PAGES'
        | 'IMAGE_TOO_LARGE';
      message: string;
    };

export function normalizeMimeType(mime: string | undefined): string {
  const clean = (mime || '').trim().toLowerCase();
  return clean === 'image/jpg' ? 'image/jpeg' : clean;
}

export function decodeBase64Payload(raw: string): Buffer {
  const trimmed = raw.trim();
  const commaIdx = trimmed.indexOf(',');
  const cleaned =
    trimmed.startsWith('data:') && commaIdx !== -1 ? trimmed.slice(commaIdx + 1) : trimmed;
  return Buffer.from(cleaned.replace(/\s+/g, ''), 'base64');
}

/**
 * Verifies real binary file headers (magic bytes) before sending attachments to AI endpoints.
 * Prevents corrupt or synthetic placeholder bytes from causing upstream 400 errors.
 */
export function hasValidMediaMagicBytes(bytes: Buffer, mimeType: string): boolean {
  if (!bytes || bytes.byteLength < 8) return false;
  const mime = normalizeMimeType(mimeType);

  if (mime === 'image/png') {
    return (
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47 &&
      bytes[4] === 0x0d &&
      bytes[5] === 0x0a &&
      bytes[6] === 0x1a &&
      bytes[7] === 0x0a
    );
  }
  if (mime === 'image/jpeg') {
    return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  if (mime === 'image/webp') {
    return (
      bytes.byteLength >= 12 &&
      bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
      bytes.subarray(8, 12).toString('ascii') === 'WEBP'
    );
  }
  if (mime === 'image/gif') {
    const hdr = bytes.subarray(0, 6).toString('ascii');
    return hdr === 'GIF87a' || hdr === 'GIF89a';
  }
  if (mime === 'application/pdf') {
    return bytes.subarray(0, Math.min(1024, bytes.byteLength)).includes('%PDF-');
  }
  return false;
}

function parseImageDimensions(
  bytes: Buffer,
  mime: string,
): { width: number; height: number } | null {
  if (mime === 'image/png' && bytes.byteLength >= 24) {
    // IHDR chunk starts at byte 12 ('IHDR'), width at 16, height at 20 (big-endian uint32)
    if (bytes.subarray(12, 16).toString('ascii') === 'IHDR') {
      return {
        width: bytes.readUInt32BE(16),
        height: bytes.readUInt32BE(20),
      };
    }
    return null;
  }

  if (mime === 'image/gif' && bytes.byteLength >= 10) {
    return {
      width: bytes.readUInt16LE(6),
      height: bytes.readUInt16LE(8),
    };
  }

  if (mime === 'image/jpeg') {
    let offset = 2;
    while (offset + 4 < bytes.byteLength) {
      if (bytes[offset] !== 0xff) break;
      const marker = bytes[offset + 1];
      // Standalone markers without length
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
        offset += 2;
        continue;
      }
      if (offset + 4 > bytes.byteLength) break;
      const segLen = bytes.readUInt16BE(offset + 2);
      if (segLen < 2) break;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && offset + 9 <= bytes.byteLength) {
        return {
          height: bytes.readUInt16BE(offset + 5),
          width: bytes.readUInt16BE(offset + 7),
        };
      }
      offset += 2 + segLen;
    }
    return null;
  }

  if (mime === 'image/webp' && bytes.byteLength >= 30) {
    const chunk = bytes.subarray(12, 16).toString('ascii');
    if (chunk === 'VP8X') {
      const w = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
      const h = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
      return { width: w, height: h };
    }
    if (chunk === 'VP8 ' && bytes.byteLength >= 30) {
      const w = bytes.readUInt16LE(26) & 0x3fff;
      const h = bytes.readUInt16LE(28) & 0x3fff;
      return { width: w, height: h };
    }
    if (chunk === 'VP8L' && bytes.byteLength >= 25) {
      const bits = bytes.readUInt32LE(21);
      const w = (bits & 0x3fff) + 1;
      const h = ((bits >> 14) & 0x3fff) + 1;
      return { width: w, height: h };
    }
  }

  return null;
}

/**
 * Inspects PDF structure in memory without external binaries:
 * - Detects password-protected / encrypted PDFs (`/Encrypt` dictionary entry)
 * - Estimates page count to prevent 100+ page token exhaustion attacks
 */
export function inspectPdfStructure(bytes: Buffer): { encrypted: boolean; estimatedPages: number } {
  // Latin-1 preserves raw byte offsets cleanly while keeping ASCII PDF operators intact
  const text = bytes.toString('latin1');
  const encrypted = /\/Encrypt\s*(?:\d+\s+\d+\s+R|<<)/.test(text);

  // Check explicit /Type /Page (not /Pages) entries AND /Pages /Count declarations
  const pageMatches = text.match(/\/Type\s*\/Page\b(?!s)/g);
  const leafCount = pageMatches ? pageMatches.length : 0;

  let maxDeclaredCount = 0;
  const pagesTreeRegex = /\/Type\s*\/Pages\b[\s\S]{0,200}?\/Count\s+(\d+)/g;
  let m: RegExpExecArray | null;
  while ((m = pagesTreeRegex.exec(text)) !== null) {
    const count = Number.parseInt(m[1], 10);
    if (Number.isFinite(count) && count > maxDeclaredCount) {
      maxDeclaredCount = count;
    }
  }
  const reversePagesRegex = /\/Count\s+(\d+)[\s\S]{0,200}?\/Type\s*\/Pages\b/g;
  while ((m = reversePagesRegex.exec(text)) !== null) {
    const count = Number.parseInt(m[1], 10);
    if (Number.isFinite(count) && count > maxDeclaredCount) {
      maxDeclaredCount = count;
    }
  }

  return {
    encrypted,
    estimatedPages: Math.max(leafCount, maxDeclaredCount, 1),
  };
}

/**
 * Comprehensive zero-dependency media safety inspection before sending binary bytes to AI inference.
 */
export function inspectMediaSafety(bytes: Buffer, mimeType: string): MediaSafetyCheckResult {
  if (!bytes || bytes.byteLength === 0) {
    return {
      ok: false,
      code: 'EMPTY_ATTACHMENT',
      message: 'Attached file appears empty. Please upload a valid image or PDF.',
    };
  }

  const mime = normalizeMimeType(mimeType);
  if (!hasValidMediaMagicBytes(bytes, mime)) {
    return {
      ok: false,
      code: 'INVALID_ATTACHMENT',
      message: 'Attached file could not be read as a valid image or PDF. Please check the file and try again.',
    };
  }

  if (mime === 'application/pdf') {
    const pdf = inspectPdfStructure(bytes);
    if (pdf.encrypted) {
      return {
        ok: false,
        code: 'ENCRYPTED_PDF',
        message: 'Password-protected or encrypted PDFs cannot be scanned automatically.',
      };
    }
    if (pdf.estimatedPages > MAX_PDF_PAGES) {
      return {
        ok: false,
        code: 'PDF_TOO_MANY_PAGES',
        message: `PDF exceeds the ${MAX_PDF_PAGES}-page automated scan limit. Please upload a shorter document.`,
      };
    }
    return { ok: true, pageCount: pdf.estimatedPages };
  }

  if (mime.startsWith('image/')) {
    const dims = parseImageDimensions(bytes, mime);
    if (dims) {
      if (
        dims.width === 0 ||
        dims.height === 0 ||
        dims.width > MAX_IMAGE_DIMENSION ||
        dims.height > MAX_IMAGE_DIMENSION ||
        dims.width * dims.height > MAX_IMAGE_PIXELS
      ) {
        return {
          ok: false,
          code: 'IMAGE_TOO_LARGE',
          message: 'Image dimensions exceed safe automated scanning limits. Please upload a smaller image.',
        };
      }
      return { ok: true, width: dims.width, height: dims.height };
    }
  }

  return { ok: true };
}
