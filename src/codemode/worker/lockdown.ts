/**
 * A second barrier behind the interpreter: the worker drops the ways to Node
 * (Obsidian desktop gives workers `require` and `process`, so files and
 * programs), to the network, to stored data (the worker shares the app's
 * origin), and to more workers before a program runs. The interpreter gives a program none of
 * these; this holds when the interpreter has a bug. `import()` is syntax and
 * cannot be dropped.
 */
export const DROPPED_GLOBALS: readonly string[] = [
  "require",
  "process",
  "module",
  "exports",
  "global",
  "__filename",
  "__dirname",
  "fetch",
  "XMLHttpRequest",
  "WebSocket",
  "WebSocketStream",
  "WebTransport",
  "EventSource",
  "FontFace",
  "fonts",
  "importScripts",
  "indexedDB",
  "caches",
  "cookieStore",
  "webkitRequestFileSystem",
  "webkitRequestFileSystemSync",
  "webkitResolveLocalFileSystemURL",
  "webkitResolveLocalFileSystemSyncURL",
  "navigator",
  "BroadcastChannel",
  "Worker",
  "SharedWorker",
];

/** Delete each name from the scope and its prototypes: a shadowed property is still reachable on the prototype. */
export function dropAmbientAuthority(scope: object): void {
  for (let target: object | null = scope; target && target !== Object.prototype; target = Object.getPrototypeOf(target) as object | null) {
    for (const name of DROPPED_GLOBALS) Reflect.deleteProperty(target, name);
  }
}
