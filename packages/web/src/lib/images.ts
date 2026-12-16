// Images the operator pastes into the composer, and how a transcript row shows them again. The
// bytes travel inside the prompt as base64 and come back in the stored message, so the page keeps
// no copy of its own.
import type { ImageAttachment } from "@stigmergy-dev/protocol";

/** The image files a paste or drop carried, in the order the clipboard listed them. */
export function pastedImages(data: DataTransfer | null): File[] {
  if (data === null) return [];
  return [...data.items]
    .filter((item) => item.kind === "file" && item.type.startsWith("image/"))
    .map((item) => item.getAsFile())
    .filter((file): file is File => file !== null);
}

/** A file as the prompt carries it: its bytes in base64, with the type the agent needs to read it. */
export async function attachment(file: File): Promise<ImageAttachment> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  // In slices, because spreading a whole screenshot into one call overflows the argument limit.
  for (let start = 0; start < bytes.length; start += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(start, start + 0x8000));
  }
  return {
    data: btoa(binary),
    mimeType: file.type,
    ...(file.name === "" ? {} : { name: file.name }),
  };
}

/** A URL an `<img>` can show the image from, with nothing fetched. */
export function imageUrl(image: ImageAttachment): string {
  return `data:${image.mimeType};base64,${image.data}`;
}
