# Chart monitor: penjelasan visual

Monitor ini membaca sinyal yang **digambar indikator** di TradingView Desktop, lalu mengirim yang baru
ke Discord. Alert-only: tidak ada eksekusi order.

Baca dari atas ke bawah: gambaran besar dulu, baru detail. Cara menjalankannya ada di
[README](../README.md).

## 1. Gambaran besar

```mermaid
flowchart LR
  TV["TradingView Desktop<br/>chart + indikator<br/>(port 9222)"]
  M["Chart monitor<br/>npm run monitor"]
  DB[("PostgreSQL<br/>sinyal + kesehatan")]
  F["File cadangan<br/>.monitor-pending.jsonl"]
  D["Discord"]

  M -- "1. baca chart / reload" --> TV
  TV -- "2. label dan garis" --> M
  M -- "3. mana yang sudah pernah?" --> DB
  M -- "4. kirim yang baru" --> D
  M -- "5. catat" --> DB
  M -. "kalau database menolak" .-> F
```

## 2. Peta file

Panah artinya "memanggil" atau "memakai". Semua file ada di `src/chart-monitor/`, kecuali
`shared/discord.ts`.

```mermaid
flowchart LR
  main["main.ts<br/>start dan jadwal"]
  monitor["monitor.ts<br/>satu pengecekan"]
  recovery["chart-recovery.ts<br/>baca, reload kalau macet"]
  reader["chart-reader.ts<br/>JavaScript untuk chart"]
  cdp["cdp.ts<br/>bicara dengan TradingView"]
  fresh["freshness.ts<br/>candle yang harusnya ada"]
  market["market.ts<br/>jam pasar gold"]
  schedule["schedule.ts<br/>waktu candle"]
  signals["signals.ts<br/>label jadi sinyal"]
  format["format.ts<br/>teks pesan"]
  store["store.ts<br/>PostgreSQL"]
  fallback["fallback.ts<br/>file cadangan"]
  discord["shared/discord.ts<br/>kirim ke Discord"]

  main --> monitor
  monitor --> recovery
  monitor --> signals
  monitor --> format
  monitor --> store
  monitor --> fallback
  monitor --> discord

  recovery --> reader
  recovery --> fresh
  reader --> cdp
  fresh --> market
  fresh --> schedule
```

Diagram ini hanya menggambar jalur **satu pengecekan**. `main.ts` juga menyiapkan semuanya:

- membaca setting lewat `config.ts`,
- memakai `schedule.ts` dan `market.ts` untuk jadwal,
- di fungsi `buildDeps`, membuat koneksi ke database (`store.ts`), Discord, file cadangan, dan
  TradingView (`chart-reader.ts` dan `cdp.ts`), lalu **memberikannya** ke `monitor.ts`.

Jadi `monitor.ts` tidak membuat koneksi sendiri. Makanya di tes, semua koneksi itu bisa diganti
versi palsu. Panah `chart-reader.ts` ke `cdp.ts` juga tersambung lewat `buildDeps`, bukan lewat
`import`.

## 3. Dari start sampai jadwal

```mermaid
flowchart TD
  A["npm run monitor"] --> B["main: baca config, migrasi database"]
  B --> C["Cek pertama, langsung jalan<br/>(walaupun pasar tutup)"]
  C --> D{"pakai --once?"}
  D -- ya --> E["selesai"]
  D -- tidak --> F["runSchedule: tunggu jadwal<br/>M15: menit :01 :16 :31 :46"]
  F --> G{"candle yang baru tutup<br/>masuk jam pasar?"}
  G -- tidak --> F
  G -- ya --> H["checkOnce"]
  H --> F
```

