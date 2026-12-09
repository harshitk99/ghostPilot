import type { NextConfig } from 'next';

// Tauri loads a static export from ../out (see src-tauri/tauri.conf.json).
const nextConfig: NextConfig = {
  output: 'export',
  images: { unoptimized: true },
  trailingSlash: true,
  reactStrictMode: true,
};

export default nextConfig;
