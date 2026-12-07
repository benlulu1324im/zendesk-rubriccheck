import { isValidZendeskSubdomain } from '@rubriccheck/shared';
import type { AppConfig } from '../config.js';
import { decodeJwtPayloadUnsafe, verifyRs256Jwt } from '../utils/crypto.js';

export interface VerifiedZafContext {
  subdomain: string;
  userId: string;
  email: string;
  name: string;
}

interface CachedKey {
  pem: string;
  fetchedAt: number;
}

const KEY_CACHE_TTL_MS = 60 * 60 * 1000;

export class ZafAuthService {
  private readonly keyCache = new Map<string, CachedKey>();

  constructor(
    private readonly config: AppConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private extractSubdomainFromClaims(claims: Record<string, unknown>): string {
    const iss = String(claims.iss ?? '').trim();
    // Zendesk ZAF signedUrls JWT iss is either "{subdomain}.zendesk.com" or "https://{subdomain}.zendesk.com"
    const match = iss.match(/^(?:https?:\/\/)?([a-z0-9-]+)\.zendesk\.com(?:\/|$)/i);
    if (match) {
      const candidate = match[1].toLowerCase();
      if (isValidZendeskSubdomain(candidate)) return candidate;
    }
    if (typeof claims.subdomain === 'string') {
      const candidate = claims.subdomain.trim().toLowerCase();
      if (isValidZendeskSubdomain(candidate)) return candidate;
    }
    throw new Error('Unable to determine Zendesk subdomain from ZAF JWT');
  }

  private getConfiguredAppIds(): string[] {
    return this.config.zendeskAppId
      .split(',')
      .map((id) => id.trim())
      .filter((id) => /^\d+$/.test(id));
  }

  private async getPublicKeyPem(
    subdomain: string,
    appId: string,
    forceRefresh = false,
  ): Promise<string> {
    const cacheKey = `${subdomain}:${appId}`;
    const cached = this.keyCache.get(cacheKey);
    if (!forceRefresh && cached && Date.now() - cached.fetchedAt < KEY_CACHE_TTL_MS) {
      return cached.pem;
    }

    const url = `https://${subdomain}.zendesk.com/api/v2/apps/${encodeURIComponent(appId)}/public_key.pem`;
    const res = await this.fetchImpl(url, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) {
      throw new Error(`Failed to fetch Zendesk app public key for app ${appId} (${res.status})`);
    }
    const pem = await res.text();
    this.keyCache.set(cacheKey, { pem, fetchedAt: Date.now() });
    return pem;
  }

  async verifySignedUrlJwt(token: string): Promise<VerifiedZafContext> {
    const unverified = decodeJwtPayloadUnsafe<Record<string, unknown>>(token);
    const subdomain = this.extractSubdomainFromClaims(unverified);
    const appIds = this.getConfiguredAppIds();
    if (appIds.length === 0) {
      throw new Error('ZENDESK_APP_ID is required to verify ZAF signedUrls JWT');
    }

    let verified: Record<string, unknown> | null = null;
    let lastError: unknown = null;

    for (const appId of appIds) {
      try {
        const pem = await this.getPublicKeyPem(subdomain, appId, false);
        verified = verifyRs256Jwt(token, pem);
        break;
      } catch (firstErr) {
        try {
          // Retry once with a fresh public key in case of key rotation
          const freshPem = await this.getPublicKeyPem(subdomain, appId, true);
          verified = verifyRs256Jwt(token, freshPem);
          break;
        } catch (secondErr) {
          lastError = secondErr ?? firstErr;
        }
      }
    }

    if (!verified) {
      throw lastError instanceof Error
        ? lastError
        : new Error('Unable to verify Zendesk signedUrls JWT');
    }

    return {
      subdomain,
      userId: String(verified.sub ?? 'unknown'),
      email: String(verified.email ?? ''),
      name: String(verified.name ?? 'Zendesk Agent'),
    };
  }
}
