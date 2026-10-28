import type { InkOperation } from '@chakchak/contracts';

/**
 * IndexedDB 아웃박스 (04 §3). 서버 ACK를 받지 못한 operation과 이 기기의 clientId·clientSeq를 문서별로 보관한다.
 * 서버 원장이 아니라 네트워크 단절·탭 종료 시의 임시 복사본이다(INK-05). ACK된 op는 제거한다.
 * IndexedDB를 쓸 수 없는 환경(사생활 보호 모드 등)에서는 null을 돌려주고 호출자가 메모리로만 동작한다.
 */
export interface OutboxRecord {
  documentId: string;
  clientId: string;
  clientSeq: number;
  pending: InkOperation[];
  updatedAt: number;
}

const DB_NAME = 'chakchak-ink';
const STORE = 'outbox';
let dbPromise: Promise<IDBDatabase | null> | null = null;

function openDb(): Promise<IDBDatabase | null> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    try {
      if (typeof indexedDB === 'undefined') return resolve(null);
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE))
          db.createObjectStore(STORE, { keyPath: 'documentId' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}

function tx<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T | null> {
  return openDb().then(
    (db) =>
      new Promise<T | null>((resolve) => {
        if (!db) return resolve(null);
        try {
          const t = db.transaction(STORE, mode);
          const req = run(t.objectStore(STORE));
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => resolve(null);
        } catch {
          resolve(null);
        }
      }),
  );
}

export function loadOutbox(documentId: string): Promise<OutboxRecord | null> {
  return tx<OutboxRecord | undefined>('readonly', (s) => s.get(documentId)).then((r) => r ?? null);
}

export async function saveOutbox(rec: OutboxRecord): Promise<boolean> {
  const r = await tx('readwrite', (s) => s.put({ ...rec, updatedAt: Date.now() }));
  return r !== null;
}

export async function clearOutbox(documentId: string): Promise<void> {
  await tx('readwrite', (s) => s.delete(documentId));
}