Lihat [main.ts: main](../src/chart-monitor/main.ts#L125) dan
[main.ts: runSchedule](../src/chart-monitor/main.ts#L65).

## 4. Satu pengecekan (`checkOnce`)

Ini bagian paling penting. Kalau paham diagram ini, sisanya tinggal detail.

```mermaid
flowchart TD
  A["loadHealth:<br/>sudah berapa kali gagal?"] --> B["readCurrentChart<br/>(lihat bagian 5)"]
  B -- "error: chart tidak terbaca" --> X["recordReadFailure<br/>hitung gagal"]
  B -- "terbaca" --> C{"chart terbaru?<br/>frozen = null"}
  C -- ya --> D["settleHealth<br/>reset hitungan gagal"]
  C -- "tidak, masih macet" --> E
  D --> E{"pernah baseline?"}
  E -- belum --> F["recordBaseline<br/>catat semua, tidak kirim sinyal"]
  E -- sudah --> G["flushPending<br/>pindahkan isi file cadangan ke database"]
  G --> H["sinyal baru = sinyal di chart<br/>dikurangi yang sudah tercatat"]
  H --> I["announce satu per satu<br/>(lihat bagian 6)"]
  F --> J{"chart tadi macet?"}
  I --> J
  J -- tidak --> K["selesai: hasil normal"]
  J -- ya --> X
```

Catatan:

- **Peringatan "monitor bermasalah"** dikirim setelah **2 kegagalan berturut-turut**, sekali saja.
  Setelah chart pulih, ada satu pesan "pulih".
- Chart yang macet **tetap diproses sinyalnya**, baru dihitung gagal.
- Kalau pengiriman sinyal ke Discord gagal, pengecekan berhenti dengan alasan itu. Kalau chartnya
  juga macet, kegagalan chart tetap dihitung.

Lihat [monitor.ts: checkOnce](../src/chart-monitor/monitor.ts#L182).

## 5. Chart macet (`readCurrentChart`)

```mermaid
flowchart TD
  A["baca chart"] --> B{"halaman, simbol, timeframe,<br/>indikator, waktu candle<br/>semuanya oke?"}
  B -- tidak --> ERR["lempar error<br/>(tidak reload)"]
  B -- ya --> C{"candle yang seharusnya<br/>sudah ada?"}
  C -- ya --> OK["pakai chart ini<br/>frozen = null"]
  C -- tidak --> D{"auto reload aktif?"}
  D -- tidak --> OLD["pakai chart lama<br/>frozen = alasannya"]
  D -- ya --> E["reloadChart"]
  E -- "offline atau gagal" --> OLD
  E -- berhasil --> F["tunggu 3 detik, baca lagi"]
  F --> G{"candle terbaru dan jumlah label<br/>sama 2x berturut-turut?"}
  G -- ya --> OK2["pakai chart baru<br/>frozen = null"]
  G -- belum --> H{"sudah 20 kali?"}
  H -- belum --> F
  H -- sudah --> OLD
```

Pengaman tambahan: kalau sebelum reload ada label, hasil **0 label** setelah reload ditolak, karena
artinya indikator belum selesai menggambar.

### Bagaimana tahu candle "seharusnya sudah ada"?

[freshness.ts](../src/chart-monitor/freshness.ts#L13) mengambil candle yang sedang berjalan (dengan
toleransi 30 detik), lalu **mundur** selama waktu itu jatuh di akhir pekan atau jeda harian gold.

| Waktu cek (WIB) | Seharusnya ada | Candle terakhir di chart | Hasil |
|---|---|---|---|
| Senin 06:46 | 06:45 | 06:45 | normal |
| Senin 06:46 | 06:45 | 06:30 | **macet** |
| Selasa 05:16, jeda harian (musim dingin AS) | 04:45 | 04:45 | normal |

Hari libur dan pasar yang tutup lebih awal **belum dikenali**.

## 6. Mengirim satu sinyal (`announce`)

```mermaid
sequenceDiagram
  participant M as monitor.ts
  participant D as Discord
  participant DB as PostgreSQL
  participant F as File cadangan

  M->>D: kirim pesan sinyal
  alt Discord gagal
    D-->>M: error
    Note over M: tidak dicatat, jadi dicoba lagi di cek berikutnya
  else Discord berhasil
    D-->>M: ok
    M->>DB: catat sebagai announced
    opt database menolak
      DB-->>M: error
      M->>F: simpan di file cadangan
      Note over M,F: dihitung sudah terkirim, jadi tidak dikirim dua kali
    end
  end
```

Urutannya **kirim dulu, baru catat**. Jadi sinyal yang gagal terkirim tidak dianggap sudah dikirim.

Lihat [monitor.ts: announce](../src/chart-monitor/monitor.ts#L113).

## 7. Dari gambar di chart menjadi sinyal

Indikator tidak menyimpan data. Ia hanya menggambar label dan garis.

```mermaid
flowchart LR
  A["label SL dan label TP<br/>di posisi x yang sama"] --> C["satu sinyal"]
  B["garis titik-titik<br/>di posisi x itu"] -- "jadi harga entry" --> C
  C --> D["arah: harga TP di atas harga SL = BUY<br/>selain itu SELL"]
  C --> E["dibandingkan dengan sinyal<br/>yang sudah diingat"]
  E --> F{"arah sama, dan entry, SL, TP<br/>masing-masing beda<br/>maksimal 0.05 USD?"}
  F -- ya --> G["sudah pernah: lewati"]
  F -- tidak --> H["sinyal baru: kirim"]
```

Kenapa tidak dicocokkan persis? TradingView bisa menghitung ulang sinyal lama dengan selisih
sepersekian sen. Pernah terjadi TP `3671.0553` terbaca ulang sebagai `3671.0538`. Setelah dibulatkan
jadi `3671.06` dan `3671.05`, sehingga sinyal lama terkirim lagi. Karena itu dipakai toleransi. Kalau
salah satu entry tidak terbaca, yang dibandingkan SL dan TP saja. Pergeseran yang lebih dari 0.05 USD
tetap dianggap sinyal baru.

Setiap sinyal juga punya **key**, contohnya `BUY|3624.30|3699.21`. Key cuma menamai baris di database
dan file cadangan, **bukan** penentu apakah sinyalnya sudah pernah dikirim. Posisi `x` tidak dipakai
sebagai identitas karena tidak stabil antar pembacaan.

Lihat [signals.ts: extractSignals](../src/chart-monitor/signals.ts#L92) dan
[signals.ts: isSameSignal](../src/chart-monitor/signals.ts#L32).

## 8. Urutan membaca code

Ikuti urutan ini. Baca satu fungsi, lalu cocokkan dengan diagramnya.

| Urutan | Buka | Pertanyaan yang dijawab | Diagram |
|---|---|---|---|
| 1 | [monitor.ts: checkOnce](../src/chart-monitor/monitor.ts#L182) | Satu pengecekan ngapain saja? | 4 |
| 2 | [monitor.ts: processSignals](../src/chart-monitor/monitor.ts#L142) | Mana yang dianggap sinyal baru? | 4 |
| 3 | [monitor.ts: announce](../src/chart-monitor/monitor.ts#L113) | Bagaimana kirim dan catat? | 6 |
| 4 | [signals.ts: extractSignals](../src/chart-monitor/signals.ts#L92) | Dari mana sinyal berasal? | 7 |
| 5 | [chart-recovery.ts: readCurrentChart](../src/chart-monitor/chart-recovery.ts#L98) | Kapan reload? | 5 |
| 6 | [freshness.ts: findStaleness](../src/chart-monitor/freshness.ts#L23) | Kapan dianggap macet? | 5 |
| 7 | [main.ts: main](../src/chart-monitor/main.ts#L125) | Bagaimana semuanya dinyalakan? | 3 |
| Terakhir | [chart-reader.ts](../src/chart-monitor/chart-reader.ts#L38) dan [cdp.ts](../src/chart-monitor/cdp.ts#L84) | Bagaimana bicara dengan TradingView? | 1 |

`chart-reader.ts` dan `cdp.ts` paling teknis, karena membaca bagian dalam TradingView. Tidak perlu
paham keduanya untuk mengerti alurnya.

Tes juga bisa dibaca sebagai contoh: nama tes di
[chart-recovery.test.ts](../test/chart-monitor/chart-recovery.test.ts) dan
[monitor.test.ts](../test/chart-monitor/monitor.test.ts) menjelaskan perilaku satu per satu.

> Nomor baris pada link bisa bergeser kalau code berubah. Cari nama fungsinya kalau tidak pas.
