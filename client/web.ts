import { Platform } from "react-native";

// Shared file picking and web-only DOM helpers for the composer and avatars.
// This plugin typechecks without the DOM library. Declare only what this module uses.

interface DomFile {
  name: string;
  type: string;
  size: number;
}
interface DomStyle {
  [property: string]: string | undefined;
}
interface DomInput {
  type: string;
  multiple: boolean;
  accept: string;
  style: { display: string };
  files: ArrayLike<DomFile> | null;
  onchange: (() => void) | null;
  addEventListener(type: "cancel", listener: () => void): void;
  click(): void;
  remove(): void;
}
interface DomTextArea {
  value: string;
  rows: number;
  readOnly: boolean;
  scrollHeight: number;
  style: DomStyle;
  setAttribute(name: string, value: string): void;
  remove(): void;
}
interface DomDiv {
  textContent: string;
  offsetWidth: number;
  offsetHeight: number;
  appendChild(node: DomDiv): void;
  style: DomStyle;
  innerHTML: string;
  setAttribute(name: string, value: string): void;
  remove(): void;
}
interface DataTransferLike {
  types?: ArrayLike<string>;
  files?: ArrayLike<DomFile>;
  items?: ArrayLike<{ kind: string; type: string; getAsFile(): DomFile | null }>;
  dropEffect?: string;
}
interface DomEvent {
  preventDefault(): void;
  stopPropagation(): void;
  key?: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  isComposing?: boolean;
  repeat?: boolean;
  keyCode?: number;
  clipboardData?: DataTransferLike | null;
  dataTransfer?: DataTransferLike | null;
}
/** A DOM element as far as this module is concerned. */
export interface DomElement {
  clientWidth: number;
  parentElement?: DomElement | null;
  addEventListener(type: string, listener: (event: DomEvent) => void): void;
  removeEventListener(type: string, listener: (event: DomEvent) => void): void;
  appendChild?(node: unknown): void;
  focus?(): void;
}
interface DomImage {
  src: string;
  naturalWidth: number;
  naturalHeight: number;
  decode(): Promise<void>;
}
interface DomStyleNode {
  id: string;
  textContent: string | null;
}
interface DomCanvas {
  width: number;
  height: number;
  getContext(type: "2d"): { imageSmoothingQuality: string; drawImage(image: DomImage, sx: number, sy: number, sw: number, sh: number, dx: number, dy: number, dw: number, dh: number): void } | null;
  toDataURL(type: string, quality: number): string;
}
declare const document: {
  createElement(tag: "input"): DomInput;
  createElement(tag: "textarea"): DomTextArea;
  createElement(tag: "div"): DomDiv;
  createElement(tag: "img"): DomImage;
  createElement(tag: "canvas"): DomCanvas;
  createElement(tag: "style"): DomStyleNode;
  getElementById(id: string): DomStyleNode | null;
  body: { appendChild(node: unknown): void };
  head: { appendChild(node: DomStyleNode): void } | null;
  activeElement: unknown;
  addEventListener(type: string, listener: (event: TooltipEvent) => void, capture: boolean): void;
  removeEventListener(type: string, listener: (event: TooltipEvent) => void, capture: boolean): void;
};
declare const window: { innerWidth: number; innerHeight: number; getComputedStyle(element: unknown): DomStyle; matchMedia?(query: string): { matches: boolean } };
declare const localStorage: { getItem(key: string): string | null; setItem(key: string, value: string): void } | undefined;
declare class FileReader {
  result: string | null;
  onload: (() => void) | null;
  onerror: (() => void) | null;
  readAsDataURL(file: DomFile): void;
}

const web = Platform.OS === "web";

interface WebListNode {
  scrollHeight: number;
  firstElementChild: unknown;
  scroll(options: { top: number; behavior: "smooth" | "instant" }): void;
}
type WebList = { getScrollableNode(): unknown } | null;

interface WebRect {
  top: number;
  bottom: number;
  height: number;
}
interface WebRowNode {
  getAttribute(name: string): string | null;
  getBoundingClientRect(): WebRect;
}
interface WebScrollNode extends WebListNode {
  scrollTop: number;
  clientHeight: number;
  getBoundingClientRect(): WebRect;
  querySelectorAll(selector: string): ArrayLike<WebRowNode>;
}
export interface WebScrollMetrics {
  offset: number;
  content: number;
  viewport: number;
}
export interface WebReadingAnchor {
  /** Stable stream row key (`e12`, `tool:…`, `plugin:…`). */
  key: string;
  /** Row top relative to the scroll viewport top, in CSS pixels. */
  offset: number;
}

function webScrollNode(list: WebList): WebScrollNode | null {
  if (!web || !list) return null;
  let node: unknown = list;
  const candidate = list as { getScrollableNode?: () => unknown };
  if (typeof candidate.getScrollableNode === "function") node = candidate.getScrollableNode();
  if (!node || typeof node !== "object") return null;
  const scrollNode = node as Partial<WebScrollNode>;
  return typeof scrollNode.getBoundingClientRect === "function" &&
    typeof scrollNode.querySelectorAll === "function" &&
    typeof scrollNode.scroll === "function"
    ? (scrollNode as WebScrollNode)
    : null;
}

function rowKeyOf(row: WebRowNode, prefix: string): string | null {
  const id = row.getAttribute("data-testid");
  return id && id.startsWith(prefix) ? id.slice(prefix.length) : null;
}

function rowsOf(node: WebScrollNode, prefix: string): ArrayLike<WebRowNode> {
  return node.querySelectorAll(`[data-testid^="${prefix}"]`);
}

