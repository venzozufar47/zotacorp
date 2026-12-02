-- Unggah bukti telat gagal ("Failed to upload file") untuk semua foto.
--
-- Klien mengompresi gambar lewat compressImageFile() dan sejak Agustus 2026
-- keluarannya WebP. Rute /api/attendance/upload-proof sudah menerima image/webp,
-- tetapi bucket late-proofs hanya mengizinkan jpeg, png, dan pdf, sehingga
-- Storage menolak setiap foto. Tambahkan image/webp ke daftar bucket.

update storage.buckets
set allowed_mime_types = array['image/jpeg', 'image/png', 'image/webp', 'application/pdf']
where id = 'late-proofs';
