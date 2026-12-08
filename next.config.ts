import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // react-pdf and mongoose are Node libraries; load them at runtime instead of bundling.
  serverExternalPackages: ["@react-pdf/renderer", "mongoose"],
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