/** Reads the scroll container's measured content and viewport (null off web). */
export function measureWebList(list: WebList): WebScrollMetrics | null {
  const node = webScrollNode(list);
  if (!node) return null;
  return { offset: node.scrollTop, content: node.scrollHeight, viewport: node.clientHeight };
}

/**
 * The first row visible at the top of the viewport, keyed by its stable row key.
 * Row boxes are ordered top to bottom, so a binary search avoids laying out every row.
 */
export function anchorWebList(list: WebList, prefix: string): WebReadingAnchor | null {
  const node = webScrollNode(list);
  if (!node) return null;
  const rows = rowsOf(node, prefix);
  if (rows.length === 0) return null;
  const viewportTop = node.getBoundingClientRect().top;
  let low = 0;
  let high = rows.length - 1;
  let found = rows.length;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (rows[middle]!.getBoundingClientRect().bottom > viewportTop + 0.5) {
      found = middle;
      high = middle - 1;
    } else {
      low = middle + 1;
    }
  }
  if (found >= rows.length) return null;
  const row = rows[found]!;
  const key = rowKeyOf(row, prefix);
  return key === null ? null : { key, offset: row.getBoundingClientRect().top - viewportTop };
}

/** Where a mounted row sits relative to the viewport top, or null once it is gone. */
export function webListRowOffset(list: WebList, prefix: string, key: string): number | null {
  const node = webScrollNode(list);
  if (!node) return null;
  const rows = rowsOf(node, prefix);
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]!;
    if (rowKeyOf(row, prefix) !== key) continue;
    return row.getBoundingClientRect().top - node.getBoundingClientRect().top;
  }
  return null;
}

/**
 * The mounted newest row's bottom relative to the viewport bottom. Null when the
 * newest row is not in the DOM, so an estimated spacer can never look like the end.
 */
export function webListEndDistance(list: WebList, prefix: string, lastKey: string): number | null {
  const node = webScrollNode(list);
  if (!node) return null;
  const rows = rowsOf(node, prefix);
  if (rows.length === 0) return null;
  const row = rows[rows.length - 1]!;
  if (rowKeyOf(row, prefix) !== lastKey) return null;
  return row.getBoundingClientRect().bottom - node.getBoundingClientRect().bottom;
}

/** Scrolls by a measured pixel delta to keep the current reading row in place. */
export function scrollWebListBy(list: WebList, delta: number): boolean {
  const node = webScrollNode(list);
  if (!node || !Number.isFinite(delta) || delta === 0) return false;
  node.scroll({ top: Math.max(0, node.scrollTop + delta), behavior: "instant" });
  return true;
}

/** Brings a row into view at `viewPosition` (0 = viewport top, 1 = bottom). */
export function scrollWebListToRow(list: WebList, prefix: string, key: string, viewPosition = 0): boolean {
  const node = webScrollNode(list);
  if (!node) return false;
  const rows = rowsOf(node, prefix);
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]!;
    if (rowKeyOf(row, prefix) !== key) continue;
    const viewport = node.getBoundingClientRect();
    const rect = row.getBoundingClientRect();
    const top = node.scrollTop + (rect.top - viewport.top) - (node.clientHeight - rect.height) * viewPosition;
    node.scroll({ top: Math.max(0, top), behavior: "instant" });
    return true;
  }
  return false;
}

/** Use the browser's measured end, including a footer still being laid out. */
export function scrollWebListToEnd(list: WebList, animated = false): void {
  if (!web || !list) return;
  const node = list.getScrollableNode() as WebListNode | null;
  // React Native Web replaces node.scrollTo with its {y, animated} API.
  node?.scroll({ top: node.scrollHeight, behavior: animated ? "smooth" : "instant" });
}

export function watchWebListSize(list: WebList, changed: () => void): () => void {
  if (!web || !list) return () => {};
  const node = list.getScrollableNode() as WebListNode | null;
  if (!node) return () => {};
  changed();
  if (!ResizeObserverCtor) return () => {};
  let disposed = false;
  const observer = new ResizeObserverCtor(() => { if (!disposed) changed(); });
  observer.observe(node);
  if (node.firstElementChild) observer.observe(node.firstElementChild);
  return () => { disposed = true; observer.disconnect(); };
}

interface SidebarNode extends SurfaceElement {
  scrollTop: number;
  scrollHeight: number;
  firstElementChild: unknown;
  getBoundingClientRect(): { top: number; bottom: number };
  querySelectorAll(selector: string): ArrayLike<SidebarNode>;
  querySelector(selector: string): unknown;
  scroll(options: { top: number; behavior: "instant" }): void;
  addEventListener(type: string, callback: () => void): void;
  removeEventListener(type: string, callback: () => void): void;
}
type SidebarAnchor = { y: number; row: string | null; inset: number };
// Per plugin client/window, never shared across hosts, teams or list contexts.
const sidebarPositions = new Map<string, SidebarAnchor>();

let sidebarPositionsLoaded = false;
declare const sessionStorage: { getItem(key: string): string | null; setItem(key: string, value: string): void } | undefined;
const SIDEBAR_POSITION_STORAGE = "paseo-bot-chat:sidebar-positions:v1";
function loadSidebarPositions() {
  if (sidebarPositionsLoaded) return;
  sidebarPositionsLoaded = true;
  try {
    const entries: unknown = JSON.parse(typeof sessionStorage === "undefined" ? "[]" : sessionStorage.getItem(SIDEBAR_POSITION_STORAGE) ?? "[]");
    if (!Array.isArray(entries)) return;
    for (const entry of entries.slice(-80)) {
      if (!Array.isArray(entry) || entry.length !== 2) continue;
      const [scope, anchor] = entry;
      if (typeof scope === "string" && anchor && Number.isFinite(anchor.y) && anchor.y >= 0 &&
          (anchor.row === null || typeof anchor.row === "string") && Number.isFinite(anchor.inset)) sidebarPositions.set(scope, anchor);
    }
  } catch { /* Restricted storage still permits in-memory route restoration. */ }
}
function saveSidebarPositions() {
  try {
    if (typeof sessionStorage !== "undefined") sessionStorage.setItem(SIDEBAR_POSITION_STORAGE, JSON.stringify([...sidebarPositions]));
  } catch { /* Private/restricted windows can keep using in-memory anchors. */ }
}

