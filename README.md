# Sayı Avı

İki kişilik, canlı oynanan sayı tahmin oyunu.

- Her oyuncu 3–7 haneli gizli bir sayı tutar (rakamlar tekrar edebilir).
- Sırayla ya bir rakam sorulur ("7 var mı?" → kaç tane olduğu) ya da sayının tamamı tahmin edilir (→ kaç hanenin yeri doğru).
- En fazla 10 rakam sorusu, sınırsız tahmin. Önce bulan kazanır.

Hamleler herkese açık bir MQTT aracı sunucu (broker.emqx.io) üzerinden iletilir; gizli sayılar telefondan hiç çıkmaz, sunucuya sadece sorular ve cevaplar gider.
