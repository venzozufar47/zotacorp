# Font aplikasi

Berkas subset "latin" dari Google Fonts, disimpan di repo supaya build tidak bergantung pada fonts.gstatic.com
(unduhannya gagal di Vercel pada 23 dan 26 Desember 2026). Dimuat lewat `next/font/local` di `src/app/layout.tsx`.

| Berkas | Font | Bobot |
|---|---|---|
| `plus-jakarta-sans-latin.woff2` | Plus Jakarta Sans (variabel) | 400–700 |
| `poppins-latin-600.woff2`, `poppins-latin-700.woff2` | Poppins | 600, 700 |

Keduanya berlisensi SIL Open Font License 1.1 (https://openfontlicense.org).