/** Preserve a measured row through host-owned route mounts and cached-screen Back/Forward.
 * Native has no DOM; its existing ScrollView/navigation behavior is left intact.
 */
export function trackSidebarPosition(list: WebList, scope: string): { capture(): void; dispose(): void } {
  const noop = { capture() {}, dispose() {} };
  if (!web || !list) return noop;
  const node = list.getScrollableNode() as SidebarNode | null;
  if (!node) return noop;
  loadSidebarPositions();
  let pending = sidebarPositions.get(scope);
  let visible = false;
  let disposed = false;
  const rows = () => Array.from(node.querySelectorAll('[data-testid^="bot-group-"], [data-testid^="bot-chat-"]'));
  const capture = () => {
    if (disposed || pending || !surfaceIsVisible(node)) return;
    const top = node.getBoundingClientRect().top;
    // The latest row start above the viewport is the innermost visible anchor.
    const candidates = rows().filter(row => row.getBoundingClientRect().bottom > top);
    const row = candidates.filter(row => row.getBoundingClientRect().top <= top + 1).at(-1) ?? candidates[0];
    sidebarPositions.delete(scope);
    sidebarPositions.set(scope, { y: node.scrollTop, row: row?.getAttribute?.("data-testid") ?? null,
      inset: row ? row.getBoundingClientRect().top - top : 0 });
    if (sidebarPositions.size > 80) sidebarPositions.delete(sidebarPositions.keys().next().value!);
    saveSidebarPositions();
  };
  const sync = () => {
    if (disposed) return;
    if (!surfaceIsVisible(node)) { visible = false; return; }
    if (!visible) { pending = sidebarPositions.get(scope); visible = true; }
    if (pending) {
      // Other Bot groups can still change the anchor's absolute position while
      // their initial queries replace skeletons. Never record those clamped offsets.
      if (node.querySelector('[aria-label="Loading chats"]')) return;
      const row = rows().find(row => row.getAttribute?.("data-testid") === pending!.row);
      const y = row ? node.scrollTop + row.getBoundingClientRect().top - node.getBoundingClientRect().top - pending.inset : pending.y;
      const target = Math.max(0, Math.min(y, node.scrollHeight - node.clientHeight));
      if (Math.abs(node.scrollTop - target) > 0.5) node.scroll({ top: target, behavior: "instant" });
      pending = undefined;
    }
    capture();
  };
  const changed = () => {
    // Background title/message updates may reorder rows or alter their measured height.
    if (visible && !pending) pending = sidebarPositions.get(scope);
    sync();
  };
  const stopVisibility = observeSurfaceVisibility(node, () => {
    if (surfaceIsVisible(node) !== visible) sync();
  });
  const resize = ResizeObserverCtor ? new ResizeObserverCtor(changed) : null;
  if (node.firstElementChild) resize?.observe(node.firstElementChild);
  const Mutation = (globalThis as { MutationObserver?: new (callback: () => void) => {
    observe(target: unknown, options: { childList: boolean; subtree: boolean }): void; disconnect(): void;
  } }).MutationObserver;
  const mutation = Mutation ? new Mutation(changed) : null;
  mutation?.observe(node, { childList: true, subtree: true });
  node.addEventListener("scroll", capture);
  const userInput = () => { pending = undefined; capture(); };
  node.addEventListener("wheel", userInput);
  node.addEventListener("pointerdown", userInput);
  node.addEventListener("keydown", userInput);
  sync();
  return { capture, dispose() { capture(); disposed = true; node.removeEventListener("scroll", capture);
    node.removeEventListener("wheel", userInput); node.removeEventListener("pointerdown", userInput); node.removeEventListener("keydown", userInput);
    stopVisibility(); resize?.disconnect(); mutation?.disconnect(); } };
}

export interface PickedFile {
  name: string;
  mimeType: string;
  size: number;
  /** File contents, base64 without the data: prefix. */
  base64: string;
}

/** A picked, pasted or dropped file whose size is known before its bytes are read. */
export interface FileHandle {
  name: string;
  mimeType: string;
  size: number;
  readBase64(): Promise<string>;
}

interface ExpoDocumentPickerAsset {
  name: string;
  uri: string;
  mimeType?: string;
  size?: number;
}
interface ExpoDocumentPickerModule {
  getDocumentAsync(options: {
    type: string[];
    copyToCacheDirectory: boolean;
    multiple: boolean;
  }): Promise<{ canceled: boolean; assets: ExpoDocumentPickerAsset[] | null }>;
}
interface ExpoImagePickerAsset {
  uri: string;
  fileName?: string | null;
  mimeType?: string;
  fileSize?: number;
}
interface ExpoImagePickerModule {
  requestMediaLibraryPermissionsAsync?(writeOnly?: boolean): Promise<{ granted?: boolean }>;
  launchImageLibraryAsync(options: {
    mediaTypes: string[];
    allowsMultipleSelection: boolean;
    quality: number;
    preferredAssetRepresentationMode?: "compatible";
  }): Promise<{ canceled: boolean; assets: ExpoImagePickerAsset[] | null }>;
}
interface ExpoFileSystemFile {
  readonly size?: number;
  info?(): { size?: number };
  base64(): Promise<string>;
}
interface ExpoFileSystemModule {
  FileSystemFile: new (uri: string) => ExpoFileSystemFile;
}

