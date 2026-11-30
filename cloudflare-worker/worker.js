const ORIGIN = "https://rubriccheck-docs.pages.dev";

const EXTENSIONLESS_ALIASES = {
  "/pricing": "/pricing.html",
  "/pricing/": "/pricing.html",
  "/privacy": "/privacy.html",
  "/privacy/": "/privacy.html",
  "/terms": "/terms.html",
  "/terms/": "/terms.html",
  "/support": "/support.html",
  "/support/": "/support.html",
};

export default {
  async fetch(request) {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method Not Allowed", { status: 405 });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/rubriccheck") {
      return Response.redirect(url.origin + "/rubriccheck/", 301);
    }

    if (!path.startsWith("/rubriccheck/")) {
      return fetch(request);
    }

    let upstreamPath = path.slice("/rubriccheck".length);
    if (Object.prototype.hasOwnProperty.call(EXTENSIONLESS_ALIASES, upstreamPath)) {
      upstreamPath = EXTENSIONLESS_ALIASES[upstreamPath];
    }

    const upstreamUrl = ORIGIN + upstreamPath + url.search;
    const upstreamRes = await fetch(upstreamUrl, {
      method: request.method,
      headers: {
        "Accept": request.headers.get("Accept") || "*/*",
        "Accept-Encoding": request.headers.get("Accept-Encoding") || "gzip, br",
      },
      redirect: "follow",
    });

    const headers = new Headers(upstreamRes.headers);
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
    headers.set("X-Frame-Options", "SAMEORIGIN");

    return new Response(request.method === "HEAD" ? null : upstreamRes.body, {
      status: upstreamRes.status,
      statusText: upstreamRes.statusText,
      headers,
    });
  },
};
