import qrcode from 'qrcode-generator';
import type { Env } from './types';

export interface ZraSmartInvoiceProfile {
  legalName: string | null;
  pacraRegNo: string | null;
  tpin: string | null;
  mode: 'mock' | 'sandbox' | 'production';
}

export interface FiscalDocument {
  type: 'invoice' | 'receipt';
  documentNumber: string;
  issueDate: string;
  tenantName: string;
  roomNumber: string | null;
  currencyCode: 'ZMW';
  subtotalNgwee: number;
  vatAmountNgwee: number;
  totalNgwee: number;
  lines: Array<{ description: string; amountNgwee: number; vatAmountNgwee: number }>;
}

export interface FiscalizationFields {
  sdcId: string;
  fiscalInvoiceNumber: string;
  fiscalSignature: string;
  vsdcTimestamp: string;
  zraQrUrl: string;
}

export type FiscalizationResult =
  | { mode: 'mock'; fiscalized: false }
  | { mode: 'sandbox' | 'production'; fiscalized: true; fields: FiscalizationFields };

function requiredField(value: unknown, name: string, maxLength: number): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > maxLength) {
    throw new Error(`VSDC response has an invalid ${name}`);
  }
  return value.trim();
}

function validateHttpsUrl(value: unknown, name: string): string {
  const raw = requiredField(value, name, 2048);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`VSDC response has an invalid ${name}`);
  }
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new Error(`VSDC ${name} must be an HTTPS URL`);
  }
  return url.toString();
}

function validateProviderFields(data: unknown): FiscalizationFields {
  if (!data || typeof data !== 'object') {
    throw new Error('VSDC returned an invalid response');
  }
  const response = data as Record<string, unknown>;
  if (response.status !== 'fiscalized') {
    throw new Error('VSDC did not confirm fiscalization');
  }
  const timestamp = requiredField(response.vsdcTimestamp, 'VSDC timestamp', 64);
  if (!Number.isFinite(Date.parse(timestamp))) {
    throw new Error('VSDC response has an invalid VSDC timestamp');
  }
  return {
    sdcId: requiredField(response.sdcId, 'SDC ID', 128),
    fiscalInvoiceNumber: requiredField(response.fiscalInvoiceNumber, 'fiscal invoice number', 128),
    fiscalSignature: requiredField(response.fiscalSignature, 'fiscal signature', 2048),
    vsdcTimestamp: new Date(timestamp).toISOString(),
    zraQrUrl: validateHttpsUrl(response.zraQrUrl, 'QR URL'),
  };
}

export class ZraSmartInvoiceService {
  constructor(private readonly env: Env) {}

  async fiscalize(
    profile: ZraSmartInvoiceProfile,
    document: FiscalDocument
  ): Promise<FiscalizationResult> {
    if (profile.mode === 'mock') {
      return { mode: 'mock', fiscalized: false };
    }

    if (!profile.legalName || !profile.tpin || !/^\d{10}$/.test(profile.tpin)) {
      throw new Error('Complete the landlord legal name and 10-digit TPIN before fiscalizing');
    }

    const endpoint = profile.mode === 'sandbox'
      ? this.env.ZRA_VSDC_SANDBOX_URL
      : this.env.ZRA_VSDC_PRODUCTION_URL;
    const apiKey = profile.mode === 'sandbox'
      ? this.env.ZRA_VSDC_SANDBOX_API_KEY
      : this.env.ZRA_VSDC_PRODUCTION_API_KEY;
    if (!endpoint || !apiKey) {
      throw new Error(`ZRA VSDC ${profile.mode} endpoint and API key must be configured`);
    }

    const endpointUrl = validateHttpsUrl(endpoint, 'endpoint');
    const response = await fetch(endpointUrl, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
        'Idempotency-Key': `${document.type}:${document.documentNumber}`,
      },
      body: JSON.stringify({
        document,
        taxpayer: {
          legalName: profile.legalName,
          pacraRegNo: profile.pacraRegNo,
          tpin: profile.tpin,
        },
      }),
      signal: AbortSignal.timeout(15000),
    });

    if (!response.ok) {
      throw new Error(`ZRA VSDC request failed (HTTP ${response.status})`);
    }

    let data: unknown;
    try {
      data = await response.json();
    } catch {
      throw new Error('ZRA VSDC returned invalid JSON');
    }

    return {
      mode: profile.mode,
      fiscalized: true,
      fields: validateProviderFields(data),
    };
  }
}

export function createZraQrDataUri(qrUrl: string): string {
  const officialUrl = validateHttpsUrl(qrUrl, 'QR URL');
  const qr = qrcode(0, 'M');
  qr.addData(officialUrl);
  qr.make();
  const svg = qr.createSvgTag(4, 4);
  return `data:image/svg+xml;base64,${btoa(svg)}`;
}
