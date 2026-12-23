import type { NextConfig } from "next";

/**
 * Invite codes travel in URL paths (/join/CODE) and in `?next=/join/CODE` on
 * /login and /signup, so those pages must not send the full URL as a Referer
 * to other origins (rooms/invite.md). /login and /signup get it
 * unconditionally: it costs nothing when `next` is not an invite.
 */
const REFERRER_SAME_ORIGIN = [{ key: "Referrer-Policy", value: "same-origin" }];
// Known gap: Next answers "/join/CODE/" with a 308 to "/join/CODE" before these
// rules apply, so that redirect has no Referrer-Policy (a "/join/:path*/" source
// doesn't help; verified on next dev 15.5). It redirects same-origin, and the
// page it lands on sends the header (rooms/invite.md).
const INVITE_REFERRER_SOURCES = ["/join", "/join/:path*", "/login", "/signup"];

/**
 * `npm run build:standalone` (#60, scripts/build-standalone.ts) sets
 * BJCP_STANDALONE=1; every other build, `next dev` and `next start` see the
 * config without it. The tracing root is pinned to this folder: in an agent
 * worktree under .claude/worktrees/, Next would otherwise take the outer
 * checkout's lockfile for the root and nest server.js under that path.
 *
 * The app uses no `next/image`, so the bundle turns the image optimizer off
 * (`/_next/image` answers 404 instead of running sharp) and its disk cache
 * (a `/_next/image` request would otherwise still create `.next/cache/images`
 * inside the bundle), and leaves out sharp, its native `@img/*` binaries and
 * typescript, which tracing would otherwise copy (about 28 MB).
 */
const STANDALONE: Partial<NextConfig> =
  process.env.BJCP_STANDALONE === "1"
    ? {
        output: "standalone",
        outputFileTracingRoot: __dirname,
        images: { unoptimized: true, maximumDiskCacheSize: 0 },
        outputFileTracingExcludes: {
          "*": ["node_modules/sharp/**", "node_modules/@img/**", "node_modules/typescript/**"],
        },
      }
    : {};

const nextConfig: NextConfig = {
  ...STANDALONE,
  experimental: {
    // The history import (#36) uploads a file of up to 3 MB through a server
    // action; the action checks that bound itself (HISTORY_FILE_MAX_BYTES).
    // The default limit is 1 MB. Never widen allowedOrigins here
    // (auth/sessions-and-login.md "CSRF").
    serverActions: { bodySizeLimit: "4mb" },
  },
  async headers() {
    return INVITE_REFERRER_SOURCES.map((source) => ({ source, headers: REFERRER_SAME_ORIGIN }));
  },
};

export default nextConfig;
