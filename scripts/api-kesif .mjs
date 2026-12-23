// Entegra API keşif (5. tur): tek bir siparişi API'de arar ve nasıl göründüğünü raporlar.
// Önce takip edilen durumlarda (9, 16, 17, 5, 15), bulamazsa diğer bütün durumlarda (1–40) arar.
// Kişisel veri yazdırılmaz (ad, adres, telefon, e-posta yok).
//
// Ortam: ENTEGRA_EMAIL, ENTEGRA_PASSWORD, GUN (varsayılan 120)

import { girisYap, tumSiparisler, istanbulGun } from "./entegra-api.mjs";

const ARANAN = "4314695034";
const TAKIP = ["9", "16", "17", "5", "15"];
const ALANLAR = ["id", "no", "order_number", "platform_reference_no", "supplier_id", "supplier_order_id", "supplier",
  "status", "store_order_status_name", "datetime", "date_change", "date_add", "grand_total"];

const eslesir = (s) => [s.order_number, s.platform_reference_no, s.supplier_id, s.supplier_order_id, s.id, s.no]
  .some((v) => v != null && String(v).includes(ARANAN));

function yaz(s, nerede) {
  console.log(`\n== BULUNDU (${nerede}) ==`);
  for (const k of ALANLAR) console.log(`   ${k}: ${s[k] ?? "-"}`);
  const u = s.order_product || [];
  console.log(`   ürün sayısı: ${u.length}${u.length ? " · ürün durumları: " + u.map((x) => x.status).join(", ") : ""}`);
}

async function main() {
  const gun = Number(process.env.GUN || 120);
  const baslangic = istanbulGun(-gun), bitis = istanbulGun(0);
  console.log(`Entegra API keşif (5. tur: sipariş arama) · aranan: ${ARANAN} · ${baslangic} – ${bitis}`);
  const token = await girisYap();
  console.log("Giriş: başarılı");

  let bulundu = 0;
  for (const kod of TAKIP) {
    const { siparisler } = await tumSiparisler(token, { baslangic, bitis, ekParametre: { status: kod } }, { maxSayfa: 300 });
    console.log(`  status=${kod}: ${siparisler.length} sipariş tarandı`);
    for (const s of siparisler.filter(eslesir)) { yaz(s, `takip edilen durum ${kod}`); bulundu++; }
  }
  if (!bulundu) {
    console.log("\nTakip edilen durumlarda yok. Diğer durumlarda aranıyor…");
    for (let k = 1; k <= 40 && !bulundu; k++) {
      const kod = String(k);
      if (TAKIP.includes(kod)) continue;
      const { siparisler } = await tumSiparisler(token, { baslangic, bitis, ekParametre: { status: kod } }, { maxSayfa: 400 });
      if (siparisler.length) console.log(`  status=${kod}: ${siparisler.length} sipariş tarandı`);
      for (const s of siparisler.filter(eslesir)) { yaz(s, `durum ${kod}`); bulundu++; }
    }
  }
  if (!bulundu) {
    console.log(`\nSONUÇ: ${ARANAN} son ${gun} günde verilmiş siparişler arasında API'de bulunamadı.`);
    console.log("Tarih filtresi sipariş tarihine göre çalışıyor; sipariş daha eski olabilir ya da API'de bambaşka bir numarayla duruyor olabilir.");
  }
  console.log("\nKeşif bitti. Bu çıktıyı kopyalayıp gönderin.");
}

main().catch((e) => { console.error("Keşif hatası:", e.message); process.exitCode = 1; });