function expoModule<T>(name: string): T | null {
  try {
    const expo = (globalThis as { expo?: { modules?: Record<string, unknown> } }).expo;
    return (expo?.modules?.[name] as T | undefined) ?? null;
  } catch {
    // Expo's native module registry can throw when a host omits a module.
    return null;
  }
}

/** Check at selection time so the menu can explain missing native support. */
export function canAttachFiles(): boolean {
  if (web) return true;
  const hasPicker = typeof expoModule<ExpoDocumentPickerModule>("ExpoDocumentPicker")?.getDocumentAsync === "function"
    || typeof expoModule<ExpoImagePickerModule>("ExponentImagePicker")?.launchImageLibraryAsync === "function";
  return hasPicker && typeof expoModule<ExpoFileSystemModule>("FileSystem")?.FileSystemFile === "function";
}

/** Native picture upload still needs a native cropper; only show it on the web for now. */
export function canPickImages(): boolean {
  return web;
}

/** Native presenters must wait for the menu sheet to finish dismissing on iOS. */
export function afterMenuDismiss(action: () => void): void {
  if (web) action();
  else setTimeout(action, 350);
}

const IMAGE_MIME: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };

function fileHandleFromUri(fileSystem: ExpoFileSystemModule, uri: string, name: string, mimeType: string | undefined, size: number | undefined): FileHandle {
  const file = new fileSystem.FileSystemFile(uri);
  const extension = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
  let bytes = size;
  if (!bytes || !Number.isFinite(bytes) || bytes < 0) {
    try {
      bytes = file.size || file.info?.().size;
    } catch {}
  }
  if (bytes === undefined || !Number.isFinite(bytes) || bytes <= 0) throw new Error("Couldn't read that file's size. Pick it again or use the browser.");
  const type = !mimeType || mimeType === "application/octet-stream" ? IMAGE_MIME[extension] ?? "application/octet-stream" : mimeType;
  return {
    name, mimeType: type, size: bytes,
    async readBase64() {
      try {
        const data = await file.base64();
        if (data) return data;
      } catch {
        // Picker exceptions can include a local URI. Show a retryable message instead.
      }
      throw new Error("Couldn't read the selected file. Pick it again.");
    },
  };
}

function nameFromUri(uri: string, fallback: string): string {
  const name = uri.split(/[?#]/, 1)[0]?.split("/").pop() || fallback;
  try { return decodeURIComponent(name); } catch { return name; }
}

async function pickNativeImageHandles(options: { accept?: string; multiple?: boolean }, fileSystem: ExpoFileSystemModule): Promise<FileHandle[] | null> {
  const picker = expoModule<ExpoImagePickerModule>("ExponentImagePicker");
  if (typeof picker?.launchImageLibraryAsync !== "function") return null;
  if (picker.requestMediaLibraryPermissionsAsync) {
    const permission = await picker.requestMediaLibraryPermissionsAsync(false).catch(() => null);
    if (!permission?.granted) throw new Error("Allow photo access to attach images.");
  }
  const result = await picker.launchImageLibraryAsync({
    mediaTypes: ["images"],
    allowsMultipleSelection: options.multiple ?? true,
    ...(Platform.OS === "ios" ? { preferredAssetRepresentationMode: "compatible" } : {}),
    quality: 1,
  }).catch(() => { throw new Error("Couldn't open the photo library. Try again or choose Upload file."); });
  if (result.canceled) return [];
  if (!result.assets?.length) throw new Error("Couldn't open the selected images. Try again.");
  return result.assets.map((asset) => fileHandleFromUri(fileSystem, asset.uri, asset.fileName || nameFromUri(asset.uri, "image"), asset.mimeType, asset.fileSize));
}

async function pickNativeFileHandles(options: { accept?: string; multiple?: boolean }): Promise<FileHandle[]> {
  const fileSystem = expoModule<ExpoFileSystemModule>("FileSystem");
  if (!fileSystem?.FileSystemFile) return [];
  const imageOnly = options.accept?.split(",").every((type) => type.trim().startsWith("image/"));
  if (imageOnly) {
    const images = await pickNativeImageHandles(options, fileSystem);
    if (images) return images;
  }
  const picker = expoModule<ExpoDocumentPickerModule>("ExpoDocumentPicker");
  if (typeof picker?.getDocumentAsync !== "function") throw new Error("The file picker is unavailable. Use Paseo on desktop or the web.");
  // We call Expo's native module directly. Its JS wrapper normally converts '*/*' to an array.
  const result = await picker.getDocumentAsync({
    type: options.accept ? options.accept.split(",").map((type) => type.trim()).filter(Boolean) : ["*/*"],
    copyToCacheDirectory: true,
    multiple: options.multiple ?? true,
  }).catch(() => { throw new Error("Couldn't open the file picker. Please try again."); });
  if (result.canceled) return [];
  if (!result.assets?.length) throw new Error("Couldn't read the selected file. Pick it again.");
  return result.assets.map((asset) => fileHandleFromUri(fileSystem, asset.uri, asset.name || nameFromUri(asset.uri, "file"), asset.mimeType, asset.size));
}

function readBase64(file: DomFile): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? "").replace(/^data:[^,]*,/, ""));
    reader.onerror = () => reject(new Error(`Couldn't read ${file.name}.`));
    reader.readAsDataURL(file);
  });
}

