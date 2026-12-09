import next from 'eslint-config-next';

const config = [
  { ignores: ['out/**', '.next/**', 'src-tauri/**', 'ops/**', 'node_modules/**'] },
  ...(Array.isArray(next) ? next : [next]),
];

export default config;
