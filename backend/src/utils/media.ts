export const SUPPORTED_MANUAL_MEDIA_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif',
  'application/pdf',
]);

export const MAX_MANUAL_ATTACHMENT_BYTES = 12 * 1024 * 1024; // 12 MB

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
