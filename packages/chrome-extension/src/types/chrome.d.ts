// Minimal Manifest V3 Chrome extension & File System Access API declarations.
// Keeps @oa/chrome-extension free of extra third-party @types packages.

declare namespace chrome {
  namespace runtime {
    interface LastError {
      message?: string;
    }
    const lastError: LastError | undefined;
    const id: string;
    function getURL(path: string): string;
    function openOptionsPage(): Promise<void>;
    function sendMessage<T = unknown>(message: unknown): Promise<T>;
    interface MessageSender {
      id?: string;
      tab?: tabs.Tab;
      url?: string;
    }
    const onInstalled: {
      addListener(callback: () => void): void;
    };
    const onStartup:
      | {
          addListener(callback: () => void): void;
        }
      | undefined;
    const onMessage: {
      addListener(
        callback: (
          message: unknown,
          sender: MessageSender,
          sendResponse: (response?: unknown) => void,
        ) => boolean | undefined,
      ): void;
    };
  }

  namespace tabs {
    interface Tab {
      id?: number;
      index?: number;
      url?: string;
      title?: string;
      windowId?: number;
    }
    function query(queryInfo: {
      active?: boolean;
      currentWindow?: boolean;
    }): Promise<Tab[]>;
    function create(createProperties: {
      url: string;
      index?: number;
      active?: boolean;
    }): Promise<Tab>;
    function captureVisibleTab(
      windowId?: number,
      options?: { format?: "png" | "jpeg"; quality?: number },
    ): Promise<string>;
  }

  namespace contextMenus {
    type ContextType =
      | "all"
      | "page"
      | "selection"
      | "link"
      | "image"
      | "action";
    interface CreateProperties {
      id: string;
      title: string;
      contexts: ContextType[];
    }
    interface OnClickData {
      menuItemId: string | number;
      selectionText?: string;
      pageUrl?: string;
      srcUrl?: string;
      mediaType?: string;
    }
    function removeAll(callback?: () => void): void;
    function create(
      createProperties: CreateProperties,
      callback?: () => void,
    ): void;
    const onClicked: {
      addListener(callback: (info: OnClickData, tab?: tabs.Tab) => void): void;
    };
  }

  namespace storage {
    interface StorageArea {
      get(
        keys?: string | string[] | Record<string, unknown> | null,
      ): Promise<Record<string, unknown>>;
      set(items: Record<string, unknown>): Promise<void>;
      remove(keys: string | string[]): Promise<void>;
    }
    const local: StorageArea;
    const onChanged:
      | {
          addListener(
            callback: (
              changes: Record<string, unknown>,
              areaName: string,
            ) => void,
          ): void;
        }
      | undefined;
  }

  namespace identity {
    function getRedirectURL(path?: string): string;
    function launchWebAuthFlow(details: {
      url: string;
      interactive: boolean;
    }): Promise<string | undefined>;
  }

  namespace permissions {
    interface Permissions {
      origins?: string[];
      permissions?: string[];
    }
    function request(permissions: Permissions): Promise<boolean>;
    function contains(permissions: Permissions): Promise<boolean>;
  }

  namespace action {
    function setBadgeText(details: {
      text?: string;
      tabId?: number;
    }): Promise<void>;
    function setBadgeBackgroundColor(details: {
      color: string;
      tabId?: number;
    }): Promise<void>;
  }

  namespace scripting {
    interface InjectionResult<T = unknown> {
      result?: T;
    }
    function executeScript<
      T = unknown,
      A extends unknown[] = unknown[],
    >(injection: {
      target: { tabId: number };
      func?: (...args: A) => T;
      args?: A;
      files?: string[];
    }): Promise<InjectionResult<T>[]>;
  }
}

interface FileSystemHandle {
  readonly kind: "file" | "directory";
  readonly name: string;
}

interface FileSystemFileHandle extends FileSystemHandle {
  readonly kind: "file";
  getFile(): Promise<File>;
}

interface FileSystemDirectoryHandle extends FileSystemHandle {
  readonly kind: "directory";
  entries(): AsyncIterableIterator<
    [string, FileSystemFileHandle | FileSystemDirectoryHandle]
  >;
}

declare namespace browser {
  namespace identity {
    function getRedirectURL(path?: string): string;
    function launchWebAuthFlow(details: {
      url: string;
      interactive: boolean;
    }): Promise<string | undefined>;
  }

  namespace permissions {
    function request(
      permissions: chrome.permissions.Permissions,
    ): Promise<boolean>;
    function contains(
      permissions: chrome.permissions.Permissions,
    ): Promise<boolean>;
  }
}

interface Window {
  showDirectoryPicker?: (options?: {
    mode?: "read" | "readwrite";
  }) => Promise<FileSystemDirectoryHandle>;
}