function toHandle(file: DomFile): FileHandle {
  return { name: file.name || "file", mimeType: file.type || "application/octet-stream", size: file.size, readBase64: () => readBase64(file) };
}

/** Return lazy handles so the composer can check size limits before reading file contents. */
export function pickFileHandles(options: { accept?: string; multiple?: boolean } = {}): Promise<FileHandle[]> {
  if (!web) return pickNativeFileHandles(options);
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = options.multiple ?? true;
    if (options.accept) input.accept = options.accept;
    input.style.display = "none";
    let done = false;
    const finish = (files: FileHandle[]) => {
      if (done) return;
      done = true;
      input.remove();
      resolve(files);
    };
    input.onchange = () => finish(Array.from(input.files ?? []).map(toHandle));
    input.addEventListener("cancel", () => finish([]));
    document.body.appendChild(input);
    input.click();
  });
}

/** A picture as a small square WebP data URL: its centre, scaled down to `size` pixels (avatars). */
export async function squareImage(source: string, size: number): Promise<string> {
  const image = document.createElement("img");
  image.src = source;
  await image.decode();
  const side = Math.min(image.naturalWidth, image.naturalHeight);
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const context = canvas.getContext("2d");
  if (!side || !context) throw new Error("That picture couldn't be read.");
  context.imageSmoothingQuality = "high";
  context.drawImage(image, (image.naturalWidth - side) / 2, (image.naturalHeight - side) / 2, side, side, 0, 0, size, size);
  return canvas.toDataURL("image/webp", 0.85);
}

export function decodeUtf8(base64: string): string {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

/** The DOM node behind a React Native ref on web (react-native-web refs are the host elements). */
export function domNode(ref: unknown): DomElement | null {
  if (!web || !ref || typeof ref !== "object") return null;
  const candidate = ref as Partial<DomElement> & { getNativeRef?: () => unknown };
  if (typeof candidate.addEventListener === "function") return candidate as DomElement;
  const inner = candidate.getNativeRef?.();
  return inner && typeof (inner as DomElement).addEventListener === "function" ? (inner as DomElement) : null;
}

/** Scrolls a React Native view's element to the middle of its scroller (web; list estimates can be off for tall rows). */
export function scrollIntoView(ref: unknown): void {
  const node = domNode(ref) as (DomElement & { scrollIntoView?(options: { block: string; behavior: string }): void }) | null;
  node?.scrollIntoView?.({ block: "center", behavior: "smooth" });
}

/** Calls `onFind` for ⌘F / Ctrl+F instead of the browser's own find. */
export function listenForFind(onFind: () => void): () => void {
  const target = globalThis as { addEventListener?(type: "keydown", listener: (event: KeyEventLike) => void, capture: boolean): void; removeEventListener?(type: "keydown", listener: (event: KeyEventLike) => void, capture: boolean): void };
  if (!web || !target.addEventListener) return () => {};
  const handler = (event: KeyEventLike) => {
    if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "f" || event.shiftKey || event.altKey) return;
    event.preventDefault();
    event.stopPropagation();
    onFind();
  };
  target.addEventListener("keydown", handler, true);
  return () => target.removeEventListener?.("keydown", handler, true);
}
interface KeyEventLike {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  preventDefault(): void;
  stopPropagation(): void;
}

// ---------------------------------------------------------------- clipboard images

function clipboardFiles(data: DataTransferLike | null | undefined): DomFile[] {
  if (!data) return [];
  const files: DomFile[] = [];
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind !== "file") continue;
    const file = item.getAsFile();
    if (file) files.push(file);
  }
  if (files.length === 0) files.push(...Array.from(data.files ?? []));
  return files;
}

/**
 * Paseo's usePasteImagesEffect: pasting images into the textarea attaches them instead of
 * inserting anything. Text pastes are left alone.
 */
export function listenForImagePaste(element: DomElement | null, onImages: (files: FileHandle[]) => void): () => void {
  if (!web || !element) return () => {};
  const handler = (event: DomEvent) => {
    const images = clipboardFiles(event.clipboardData).filter((file) => file.type.toLowerCase().startsWith("image/"));
    if (images.length === 0) return;
    event.preventDefault();
    onImages(
      images.map((file, index) => {
        // Screenshots arrive as a generic "image.png"; name them like pasted files.
        const generic = !file.name || /^image\.\w+$/i.test(file.name);
        const extension = (file.type.split("/")[1] ?? "png").replace("jpeg", "jpg");
        return { ...toHandle(file), name: generic ? `Pasted image ${index + 1}.${extension}` : file.name };
      }),
    );
  };
  element.addEventListener("paste", handler);
  return () => element.removeEventListener("paste", handler);
}

/** Browsers don't emit keypress for Cmd/Ctrl+Enter, so the queue shortcut listens on keydown. */
export function listenForQueueShortcut(element: DomElement | null, canQueue: () => boolean, onQueue: () => void): () => void {
  if (!web || !element) return () => {};
  const handler = (event: DomEvent) => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing || event.repeat || event.keyCode === 229 || !(event.metaKey || event.ctrlKey) || !canQueue()) return;
    event.preventDefault();
    onQueue();
  };
  element.addEventListener("keydown", handler);
  return () => element.removeEventListener("keydown", handler);
}

// ---------------------------------------------------------------- drag and drop

// Lucide "upload" (Paseo's drop backdrop icon), inlined because this overlay is plain DOM.
const UPLOAD_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"/><path d="m17 8-5-5-5 5"/><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/></svg>';

