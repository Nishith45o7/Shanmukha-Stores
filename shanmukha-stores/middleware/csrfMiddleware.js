const crypto = require("crypto");

/**
 * Constant-time comparison of two strings.
 */
function tokensMatch(expected, provided) {
  if (!expected || !provided || typeof expected !== "string" || typeof provided !== "string") {
    return false;
  }
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(provided, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Validates CSRF token from header or parsed request body against session token.
 */
function verifyCsrf(req, res, next) {
  const sessionToken = req.session && req.session.csrfToken;
  const headerToken = req.get("x-csrf-token") || req.get("csrf-token");
  const bodyToken = req.body && typeof req.body._csrf === "string" ? req.body._csrf : null;
  const providedToken = headerToken || bodyToken;

  if (tokensMatch(sessionToken, providedToken)) {
    return next();
  }

  const accept = req.get("accept") || "";
  const isApi = req.xhr || accept.includes("application/json") || req.originalUrl.includes("/api/");
  if (isApi) {
    return res.status(403).json({
      ok: false,
      success: false,
      error: "Invalid or missing CSRF token. Please refresh the page and try again.",
      message: "Invalid or missing CSRF token. Please refresh the page and try again.",
    });
  }

  return res.status(403).render("errors/404", {
    title: "Forbidden (403) - Invalid CSRF Token",
    user: res.locals.user || null,
  });
}

/**
 * Global CSRF protection middleware for state-changing requests.
 * Multipart forms without an X-CSRF-Token header defer validation to per-route verifyCsrf after multer.
 */
function globalCsrfProtection(req, res, next) {
  const method = (req.method || "GET").toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
    return next();
  }

  if (req.originalUrl && req.originalUrl.startsWith("/api/webhooks")) {
    return next();
  }

  const contentType = req.get("content-type") || "";
  const hasHeaderToken = Boolean(req.get("x-csrf-token") || req.get("csrf-token"));
  if (contentType.toLowerCase().includes("multipart/form-data") && !hasHeaderToken) {
    return next();
  }

  return verifyCsrf(req, res, next);
}

module.exports = {
  verifyCsrf,
  globalCsrfProtection,
};
