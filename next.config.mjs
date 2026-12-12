import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { version } = require('./package.json')

/** @type {import('next').NextConfig} */
const nextConfig = {
  // Upgrade de seguridad automático (Next 16.5+): mantiene la app en la
  // última versión con parches de seguridad.
  experimental: {
    agentUpgrade: 'security',
  },
  output: 'export',
  trailingSlash: true,
  assetPrefix: './',
  typescript: {
    ignoreBuildErrors: true,
  },
  images: {
    unoptimized: true,
  },
  env: {
    // La versión de la app sale de package.json: un solo sitio que actualizar.
    NEXT_PUBLIC_APP_VERSION: version,
  },
}

export default nextConfig
