/** Posts being written, kept in this browser only, so that closing the page never loses anything. */
import type { Fields } from "./post";

export interface Draft {
  /** The file name of a post on GitHub, or `new-…`. */
  key: string;
  fields: Fields;
  body: string;
  /** Pictures that aren't on GitHub yet, by file name. */
  images: Record<string, Blob>;
  /** What the changes were made to. Empty for a post that only exists here. */
  base: Base;
  savedAt: number;
}

export interface Base {
  /** The post as it was on GitHub. */
  source?: string;
  /** Git's name for the published file, and for the last commit of the branch with unpublished changes. */
  published?: string;
  branch?: string;
}

const STORE = "drafts";

const asPromise = <T>(request: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

let database: Promise<IDBDatabase> | undefined;

function open() {
  database ??= (() => {
    const request = indexedDB.open("write", 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: "key" });
    return asPromise(request);
  })();
  database.catch(() => (database = undefined));
  return database;
}

const store = async (mode: IDBTransactionMode) =>
  (await open()).transaction(STORE, mode).objectStore(STORE);

export const getDraft = async (key: string): Promise<Draft | undefined> =>
  asPromise((await store("readonly")).get(key));
export const allDrafts = async (): Promise<Draft[]> => asPromise((await store("readonly")).getAll());
export const saveDraft = async (draft: Draft) => asPromise((await store("readwrite")).put(draft));
export const deleteDraft = async (key: string) => asPromise((await store("readwrite")).delete(key));
