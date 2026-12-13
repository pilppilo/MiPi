import { type Attachment, MAX_SIDE, MAX_UPLOAD, raster } from "../lib/chat-images.ts";

export async function photo(file: File): Promise<Attachment> {
  if (file.size > 32 * 1024 * 1024) throw new Error("Choose an image smaller than 32 MiB.");
  const { width, height } = raster(new Uint8Array(await file.arrayBuffer()), 16384);
  if (width * height > 50_000_000) throw new Error("Choose an image of at most 50 megapixels.");
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    // Older WebKit rejects the option but supports decoding with browser defaults.
    bitmap = await createImageBitmap(file);
  }
  try {
    const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) throw new Error("Unable to resize this image.");
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
    let mimeType = "image/jpeg";
    for (let i = 3; i < pixels.length; i += 4)
      if (pixels[i] !== 255) {
        mimeType = "image/png";
        break;
      }
    const blob = await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error("Could not encode image."))),
        mimeType,
        0.8,
      ),
    );
    if (blob.size > MAX_UPLOAD) throw new Error("Image exceeds 2 MiB after resizing.");
    return await new Promise<Attachment>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () =>
        resolve({ mimeType: blob.type || mimeType, data: String(reader.result).split(",")[1]! });
      reader.onerror = () => reject(new Error("Could not read image."));
      reader.readAsDataURL(blob);
    });
  } finally {
    bitmap.close();
  }
}
