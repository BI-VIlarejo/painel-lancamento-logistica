/**
 * Persistência local do terminal do ônibus no navegador.
 *
 * - `localStorage`: armazena o token opaco do terminal pareado e o cache do último
 *   contexto operacional (rotas/veículo/viagem aberta) para inicialização offline;
 * - `IndexedDB` (`vilarejo-onibus-offline`): fila transacional FIFO com `chave_idempotencia`
 *   para sincronizar aberturas, embarques e encerramentos quando a conexão retornar.
 */

import type { OnibusTerminalContext, OnibusTerminalSyncItem } from "./types";

const TERMINAL_TOKEN_KEY = "vilarejo:onibus:terminal-token:v1";
const TERMINAL_CONTEXT_CACHE_KEY = "vilarejo:onibus:terminal-context-cache:v1";

const IDB_NAME = "vilarejo-onibus-offline";
const IDB_VERSION = 1;
const IDB_STORE = "queue";
const IDB_OPEN_TIMEOUT_MS = 5000;

type QueuedRecord = {
  seq?: number;
  chave_idempotencia: string;
  payload: OnibusTerminalSyncItem;
};

let memoryFallbackQueue: QueuedRecord[] = [];

export function getTerminalToken(): string | null {
  try {
    return window.localStorage.getItem(TERMINAL_TOKEN_KEY);
  } catch {
    return null;
  }
}

export function setTerminalToken(token: string): void {
  try {
    window.localStorage.setItem(TERMINAL_TOKEN_KEY, token);
  } catch {
    throw new Error(
      "Não foi possível salvar a credencial neste navegador. Desative a navegação anônima ou libere espaço de armazenamento.",
    );
  }
}

export function clearCachedTerminalContext(): void {
  try {
    window.localStorage.removeItem(TERMINAL_CONTEXT_CACHE_KEY);
  } catch {
    // Ignora erro de storage indisponível
  }
}

export function clearTerminalToken(): void {
  try {
    window.localStorage.removeItem(TERMINAL_TOKEN_KEY);
    window.localStorage.removeItem(TERMINAL_CONTEXT_CACHE_KEY);
  } catch {
    // Ignora erro de storage indisponível
  }
}

export function saveCachedTerminalContext(context: OnibusTerminalContext): void {
  try {
    window.localStorage.setItem(TERMINAL_CONTEXT_CACHE_KEY, JSON.stringify(context));
  } catch {
    // Ignora quota
  }
}

export function loadCachedTerminalContext(): OnibusTerminalContext | null {
  try {
    const raw = window.localStorage.getItem(TERMINAL_CONTEXT_CACHE_KEY);
    return raw ? (JSON.parse(raw) as OnibusTerminalContext) : null;
  } catch {
    return null;
  }
}

function openOfflineDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (db: IDBDatabase | null) => {
      if (settled) {
        db?.close();
        return;
      }
      settled = true;
      window.clearTimeout(timer);
      resolve(db);
    };
    const timer = window.setTimeout(() => finish(null), IDB_OPEN_TIMEOUT_MS);
    try {
      const request = indexedDB.open(IDB_NAME, IDB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          const store = db.createObjectStore(IDB_STORE, { keyPath: "seq", autoIncrement: true });
          store.createIndex("by_key", "chave_idempotencia", { unique: true });
        }
      };
      request.onsuccess = () => finish(request.result);
      request.onerror = () => finish(null);
      request.onblocked = () => finish(null);
    } catch {
      finish(null);
    }
  });
}