function hasFiles(data: DataTransferLike | null | undefined): boolean {
  return Array.from(data?.types ?? []).includes("Files");
}

/**
 * Paseo's FileDropZone for the chat pane: dragging files over `zone` dims it with the
 * "Drop files here" backdrop, and dropping hands the files over.
 */
export function listenForFileDrop(
  zone: DomElement | null,
  options: { label: string; background: string; foreground: string; isEnabled(): boolean; onFiles(files: FileHandle[]): void },
): () => void {
  if (!web || !zone || typeof zone.appendChild !== "function") return () => {};
  let depth = 0;
  let overlay: DomDiv | null = null;
  const show = () => {
    if (overlay) return;
    overlay = document.createElement("div");
    overlay.setAttribute("aria-hidden", "true");
    Object.assign(overlay.style, {
      position: "absolute",
      top: "0",
      left: "0",
      right: "0",
      bottom: "0",
      zIndex: "1000",
      display: "flex",
      flexDirection: "column",
      alignItems: "center",
      justifyContent: "center",
      gap: "8px",
      pointerEvents: "none",
      color: options.foreground,
    });
    overlay.innerHTML = `<div style="position:absolute;inset:0;background:${options.background};opacity:0.7"></div><div style="position:relative;display:flex;flex-direction:column;align-items:center;gap:8px">${UPLOAD_SVG}<div style="font-size:14px;font-weight:500">${options.label}</div></div>`;
    zone.appendChild!(overlay);
  };
  const hide = () => {
    depth = 0;
    overlay?.remove();
    overlay = null;
  };
  const onEnter = (event: DomEvent) => {
    if (!hasFiles(event.dataTransfer) || !options.isEnabled()) return;
    event.preventDefault();
    depth += 1;
    show();
  };
  const onOver = (event: DomEvent) => {
    if (!hasFiles(event.dataTransfer) || !options.isEnabled()) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    show();
  };
  const onLeave = (event: DomEvent) => {
    if (!hasFiles(event.dataTransfer)) return;
    depth = Math.max(0, depth - 1);
    if (depth === 0) hide();
  };
  const onDrop = (event: DomEvent) => {
    if (!hasFiles(event.dataTransfer)) return;
    event.preventDefault();
    hide();
    if (!options.isEnabled()) return;
    const files = Array.from(event.dataTransfer?.files ?? []);
    if (files.length > 0) options.onFiles(files.map(toHandle));
  };
  zone.addEventListener("dragenter", onEnter);
  zone.addEventListener("dragover", onOver);
  zone.addEventListener("dragleave", onLeave);
  zone.addEventListener("drop", onDrop);
  return () => {
    zone.removeEventListener("dragenter", onEnter);
    zone.removeEventListener("dragover", onOver);
    zone.removeEventListener("dragleave", onLeave);
    zone.removeEventListener("drop", onDrop);
    hide();
  };
}

// ---------------------------------------------------------------- textarea height

const COPIED_STYLES = [
  "fontFamily",
  "fontSize",
  "fontWeight",
  "fontStyle",
  "fontVariant",
  "lineHeight",
  "letterSpacing",
  "wordSpacing",
  "textTransform",
  "textIndent",
  "whiteSpace",
  "wordWrap",
  "overflowWrap",
  "wordBreak",
  "tabSize",
  "paddingTop",
  "paddingRight",
  "paddingBottom",
  "paddingLeft",
] as const;

export interface TextMeasurer {
  /** Content height of `text` laid out like `source` at `width`, or null when it can't be measured yet. */
  measure(source: DomElement | null, text: string, width: number, fontSize: number): number | null;
  dispose(): void;
}

/** Paseo's composer/input/height.web.ts: a hidden mirror textarea measures the draft's scrollHeight. */
export function createTextMeasurer(): TextMeasurer | null {
  if (!web || typeof document === "undefined") return null;
  const mirror = document.createElement("textarea");
  mirror.setAttribute("aria-hidden", "true");
  mirror.setAttribute("tabindex", "-1");
  mirror.readOnly = true;
  mirror.rows = 1;
  Object.assign(mirror.style, {
    position: "absolute",
    top: "0",
    left: "0",
    visibility: "hidden",
    pointerEvents: "none",
    overflow: "hidden",
    border: "0",
    margin: "0",
    resize: "none",
    zIndex: "-1",
    boxSizing: "border-box",
    height: "0",
  });
  document.body.appendChild(mirror);
  return {
    measure(source, text, width, fontSize) {
      if (!(width > 0)) return null;
      if (source && source.clientWidth > 0) {
        const computed = window.getComputedStyle(source);
        for (const property of COPIED_STYLES) mirror.style[property] = computed[property];
      } else {
        mirror.style.fontSize = `${fontSize}px`;
        mirror.style.lineHeight = `${fontSize * 1.4}px`;
        mirror.style.fontWeight = "normal";
        mirror.style.whiteSpace = "pre-wrap";
        mirror.style.wordWrap = "break-word";
        mirror.style.overflowWrap = "break-word";
        mirror.style.paddingTop = "0";
        mirror.style.paddingRight = "0";
        mirror.style.paddingBottom = "0";
        mirror.style.paddingLeft = "0";
      }
      mirror.style.width = `${width}px`;
      mirror.value = text.endsWith("\n") ? `${text} ` : text;
      return mirror.scrollHeight;
    },
    dispose: () => mirror.remove(),
  };
}

type ResizeObserverLike = { observe(target: unknown): void; disconnect(): void };
const ResizeObserverCtor = (globalThis as { ResizeObserver?: new (callback: () => void) => ResizeObserverLike }).ResizeObserver;

