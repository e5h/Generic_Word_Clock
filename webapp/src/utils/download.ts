export function downloadBytesAsFile(
  bytes: Uint8Array,
  filename: string,
  mimeType = "application/octet-stream",
): void {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy.buffer], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

export function downloadTextAsFile(
  text: string,
  filename: string,
  mimeType = "text/plain;charset=utf-8",
): void {
  const bytes = new TextEncoder().encode(text);
  downloadBytesAsFile(bytes, filename, mimeType);
}

export interface StaggeredTextFileItem {
  filename: string;
  content: string;
  mimeType?: string;
}

export function downloadStaggeredTextFiles(
  files: readonly StaggeredTextFileItem[],
  delayMs = 120,
): void {
  files.forEach((file, index) => {
    const trigger = () =>
      downloadTextAsFile(
        file.content,
        file.filename,
        file.mimeType ?? "text/plain;charset=utf-8",
      );
    if (index === 0 || delayMs <= 0) {
      trigger();
    } else {
      setTimeout(trigger, index * delayMs);
    }
  });
}
