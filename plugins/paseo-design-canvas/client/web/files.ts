/** Whether this client can open a file picker: the web and desktop apps, not the phone apps. */
export const canPickFiles = typeof document !== "undefined" && typeof document.createElement === "function";

const IMAGE_EXT = /\.(?:png|jpe?g|webp|gif|svg)$/i;
export const ALLOWED_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
  "image/svg+xml",
]);

export function inferImageMime(file: File): string | null {
  const mime = file.type.trim().toLowerCase();
  if (ALLOWED_IMAGE_MIMES.has(mime)) return mime === "image/jpg" ? "image/jpeg" : mime;
  const lower = file.name.toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  return null;
}

export function isImageFile(file: File): boolean {
  return inferImageMime(file) !== null || IMAGE_EXT.test(file.name);
}

/** Asks the user for a zip. Resolves null when they cancel (where the browser says so). */
export function pickZip(): Promise<File | null> {
  return pickSingleFile(".zip,application/zip");
}

/** Asks the user for a local image file to insert or replace on an artboard. */
export function pickImage(): Promise<File | null> {
  return pickSingleFile("image/png,image/jpeg,image/webp,image/gif,image/svg+xml,.png,.jpg,.jpeg,.webp,.gif,.svg");
}

function pickSingleFile(accept: string): Promise<File | null> {
  if (!canPickFiles) return Promise.resolve(null);
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = accept;
    input.style.display = "none";
    const done = (file: File | null) => {
      input.remove();
      resolve(file);
    };
    input.addEventListener("change", () => done(input.files?.[0] ?? null));
    input.addEventListener("cancel", () => done(null));
    document.body.append(input);
    input.click();
  });
}

export async function fileToBase64(file: Blob): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(binary);
}

/** Extracts the first image file from a clipboard paste event, if any. */
export function extractClipboardImage(event: ClipboardEvent): File | null {
  const items = Array.from(event.clipboardData?.items ?? []);
  for (const item of items) {
    if (item.kind !== "file") continue;
    const file = item.getAsFile();
    if (file && isImageFile(file)) return file;
  }
  const files = Array.from(event.clipboardData?.files ?? []);
  return files.find(isImageFile) ?? null;
}

/** Triggers a browser download from a base64 payload. */
export function downloadBase64File(
  win: Window & typeof globalThis,
  doc: Document,
  container: HTMLElement,
  fileName: string,
  base64: string,
  mimeType: string,
): void {
  const binary = win.atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  const url = win.URL.createObjectURL(new win.Blob([bytes], { type: mimeType }));
  const link = doc.createElement("a");
  link.href = url;
  link.download = fileName;
  link.style.display = "none";
  container.append(link);
  link.click();
  link.remove();
  setTimeout(() => win.URL.revokeObjectURL(url), 30_000);
}

export interface FileDropHandlers {
  enter(): void;
  leave(): void;
  drop(file: File | null): void;
}

/** Lets .zip files be dropped on an element. Web only; returns the cleanup. */
export function watchFileDrops(host: HTMLElement, handlers: FileDropHandlers): () => void {
  let depth = 0;
  const carriesFiles = (event: DragEvent) => Array.from(event.dataTransfer?.types ?? []).includes("Files");
  const onEnter = (event: DragEvent) => {
    if (!carriesFiles(event)) return;
    event.preventDefault();
    if (depth++ === 0) handlers.enter();
  };
  const onOver = (event: DragEvent) => {
    if (!carriesFiles(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
  };
  const onLeave = (event: DragEvent) => {
    if (!carriesFiles(event)) return;
    if (--depth <= 0) {
      depth = 0;
      handlers.leave();
    }
  };
  const onDrop = (event: DragEvent) => {
    if (!carriesFiles(event)) return;
    event.preventDefault();
    depth = 0;
    handlers.leave();
    const files = Array.from(event.dataTransfer?.files ?? []);
    handlers.drop(files.find((file) => /\.zip$/i.test(file.name) || file.type === "application/zip") ?? null);
  };
  host.addEventListener("dragenter", onEnter);
  host.addEventListener("dragover", onOver);
  host.addEventListener("dragleave", onLeave);
  host.addEventListener("drop", onDrop);
  return () => {
    host.removeEventListener("dragenter", onEnter);
    host.removeEventListener("dragover", onOver);
    host.removeEventListener("dragleave", onLeave);
    host.removeEventListener("drop", onDrop);
  };
}
