import type { NextConfig } from "next";
const nextConfig: NextConfig = {
  poweredByHeader: false,
  distDir: process.env.NEXT_DIST_DIR ?? ".next",
  async rewrites() {
    const apiOrigin = process.env.WORKSPHERE_API_ORIGIN ??
      (process.env.NODE_ENV === "production" ? undefined : "http://127.0.0.1:4000");
    if (!apiOrigin) throw new Error("WORKSPHERE_API_ORIGIN must be configured for production.");
    let parsed: URL;
    try {
      parsed = new URL(apiOrigin);
    } catch {
      throw new Error("WORKSPHERE_API_ORIGIN must be an exact API origin; production requires HTTPS.");
    }
    if (parsed.origin !== apiOrigin || parsed.pathname !== "/" || parsed.search || parsed.hash ||
        (process.env.NODE_ENV === "production" && parsed.protocol !== "https:")) {
      throw new Error("WORKSPHERE_API_ORIGIN must be an exact API origin; production requires HTTPS.");
    }
    return [{ source: "/api/v1/:path*", destination: `${apiOrigin}/api/v1/:path*` }];
  },
};
export default nextConfig;
