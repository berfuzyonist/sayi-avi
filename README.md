# Çift Oyunları

İki kişilik, canlı oynanan oyunlar. Ana sayfadan oyun seçilir, oda kurulur, link eşe gönderilir.

- `common/room.js` – ortak altyapı: oda kodu, bağlantı (MQTT + ntfy.sh yedek hat), lobi, emoji, rövanş
- `common/ui.css` – ortak tasarım
- Her oyun kendi klasöründe: `sayi/`, `xox/`, `dortbagla/`, `amiral/`, `sudoku/`, `pinball/`, `adamasmaca/`, `kutular/`, `hafiza/`

Gizli bilgiler (gizli sayı, gemi yerleri, tutulan kelime) sadece sahibinin telefonunda kalır; diğer tarafa yalnızca cevaplar gider.