export async function enqueueOfflineItem(item: OnibusTerminalSyncItem): Promise<number> {
  const db = await openOfflineDb();
  if (!db) {
    if (!memoryFallbackQueue.some((entry) => entry.chave_idempotencia === item.chave_idempotencia)) {
      memoryFallbackQueue.push({
        seq: memoryFallbackQueue.length + 1,
        chave_idempotencia: item.chave_idempotencia,
        payload: item,
      });
    }
    return memoryFallbackQueue.length;
  }

  return new Promise<number>((resolve, reject) => {
    let settled = false;
    const safeResolve = (value: number) => {
      if (settled) return;
      settled = true;
      db.close();
      resolve(value);
    };
    const safeReject = (err: Error) => {
      if (settled) return;
      settled = true;
      db.close();
      reject(err);
    };
    try {
      const tx = db.transaction(IDB_STORE, "readwrite");
      const store = tx.objectStore(IDB_STORE);
      store.add({
        chave_idempotencia: item.chave_idempotencia,
        payload: item,
      } satisfies QueuedRecord);
      const countReq = store.count();
      let total = 0;
      countReq.onsuccess = () => {
        total = countReq.result;
      };
      tx.oncomplete = () => safeResolve(total);
      tx.onerror = () =>
        safeReject(tx.error ?? new Error("Falha ao gravar registro na fila offline."));
      tx.onabort = () =>
        safeReject(
          tx.error ??
            new Error("Armazenamento offline cheio ou interrompido. Libere espaço no aparelho."),
        );
    } catch (err: unknown) {
      safeReject(
        err instanceof Error ? err : new Error("Falha ao abrir transação na fila offline."),
      );
    }
  });
}

export async function listOfflineQueue(): Promise<OnibusTerminalSyncItem[]> {
  const db = await openOfflineDb();
  if (!db) {
    return memoryFallbackQueue.map((entry) => entry.payload);
  }

  return new Promise<OnibusTerminalSyncItem[]>((resolve) => {
    let settled = false;
    const finish = (items: OnibusTerminalSyncItem[]) => {
      if (settled) return;
      settled = true;
      db.close();
      resolve(items);
    };
    try {
      const tx = db.transaction(IDB_STORE, "readonly");
      const store = tx.objectStore(IDB_STORE);
      const req = store.getAll();
      req.onsuccess = () => {
        const records = (req.result as QueuedRecord[]).sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
        finish(records.map((record) => record.payload));
      };
      req.onerror = () => finish([]);
      tx.onerror = () => finish([]);
      tx.onabort = () => finish([]);
    } catch {
      finish([]);
    }
  });
}

export async function removeOfflineItems(keys: string[]): Promise<number> {
  if (keys.length === 0) return countOfflineQueue();
  const keySet = new Set(keys);
  const db = await openOfflineDb();
  if (!db) {
    memoryFallbackQueue = memoryFallbackQueue.filter((entry) => !keySet.has(entry.chave_idempotencia));
    return memoryFallbackQueue.length;
  }

  return new Promise<number>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      db.close();
      void countOfflineQueue().then(resolve);
    };
    try {
      const tx = db.transaction(IDB_STORE, "readwrite");
      const store = tx.objectStore(IDB_STORE);
      const cursorReq = store.openCursor();
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (cursor) {
          const record = cursor.value as QueuedRecord;
          if (keySet.has(record.chave_idempotencia)) {
            cursor.delete();
          }
          cursor.continue();
        }
      };
      tx.oncomplete = finish;
      tx.onerror = finish;
      tx.onabort = finish;
    } catch {
      finish();
    }
  });
}

export async function clearOfflineQueue(): Promise<void> {
  memoryFallbackQueue = [];
  const db = await openOfflineDb();
  if (!db) return;

  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      db.close();
      resolve();
    };
    try {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).clear();
      tx.oncomplete = finish;
      tx.onerror = finish;
      tx.onabort = finish;
    } catch {
      finish();
    }
  });
}

export async function countOfflineQueue(): Promise<number> {
  const db = await openOfflineDb();
  if (!db) return memoryFallbackQueue.length;

  return new Promise<number>((resolve) => {
    let settled = false;
    const finish = (count: number) => {
      if (settled) return;
      settled = true;
      db.close();
      resolve(count);
    };
    try {
      const tx = db.transaction(IDB_STORE, "readonly");
      const req = tx.objectStore(IDB_STORE).count();
      req.onsuccess = () => finish(req.result);
      req.onerror = () => finish(0);
      tx.onerror = () => finish(0);
      tx.onabort = () => finish(0);
    } catch {
      finish(0);
    }
  });
}
