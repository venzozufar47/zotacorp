/** Batas panjang data URL yang diterima server (lihat `isSignatureDataUrl`). */
const MAX_LENGTH = 400_000;

/** Gambar tanda tangan → data URL selebar maksimal 600 px, supaya ringan disimpan di baris SP. */
export async function signatureToDataUrl(blob: Blob): Promise<string> {
  const bitmap = await createImageBitmap(blob);
  const draw = (maxWidth: number, background?: string) => {
    const scale = Math.min(1, maxWidth / bitmap.width, maxWidth / bitmap.height);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const ctx = canvas.getContext("2d")!;
    if (background) {
      ctx.fillStyle = background;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return canvas;
  };
  let url = draw(600).toDataURL("image/png");
  // Foto tanda tangan yang diunggah bisa terlalu besar sebagai PNG: pakai JPEG berlatar putih.
  if (url.length > MAX_LENGTH) url = draw(600, "white").toDataURL("image/jpeg", 0.8);
  bitmap.close();
  return url;
}
