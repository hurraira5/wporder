import { NextRequest, NextResponse } from "next/server";
import type { TenantIdentity } from "@/lib/tenant/types";
import {
  normalizeHost,
  isPlatformDomain,
  extractSlugFromPlatformHost,
  resolveTenantEdge,
} from "@/lib/tenant/resolve";

/**
 * ─── Edge Middleware ─────────────────────────────────────────────────
 *
 * Runs on EVERY request (except static assets / API) at the Edge.
 *
 * Responsibilities:
 * 1. Resolve which tenant this request belongs to.
 * 2. Set `x-tenant-id` and `x-tenant-slug` headers so downstream
 *    pages/layouts can fetch the full tenant config without re-resolving.
 * 3. Rewrite to error pages for unknown or suspended tenants.
 *
 * CACHING STRATEGY:
 * ───────────────────────────────
 * Uses `@upstash/redis` for sub-millisecond lookups at the Edge.
 * The backend populates Redis on tenant create/update via a webhook.
 * This middleware falls back to the API only on cache miss, then
 * populates the cache for subsequent requests.
 * ─────────────────────────────────────────────────────────────────────
 */

export async function proxy(request: NextRequest) {
  const rawHost = request.headers.get("host") || "localhost";
  const hostname = normalizeHost(rawHost);
  const { pathname } = request.nextUrl;

  let tenant: TenantIdentity | null = null;

  if (isPlatformDomain(hostname)) {
    // ── Platform domain: resolve by slug (subdomain or path) ──
    const slug = extractSlugFromPlatformHost(hostname, pathname);

    if (!slug) {
      // No slug could be determined — show the not-found page
      // (e.g. bare "myplatform.com" with no path)
      const url = request.nextUrl.clone();
      url.pathname = "/not-found-tenant";
      return NextResponse.rewrite(url, { status: 404 });
    }

    tenant = await resolveTenantEdge(slug, false);
  } else {
    // ── Custom domain: resolve by exact domain match ──
    tenant = await resolveTenantEdge(hostname, true);

    // Security: custom domain must be verified before serving content
    if (tenant && !tenant.domainVerified) {
      tenant = null;
    }
  }

  // ── No tenant found → 404 ──
  if (!tenant) {
    const url = request.nextUrl.clone();
    url.pathname = "/not-found-tenant";
    return NextResponse.rewrite(url, { status: 404 });
  }

  // ── Tenant suspended → suspended page ──
  if (tenant.status !== "ACTIVE") {
    const url = request.nextUrl.clone();
    url.pathname = "/tenant-suspended";
    const response = NextResponse.rewrite(url);
    response.headers.set("x-tenant-id", tenant.id);
    response.headers.set("x-tenant-slug", tenant.slug);
    response.headers.set("x-tenant-locale", tenant.defaultLocale);
    response.headers.set("x-tenant-rtl", tenant.isRtl ? "1" : "0");
    return response;
  }

  // ── Tenant resolved successfully → pass identity downstream ──
  const response = NextResponse.next();
  response.headers.set("x-tenant-id", tenant.id);
  response.headers.set("x-tenant-slug", tenant.slug);
  response.headers.set("x-tenant-locale", tenant.defaultLocale);
  response.headers.set("x-tenant-rtl", tenant.isRtl ? "1" : "0");

  return response;
}

export const config = {
  matcher: [
    /*
     * Match all paths EXCEPT:
     * - API routes (handled separately)
     * - Next.js internals (_next/static, _next/image)
     * - Static files (favicon, robots, sitemap — handled by dynamic routes)
     */
    "/((?!api|_next/static|_next/image|favicon\\.ico).*)",
  ],
};
