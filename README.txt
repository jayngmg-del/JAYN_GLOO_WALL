JAYN GLOO WALL STUDIO

Struktur project:
- index.html                 Halaman aplikasi
- styles.css                 Tampilan dan layout
- app.js                     Fungsi 3D, editor texture, dan ekspor
- assets/meta.json           Data metadata model
- assets/astcenc.wasm        Mesin kompresi ASTC
- assets/bundles/*.bundle    Data bundle model Free Fire
- vendor/astc-loader.js       Runtime ASTC
- vendor/astc-api.js         API ASTC
- vendor/three-and-engine.js Three.js, ZIP, dan bundle patch engine

PENGGUNAAN
Unggah seluruh isi folder ini ke repository dengan struktur folder tetap sama.
Jalankan melalui hosting web statis (contohnya GitHub Pages atau server lokal).
Aplikasi menggunakan fetch untuk membaca aset, jadi jangan membuka index.html langsung melalui alamat file://.

ALUR
1. Pilih model atau ganti skin.
2. Buka Editor Texture.
3. Pindahkan texture ke editor, lalu pilih/tambah/gandakan foto.
4. Pilih Foto 1, Foto 2, dan seterusnya untuk mengatur layer masing-masing.
5. Tekan Terapkan Texture ke Model.
6. Tekan Proses, pilih FF ORI atau FF MAX, lalu file ZIP diunduh otomatis.

Catatan: proses ekspor mempertahankan ukuran file bundle dan lokasi file di dalam ZIP mengikuti struktur gameassetbundles yang digunakan project ini.
