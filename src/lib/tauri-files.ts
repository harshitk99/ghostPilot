// File access for the knowledge service: read bytes via plugin-fs, pick files via plugin-dialog.
import { readFile } from '@tauri-apps/plugin-fs';
import { open } from '@tauri-apps/plugin-dialog';

export const SUPPORTED_EXTENSIONS = ['pdf', 'docx', 'txt', 'md'] as const;

export async function readFileBytes(path: string): Promise<Uint8Array> {
  return readFile(path);
}

/** Opens the native multi-select picker. Returns [] when the user cancels. */
export async function pickFiles(): Promise<string[]> {
  const picked = await open({
    multiple: true,
    directory: false,
    title: 'Add files to GhostPilot',
    filters: [
      { name: 'Documents', extensions: [...SUPPORTED_EXTENSIONS] },
      { name: 'PDF', extensions: ['pdf'] },
      { name: 'Word', extensions: ['docx'] },
      { name: 'Text / Markdown', extensions: ['txt', 'md'] },
    ],
  });
  if (picked == null) return [];
  return Array.isArray(picked) ? picked : [picked];
}
