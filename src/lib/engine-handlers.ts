// Connects UI store placeholders (files panel, history, delete-all) to the real engine services.
// Call installEngineHandlers() once per window (overlay, settings, history). Safe to call twice.
// Owned by the root coordinator.
import { isTauri } from './native';

let installing: Promise<void> | null = null;

export function installEngineHandlers(): Promise<void> {
  if (!isTauri()) return Promise.resolve();
  installing ??= install().catch((err) => {
    installing = null; // allow a retry on the next mount
    console.warn('[engine-handlers] install failed', err);
  });
  return installing;
}

async function install(): Promise<void> {

  const [{ getServices }, { useFiles }, { useHistory }, { pickFiles }] = await Promise.all([
    import('@/engine/session'),
    import('@/stores/files'),
    import('@/stores/history'),
    import('./tauri-files'),
  ]);

  // resolve per call: getServices() resets after a failure, so a later call can retry

  const refreshFiles = async () => {
    const { knowledge } = await getServices();
    useFiles.getState().setFiles(await knowledge.listFiles());
  };

  useFiles.getState().setHandlers({
    onAddFiles: async () => {
      const paths = await pickFiles();
      const { knowledge } = await getServices();
      for (const path of paths) {
        useFiles.getState().setIndexing(path, 'indexing');
        try {
          const f = await knowledge.indexFile(path);
          useFiles.getState().upsertFile(f);
          useFiles.getState().setIndexing(path, null);
        } catch (err) {
          useFiles.getState().setIndexing(path, 'error', err instanceof Error ? err.message : String(err));
        }
      }
      await refreshFiles();
    },
    onRemoveFile: async (file) => {
      const { knowledge } = await getServices();
      await knowledge.removeFile(file.id);
      useFiles.getState().removeFile(file.path);
    },
  });

  useHistory.getState().setLoader(async () => {
    const { repo } = await getServices();
    const rows = await repo.listSessions(100);
    return rows.map((r) => ({
      id: r.id,
      title: r.title ?? new Date(r.startedAt).toLocaleString(),
      startedAt: r.startedAt,
      endedAt: r.endedAt,
      summary: r.summary,
    }));
  });

  useHistory.getState().setDeleteAllData(async () => {
    const { repo } = await getServices();
    await repo.deleteAll();
    useFiles.getState().setFiles([]);
  });

  await refreshFiles().catch((err) => console.warn('[engine-handlers] listFiles failed', err));
}