interface SurfaceElement {
  clientWidth: number;
  clientHeight: number;
  isConnected?: boolean;
  parentElement?: SurfaceElement | null;
  getAttribute?(name: string): string | null;
}
type MutationObserverLike = { observe(target: unknown, options: { attributes: boolean; attributeFilter: string[] }): void; disconnect(): void };

/** Layout presence, not viewport intersection: scrolling must not disconnect a surface. */
export function surfaceIsVisible(node: unknown): boolean {
  if (!node) return false;
  if (!web) return true;
  const element = node as SurfaceElement;
  if (element.isConnected === false || !(element.clientWidth > 0) || !(element.clientHeight > 0)) return false;
  for (let current: SurfaceElement | null | undefined = element; current; current = current.parentElement) {
    if (current.getAttribute?.("aria-hidden") === "true" || current.getAttribute?.("hidden") != null) return false;
    const style = window.getComputedStyle(current);
    if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return false;
  }
  return true;
}

/** Expo may retain a mounted screen under a hidden ancestor after navigation. */
export function observeSurfaceVisibility(node: unknown, onChange: () => void): () => void {
  if (!web || !node) return () => {};
  const element = node as SurfaceElement;
  const resize = ResizeObserverCtor ? new ResizeObserverCtor(onChange) : null;
  resize?.observe(element);
  const MutationObserverCtor = (globalThis as { MutationObserver?: new (callback: () => void) => MutationObserverLike }).MutationObserver;
  const mutation = MutationObserverCtor ? new MutationObserverCtor(onChange) : null;
  for (let current: SurfaceElement | null | undefined = element; current; current = current.parentElement) {
    mutation?.observe(current, { attributes: true, attributeFilter: ["style", "class", "hidden", "aria-hidden"] });
  }
  return () => { resize?.disconnect(); mutation?.disconnect(); };
}

/** A touch screen is present (an iPad, a touch laptop), even next to a mouse or trackpad. */
export function hasTouchScreen(): boolean {
  if (!web || typeof window === "undefined") return false;
  const query = (window as { matchMedia?: (query: string) => { matches: boolean } }).matchMedia?.("(any-pointer: coarse)");
  const points = (window as { navigator?: { maxTouchPoints?: number } }).navigator?.maxTouchPoints ?? 0;
  return Boolean(query?.matches) || points > 0;
}

// ---------------------------------------------------------------- focus

/** utils/web-focus.ts focusWithRetries: keeps trying for a moment while the surface mounts. */
export function focusWithRetries(element: () => DomElement | null, timeoutMs = 1500): () => void {
  if (!web) return () => {};
  let cancelled = false;
  const deadline = Date.now() + timeoutMs;
  const tick = () => {
    if (cancelled) return;
    const node = element();
    try {
      node?.focus?.();
    } catch {
      // ignore
    }
    if ((node && document.activeElement === node) || Date.now() >= deadline) return;
    requestAnimationFrame(() => requestAnimationFrame(tick));
  };
  requestAnimationFrame(tick);
  return () => {
    cancelled = true;
  };
}

// ---------------------------------------------------------------- app state and dialogs

