// Entegra API keşif (4. tur): hangi durum kodunda sipariş var?
// 1–40 arası her durum kodunu dener; sipariş varsa adedini, pazaryerindeki durum dağılımını
// ve en yeni 3 siparişin numarasını yazar (panelden hangi duruma karşılık geldiği kontrol edilsin diye).
// Kişisel veri yazdırılmaz.
//
// Ortam: ENTEGRA_EMAIL, ENTEGRA_PASSWORD, GUN (varsayılan 60)

import { girisYap, siparisSayfasi, siparisDizisi, istanbulGun } from "./entegra-api.mjs";

const BILINEN = { "1": "Yeni Sipariş", "2": "Onaylandı", "9": "İade İptal", "16": "Değişim Yapıldı", "17": "Kısmi İade Yapıldı" };

async function main() {
  const gun = Number(process.env.GUN || 60);
  const baslangic = istanbulGun(-gun), bitis = istanbulGun(0);
  console.log(`Entegra API keşif (4. tur: durum kodları) · ${baslangic} – ${bitis}`);
  const token = await girisYap();
  console.log("Giriş: başarılı\n");

  for (let kod = 1; kod <= 40; kod++) {
    const k = String(kod);
    let y;
    try { y = await siparisSayfasi(token, 1, { baslangic, bitis, ekParametre: { status: k } }); }
    catch (e) { console.log(`  status=${k}: hata (${e.message.slice(0, 80)})`); continue; }
    const dizi = siparisDizisi(y).filter((s) => String(s.status) === k);
    const toplam = (y && typeof y === "object" && !Array.isArray(y))
      ? Object.values(y).find((v) => typeof v === "number") : null;
    if (!dizi.length) continue;
    const pz = new Map();
    dizi.forEach((s) => { const d = s.store_order_status_name || "(boş)"; pz.set(d, (pz.get(d) || 0) + 1); });
    const ornek = [...dizi].sort((a, b) => String(b.datetime).localeCompare(String(a.datetime))).slice(0, 3);
    console.log(`== status = ${k}${BILINEN[k] ? " (" + BILINEN[k] + ")" : "  ← ADI BİLİNMİYOR"} · ${toplam ?? dizi.length} sipariş`);
    console.log(`   pazaryerindeki durum: ${[...pz].sort((a, b) => b[1] - a[1]).map(([v, n]) => `${v} (${n})`).join(" | ")}`);
    if (!BILINEN[k]) for (const s of ornek) console.log(`   → sipariş no: ${s.order_number} · ${s.supplier} · ${String(s.datetime || "").slice(0, 10)}`);
  }
  console.log("\nKeşif bitti. Bu çıktıyı kopyalayıp gönderin.");
}

main().catch((e) => { console.error("Keşif hatası:", e.message); process.exitCode = 1; });
