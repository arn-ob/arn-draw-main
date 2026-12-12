import {
  CANVAS_SEARCH_TAB,
  DEFAULT_SIDEBAR,
  debounce,
  isTestEnv,
} from "@excalidraw/common";
import { clearAppStateForLocalStorage } from "@excalidraw/excalidraw/appState";
import {
  getNonDeletedElements,
  isInitializedImageElement,
} from "@excalidraw/element";

import type { ExcalidrawElement } from "@excalidraw/element/types";
import type { AppState, BinaryFiles } from "@excalidraw/excalidraw/types";

import { SAVE_TO_LOCAL_STORAGE_TIMEOUT, STORAGE_KEYS } from "../app_constants";

import { importFromLocalStorage } from "./localStorage";

const DESIGN_QUERY_PARAM = "design";
const DESIGN_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const isDesignId = (value: string | null | undefined): value is string =>
  !!value && DESIGN_ID_RE.test(value);

const apiBase = () =>
  (import.meta.env.VITE_APP_DATABASE_API_URL || "").replace(/\/$/, "");

export type StoredDesignLoad =
  | {
      status: "remote";
      elements: readonly ExcalidrawElement[];
      appState: Partial<AppState> | null;
      files: BinaryFiles;
    }
  | { status: "local" }
  | { status: "empty" };

type DesignSnapshot = {
  id: string;
  elements: readonly ExcalidrawElement[];
  appState: Partial<AppState>;
  files: BinaryFiles | null;
  editedAt: number;
};

let acceptingSaves = false;
let latestEditAt = 0;
let latest: DesignSnapshot | null = null;
let sending = false;

const markEdit = () => {
  const now = Date.now();
  latestEditAt = now > latestEditAt ? now : latestEditAt + 1;
  return latestEditAt;
};

const readQueryDesignId = () => {
  try {
    const id = new URLSearchParams(window.location.search).get(
      DESIGN_QUERY_PARAM,
    );
    return isDesignId(id) ? id : null;
  } catch {
    return null;
  }
};

const readStoredDesignId = () => {
  try {
    const id = localStorage.getItem(STORAGE_KEYS.DESIGN_ID);
    return isDesignId(id) ? id : null;
  } catch {
    return null;
  }
};

const rememberDesignId = (id: string) => {
  try {
    localStorage.setItem(STORAGE_KEYS.DESIGN_ID, id);
  } catch (error) {
    console.error(error);
  }
  try {
    const url = new URL(window.location.href);
    if (url.searchParams.get(DESIGN_QUERY_PARAM) === id) {
      return;
    }
    url.searchParams.set(DESIGN_QUERY_PARAM, id);
    window.history.replaceState(
      window.history.state,
      "",
      `${url.pathname}${url.search}${url.hash}`,
    );
  } catch (error) {
    console.error(error);
  }
};

const ensureDesignId = () => {
  const queryId = readQueryDesignId();
  const existing = queryId ?? readStoredDesignId();
  if (existing) {
    rememberDesignId(existing);
    return existing;
  }
  const id = window.crypto.randomUUID();
  rememberDesignId(id);
  return id;
};

const isDirty = (id: string) => {
  try {
    return localStorage.getItem(STORAGE_KEYS.DESIGN_DIRTY) === id;
  } catch {
    return false;
  }
};

const markDirty = (id: string) => {
  try {
    localStorage.setItem(STORAGE_KEYS.DESIGN_DIRTY, id);
  } catch (error) {
    console.error(error);
  }
};

const clearDirty = (id: string) => {
  try {
    if (localStorage.getItem(STORAGE_KEYS.DESIGN_DIRTY) === id) {
      localStorage.removeItem(STORAGE_KEYS.DESIGN_DIRTY);
    }
  } catch (error) {
    console.error(error);
  }
};

const persistedAppState = (appState: Partial<AppState>) => {
  const next = clearAppStateForLocalStorage(appState);
  if (
    next.openSidebar?.name === DEFAULT_SIDEBAR.name &&
    next.openSidebar.tab === CANVAS_SEARCH_TAB
  ) {
    next.openSidebar = null;
  }
  return next;
};

const filesForElements = (
  elements: readonly ExcalidrawElement[],
  files: BinaryFiles,
): BinaryFiles => {
  const persisted: BinaryFiles = {};
  for (const element of elements) {
    if (isInitializedImageElement(element)) {
      const file = files[element.fileId];
      if (file) {
        persisted[element.fileId] = file;
      }
    }
  }
  return persisted;
};