/** A value from the browser's localStorage; null off the web or when storage can't be read. */
export function readWebStorage(key: string): string | null {
  if (!web) return null;
  try {
    return typeof localStorage === "undefined" ? null : localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** Writes to the browser's localStorage; a no-op off the web or when storage refuses (quota, disabled). */
export function writeWebStorage(key: string, value: string): void {
  if (!web) return;
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(key, value);
  } catch {
    // Quota exceeded or storage disabled.
  }
}

/** Adds a stylesheet to the page once, updating it when the CSS changes; a no-op off the web. */
export function ensureStyle(id: string, css: string): void {
  if (!web || typeof document === "undefined" || !document.head) return;
  const existing = document.getElementById(id);
  if (existing) {
    if (existing.textContent !== css) existing.textContent = css;
    return;
  }
  const node = document.createElement("style");
  node.id = id;
  node.textContent = css;
  document.head.appendChild(node);
}

/** Whether the pointer can hover, as on desktop web; false on phones, true when the browser can't say. */
export function hoverCapable(): boolean {
  if (!web) return false;
  try {
    return typeof window !== "undefined" && window.matchMedia ? window.matchMedia("(hover: hover)").matches : true;
  } catch {
    return true;
  }
}

/** Paseo's desktop dialog bridge and the browser's confirm(). */
const webHost = globalThis as unknown as {
  paseoDesktop?: { dialog?: { ask?: (message: string, options: { title: string; okLabel: string; cancelLabel: string; kind: "warning" | "info" }) => Promise<boolean> } };
  confirm?: (message?: string) => boolean;
};

export interface WebConfirmInput {
  title: string;
  message: string;
  confirmLabel: string;
  cancelLabel: string;
  destructive: boolean;
}

/** Paseo's confirmDialog on the web: the Electron dialog on desktop, confirm() in a browser. False off the web. */
export async function confirmOnWeb(input: WebConfirmInput): Promise<boolean> {
  if (!web) return false;
  (document.activeElement as { blur?: () => void } | null)?.blur?.();
  const ask = webHost.paseoDesktop?.dialog?.ask;
  if (typeof ask === "function") {
    return ask(input.message, { title: input.title, okLabel: input.confirmLabel, cancelLabel: input.cancelLabel, kind: input.destructive ? "warning" : "info" });
  }
  return webHost.confirm ? webHost.confirm(`${input.title}\n\n${input.message}`) : false;
}


// Shared DOM tooltips. The caller supplies appearance so this module never imports
// native.ts or typography.ts, which already use web helpers.
type TooltipSide = "top" | "bottom";
interface TooltipElement {
  closest(selector: string): TooltipElement | null;
  contains(node: unknown): boolean;
  getAttribute(name: string): string | null;
  getBoundingClientRect(): { left: number; top: number; width: number; height: number };
}
interface TooltipEvent { target: unknown; relatedTarget: unknown; pointerType?: string; key?: string }
export interface WebTooltipAppearance {
  borderColor: string; backgroundColor: string; color: string; mutedColor: string;
  boxShadow: string; fontSize: number; detailFontSize: number;
}
const SELECTOR = "[data-pb-tip]";
const DELAY_MS = 300;
const OFFSET = 8;
const EDGE = 8;
/** Paseo's compact breakpoint (styles/unistyles.ts: md starts at 720). */
const COMPACT_WIDTH = 720;
const UI_FONT = "system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";


export function webTooltipsShown(): boolean {
  return web && typeof window !== "undefined" && window.innerWidth >= COMPACT_WIDTH;
}

/** Starts the shared tooltip on web; returns its cleanup. */
export function installWebTooltips(appearance: () => WebTooltipAppearance): () => void {
  if (!web || typeof document === "undefined") return () => {};
  let anchor: TooltipElement | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let bubble: DomDiv | null = null;

  const hide = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    anchor = null;
    if (bubble) bubble.style.opacity = "0";
  };

  const show = (target: TooltipElement) => {
    const label = target.getAttribute("data-pb-tip");
    if (!label || !webTooltipsShown()) return;
    const look = appearance();
    bubble ??= document.createElement("div");
    Object.assign(bubble.style, {
      position: "fixed",
      zIndex: "2147483000",
      pointerEvents: "none",
      maxWidth: "280px",
      padding: "4px 8px",
      borderRadius: "12px",
      borderWidth: "1px",
      borderStyle: "solid",
      borderColor: look.borderColor,
      backgroundColor: look.backgroundColor,
      color: look.color,
      boxShadow: look.boxShadow,
      fontFamily: window.getComputedStyle(target).fontFamily || UI_FONT,
      fontSize: `${look.fontSize}px`,
      lineHeight: "1.4",
      whiteSpace: "normal",
      transition: "opacity 80ms ease-out",
      opacity: "0",
      left: "-9999px",
      top: "-9999px",
    });
    const lines = target.getAttribute("data-pb-tip-lines")?.split("\n") ?? [];
    const details = target.getAttribute("data-pb-tip-details")?.split("\n") ?? [];
    bubble.style.minWidth = details.length ? "200px" : "0";
    bubble.textContent = "";
    // Paseo's context meter tooltip: foreground 14pt lines, then muted 12pt details, 6 apart.
    [label, ...lines, ...details].forEach((text, index) => {
      const line = document.createElement("div");
      line.textContent = text;
      const detail = index > lines.length;
      Object.assign(line.style, {
        marginTop: index === 0 ? "0" : "6px",
        color: detail ? look.mutedColor : "inherit",
        fontSize: detail ? `${look.detailFontSize}px` : "inherit",
      });
      bubble?.appendChild(line);
    });
    bubble.setAttribute("role", "tooltip");
    document.body.appendChild(bubble);
    const rect = target.getBoundingClientRect();
    const width = bubble.offsetWidth;
    const height = bubble.offsetHeight;
    const wanted = (target.getAttribute("data-pb-tip-side") as TooltipSide | null) ?? "top";
    const above = rect.top - height - OFFSET;
    const below = rect.top + rect.height + OFFSET;
    // Paseo flips to the other side when the preferred one hasn't the room.
    const side: TooltipSide = wanted === "top" ? (above < EDGE && below + height <= window.innerHeight - EDGE ? "bottom" : "top") : below + height > window.innerHeight - EDGE && above >= EDGE ? "top" : "bottom";
    const left = Math.max(EDGE, Math.min(window.innerWidth - width - EDGE, rect.left + (rect.width - width) / 2));
    bubble.style.left = `${left}px`;
    bubble.style.top = `${Math.max(EDGE, Math.min(window.innerHeight - height - EDGE, side === "top" ? above : below))}px`;
    bubble.style.opacity = "1";
  };

  const over = (event: TooltipEvent) => {
    if (event.pointerType === "touch") return;
    const target = (event.target as TooltipElement | null)?.closest?.(SELECTOR) ?? null;
    if (target === anchor) return;
    hide();
    if (!target) return;
    anchor = target;
    timer = setTimeout(
      () => {
        timer = null;
        if (anchor === target) show(target);
      },
      Number(target.getAttribute("data-pb-tip-delay") ?? DELAY_MS),
    );
  };
  const out = (event: TooltipEvent) => {
    if (anchor && !anchor.contains(event.relatedTarget)) hide();
  };
  const key = (event: { key?: string }) => {
    if (event.key === "Escape") hide();
  };

  document.addEventListener("pointerover", over, true);
  document.addEventListener("pointerout", out, true);
  document.addEventListener("pointerdown", hide, true);
  document.addEventListener("keydown", key, true);
  document.addEventListener("scroll", hide, true);
  document.addEventListener("wheel", hide, true);
  return () => {
    hide();
    bubble?.remove();
    document.removeEventListener("pointerover", over, true);
    document.removeEventListener("pointerout", out, true);
    document.removeEventListener("pointerdown", hide, true);
    document.removeEventListener("keydown", key, true);
    document.removeEventListener("scroll", hide, true);
    document.removeEventListener("wheel", hide, true);
  };
}
