import type { Emitter, Listener } from './contracts';

/** Tiny typed emitter. Modules extend or compose it to implement the Emitter<E> contracts. */
export class TypedEmitter<E extends Record<string, unknown>> implements Emitter<E> {
  private listeners = new Map<keyof E, Set<Listener<never>>>();

  on<K extends keyof E>(event: K, fn: Listener<E[K]>): () => void {
    let set = this.listeners.get(event);
    if (!set) this.listeners.set(event, (set = new Set()));
    set.add(fn as Listener<never>);
    return () => set.delete(fn as Listener<never>);
  }

  emit<K extends keyof E>(event: K, payload: E[K]): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const fn of [...set]) {
      try {
        (fn as Listener<E[K]>)(payload);
      } catch (err) {
        console.error(`[emitter] listener for ${String(event)} threw`, err);
      }
    }
  }

  removeAll(): void {
    this.listeners.clear();
  }
}