const postSnapshot = async (snapshot: DesignSnapshot) => {
  let body: string;
  try {
    body = JSON.stringify({
      elements: snapshot.elements,
      appState: snapshot.appState,
      files: snapshot.files,
      revision: snapshot.editedAt,
    });
  } catch (error) {
    console.warn("Could not serialize the design for Postgres", error);
    return false;
  }

  try {
    const response = await fetch(`${apiBase()}/api/designs/${snapshot.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body,
      keepalive: body.length < 60_000,
    });
    if (!response.ok) {
      throw new Error(`design save failed (${response.status})`);
    }
    const payload = (await response.json().catch(() => null)) as {
      stored?: boolean;
    } | null;
    return payload?.stored !== false;
  } catch (error) {
    console.warn("Could not store the design in Postgres", error);
    return false;
  }
};

const pump = async () => {
  if (sending) {
    return;
  }
  sending = true;
  try {
    while (latest) {
      const snapshot = latest;
      latest = null;
      const stored = await postSnapshot(snapshot);
      if (stored && snapshot.editedAt === latestEditAt) {
        clearDirty(snapshot.id);
      }
      if (!stored && !latest) {
        break;
      }
    }
  } finally {
    sending = false;
    if (latest) {
      void pump();
    }
  }
};

const schedule = debounce(() => {
  void pump();
}, SAVE_TO_LOCAL_STORAGE_TIMEOUT);

const pushLocalSnapshot = async (id: string) => {
  const local = importFromLocalStorage();
  const stored = await postSnapshot({
    id,
    elements: local.elements,
    appState: local.appState ? persistedAppState(local.appState) : {},
    files: null,
    editedAt: markEdit(),
  });
  if (stored) {
    clearDirty(id);
  }
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

/**
 * Loads the design for `?design=` or the id remembered in this browser.
 * A failed save keeps the newer browser copy until Postgres accepts it.
 */
export const loadStoredDesign = async (): Promise<StoredDesignLoad> => {
  if (isTestEnv()) {
    return { status: "local" };
  }

  const fromUrl = readQueryDesignId();
  const storedId = readStoredDesignId();

  if (storedId && isDirty(storedId) && fromUrl && fromUrl !== storedId) {
    await pushLocalSnapshot(storedId);
  }

  const id = fromUrl ?? storedId;
  if (!id) {
    return { status: "local" };
  }
  if (fromUrl) {
    rememberDesignId(fromUrl);
  }
  if (isDirty(id)) {
    return { status: "local" };
  }

  try {
    const response = await fetch(`${apiBase()}/api/designs/${id}`, {
      cache: "no-store",
    });
    if (response.status === 404) {
      if (fromUrl && fromUrl !== storedId) {
        return { status: "empty" };
      }
      return { status: "local" };
    }
    if (!response.ok) {
      throw new Error(`design load failed (${response.status})`);
    }
    const data = (await response.json()) as {
      elements?: unknown;
      appState?: unknown;
      files?: unknown;
    };
    if (!Array.isArray(data.elements)) {
      return { status: "local" };
    }
    return {
      status: "remote",
      elements: data.elements as readonly ExcalidrawElement[],
      appState: isRecord(data.appState)
        ? (data.appState as Partial<AppState>)
        : null,
      files: isRecord(data.files) ? (data.files as BinaryFiles) : {},
    };
  } catch (error) {
    console.warn("Could not load the design from Postgres", error);
    return { status: "local" };
  }
};

export class DesignStore {
  /** Saves start after the initial scene has been chosen. */
  static markReady = () => {
    acceptingSaves = true;
  };

  static save = (
    elements: readonly ExcalidrawElement[],
    appState: AppState,
    files: BinaryFiles,
  ) => {
    if (!acceptingSaves || isTestEnv()) {
      return;
    }
    const persistedElements = getNonDeletedElements(elements);
    const id = ensureDesignId();
    markDirty(id);
    latest = {
      id,
      elements: persistedElements,
      appState: persistedAppState(appState),
      files: filesForElements(persistedElements, files),
      editedAt: markEdit(),
    };
    schedule();
  };

  static flushSave = () => {
    if (isTestEnv()) {
      return;
    }
    schedule.flush();
  };
}
