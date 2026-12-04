import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  devIndicators: false,
  // libsql ships native bindings; keep it out of the server bundle.
  serverExternalPackages: ["@libsql/client", "libsql"],
};

export default nextConfig;
