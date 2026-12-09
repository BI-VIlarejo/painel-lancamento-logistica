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
  window.localStorage.setItem(TERMINAL_TOKEN_KEY, token);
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
    try {
      const request = indexedDB.open(IDB_NAME, IDB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          const store = db.createObjectStore(IDB_STORE, { keyPath: "seq", autoIncrement: true });
          store.createIndex("by_key", "chave_idempotencia", { unique: true });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
    } catch {
      resolve(null);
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
    tx.oncomplete = () => {
      db.close();
      resolve(total);
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error ?? new Error("Falha ao gravar registro na fila offline."));
    };
  });
}

export async function listOfflineQueue(): Promise<OnibusTerminalSyncItem[]> {
  const db = await openOfflineDb();
  if (!db) {
    return memoryFallbackQueue.map((entry) => entry.payload);
  }

  return new Promise<OnibusTerminalSyncItem[]>((resolve) => {
    const tx = db.transaction(IDB_STORE, "readonly");
    const store = tx.objectStore(IDB_STORE);
    const req = store.getAll();
    req.onsuccess = () => {
      const records = (req.result as QueuedRecord[]).sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
      db.close();
      resolve(records.map((record) => record.payload));
    };
    req.onerror = () => {
      db.close();
      resolve([]);
    };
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
    tx.oncomplete = async () => {
      db.close();
      resolve(await countOfflineQueue());
    };
    tx.onerror = async () => {
      db.close();
      resolve(await countOfflineQueue());
    };
  });
}

export async function countOfflineQueue(): Promise<number> {
  const db = await openOfflineDb();
  if (!db) return memoryFallbackQueue.length;

  return new Promise<number>((resolve) => {
    const tx = db.transaction(IDB_STORE, "readonly");
    const req = tx.objectStore(IDB_STORE).count();
    req.onsuccess = () => {
      db.close();
      resolve(req.result);
    };
    req.onerror = () => {
      db.close();
      resolve(0);
    };
  });
}
