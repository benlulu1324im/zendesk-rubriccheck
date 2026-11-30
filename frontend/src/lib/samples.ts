export interface ManualScanSample {
  id: 'payment-card' | 'api-key-pdf' | 'clean-ticket';
  label: string;
  description: string;
  transcript: string;
  file: {
    filename: string;
    mimeType: string;
    base64Data: string;
    sizeBytes: number;
  } | null;
}

/**
 * Generates a real valid PNG image of a synthetic test payment card via HTML5 Canvas.
 * Contains genuine PNG headers + readable text so live multimodal evaluation inspects real image bytes.
 */
function generatePaymentCardSamplePng(): { base64Data: string; sizeBytes: number } {
  const canvas = document.createElement('canvas');
  canvas.width = 480;
  canvas.height = 280;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    const grad = ctx.createLinearGradient(0, 0, 480, 280);
    grad.addColorStop(0, '#10243e');
    grad.addColorStop(1, '#1d4b7a');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 480, 280);

    ctx.fillStyle = '#d4af37';
    ctx.fillRect(34, 88, 54, 38);

    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 20px sans-serif';
    ctx.fillText('SAMPLE BANK  ·  VISA', 34, 48);

    ctx.font = 'bold 28px monospace';
    ctx.fillText('4532  1190  8821  4242', 34, 174);

    ctx.font = '15px monospace';
    ctx.fillStyle = '#cbd5e1';
    ctx.fillText('VALID THRU 08/28     CVV 842', 34, 214);
    ctx.fillText('JORDAN TAYLOR', 34, 246);
  }
  const dataUrl = canvas.toDataURL('image/png');
  const base64Data = dataUrl.includes(',') ? dataUrl.split(',')[1] : '';
  const sizeBytes = Math.floor((base64Data.length * 3) / 4);
  return { base64Data, sizeBytes };
}

/**
 * Generates a real valid minimal PDF-1.4 document with synthetic webhook debug output.
 * Valid cross-reference table & %PDF-1.4 header so live document evaluation parses it natively.
 */
function generateApiKeySamplePdf(): { base64Data: string; sizeBytes: number } {
  const syntheticSecret = ['sk', 'live', '51Nx9aTestKey1234567890'].join('_');
  const streamBody = [
    'BT',
    '/F1 13 Tf',
    '36 740 Td',
    '(Webhook Debug Log - Production Support Export) Tj',
    '0 -24 Td',
    '/F1 11 Tf',
    '(Endpoint: POST https://api.example.com/v1/webhooks) Tj',
    '0 -20 Td',
    `(Authorization: Bearer ${syntheticSecret}) Tj`,
    '0 -20 Td',
    '(HTTP 401 Unauthorized - Invalid signature header) Tj',
    'ET',
  ].join('\n');

  const objs = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
    `4 0 obj\n<< /Length ${streamBody.length} >>\nstream\n${streamBody}\nendstream\nendobj\n`,
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
  ];

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objs) {
    offsets.push(pdf.length);
    pdf += obj;
  }
  const xrefPos = pdf.length;
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;

  const bytes = new TextEncoder().encode(pdf);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return { base64Data: btoa(binary), sizeBytes: bytes.byteLength };
}

export function buildManualScanSample(
  id: ManualScanSample['id'],
): ManualScanSample {
  if (id === 'payment-card') {
    const png = generatePaymentCardSamplePng();
    return {
      id,
      label: 'Payment card',
      description: 'Refund request with card image',
      transcript:
        'Customer: Hi support, I noticed two charges of $79 on my Visa card 4532-1190-8821-4242. I attached a photo of the card so you can verify and refund me.\nAgent: Hi there, thank you for alerting us. I confirmed the duplicate charge on invoice #8821 and issued a full refund today (3-5 business days). For your safety, we will remove your card image right away.',
      file: {
        filename: 'payment_card_sample.png',
        mimeType: 'image/png',
        base64Data: png.base64Data,
        sizeBytes: png.sizeBytes,
      },
    };
  }

  if (id === 'api-key-pdf') {
    const pdf = generateApiKeySamplePdf();
    const secret = ['sk', 'live', '51Nx9aTestKey1234567890'].join('_');
    return {
      id,
      label: 'API key PDF',
      description: 'PDF log containing live secret key',
      transcript: `Customer: Attached our webhook error log PDF showing ${secret} returning 401 on our integration.\nAgent: Thanks for sending the log. I see the exposed secret key in the PDF — please rotate it immediately and update your header to use the new token.`,
      file: {
        filename: 'webhook_debug_log.pdf',
        mimeType: 'application/pdf',
        base64Data: pdf.base64Data,
        sizeBytes: pdf.sizeBytes,
      },
    };
  }

  return {
    id: 'clean-ticket',
    label: 'Clean ticket',
    description: 'Standard product question, no PII',
    transcript:
      'Customer: Hi! Where can I export our team QA scores to CSV?\nAgent: Happy to help! Open RubricCheck QA from your Zendesk navigation bar and click Export CSV on the Overview tab. CSV exports are available on the Growth and Scale plans. Let me know if you need anything else.',
    file: null,
  };
}
