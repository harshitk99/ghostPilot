import next from 'eslint-config-next';

export default [
  { ignores: ['out/**', '.next/**', 'src-tauri/**', 'ops/**', 'node_modules/**'] },
  ...(Array.isArray(next) ? next : [next]),
];
