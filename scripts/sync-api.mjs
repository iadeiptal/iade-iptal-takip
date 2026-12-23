// Entegra REST API'den iade / iptal / değişim / kısmi iade siparişlerini çeker ve Supabase'e ekler.
// - Sadece seçili durum kodlarındaki siparişler istenir (API'nin status filtresi), bu yüzden hızlıdır.
// - Son API_GUN gün (varsayılan 90) içinde VERİLMİŞ siparişler taranır; geç gelen iadeler de yakalanır.
// - Sistemde zaten bulunan bir sipariş (XML, Excel ya da elle girilmiş) tekrar eklenmez.
// - Ekibin girdiği alanlara hiç dokunulmaz.
//
// Ortam: ENTEGRA_EMAIL, ENTEGRA_PASSWORD, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, (isteğe bağlı) DRY_RUN=1

import { createClient } from "@supabase/supabase-js";
import { girisYap, tumSiparisler, istanbulGun } from "./entegra-api.mjs";

const DRY = process.env.DRY_RUN === "1";

// Entegra sipariş durum kodu -> ekranda görünen ad (Ayarlar'dan değiştirilebilir: ayarlar.api_durum_kodlari)
const VARSAYILAN_KODLAR = { "5": "Hatalı", "9": "İade İptal", "15": "Harici Depodan Gönderilecek", "16": "Değişim Yapıldı", "17": "Kısmi İade Yapıldı" };
const VARSAYILAN_DURUMLAR = ["İade İptal", "Değişim Yapıldı", "Kısmi İade Yapıldı", "Hatalı", "Harici Depodan Gönderilecek"];
// Entegra durumu -> tabloda İptal/İade sütununun ilk değeri (ayarlar.api_tur_eslesme ile değiştirilebilir)
const VARSAYILAN_TUR = { "Hatalı": "Eksik", "Harici Depodan Gönderilecek": "Yeniden Gönderim" };
// Tutarı boş gelecek durumlar (ayarlar.api_tutarsiz_durumlar ile değiştirilebilir)
const VARSAYILAN_TUTARSIZ = ["Değişim Yapıldı", "Hatalı", "Harici Depodan Gönderilecek"];
const VARSAYILAN_PAZAR = {
  trendyol: "Trendyol", hb: "Hepsiburada", hepsiburada: "Hepsiburada", n11: "N11",
  ciceksepeti: "Çiçeksepeti", "çiçeksepeti": "Çiçeksepeti", idefix: "İdefix", eptt: "Ptt Avm", pttavm: "Ptt Avm",
  koctas: "Koçtaş", "koçtaş": "Koçtaş", mirakl_koctas: "Koçtaş", pazarama: "Pazarama", amazon: "Amazon", passo: "Passo",
  entegraeticaret: "Temel Site",
};

const norm = (s) => String(s ?? "").toLocaleLowerCase("tr").replace(/\s+/g, " ").trim();
const metin = (v) => (v == null ? "" : String(v).trim());
const sayi = (v) => { const s = metin(v).replace(",", "."); if (!s) return null; const n = Number(s); return Number.isFinite(n) ? n : null; };

// "2026-10-27 08:45:49" | "27/10/2026 8:45:49 AM" | "27.10.2026" -> "2026-10-27"
export function gun(v) {
  const s = metin(v); let m;
  if ((m = s.match(/^(\d{4})-(\d{2})-(\d{2})/))) return `${m[1]}-${m[2]}-${m[3]}`;
  if ((m = s.match(/^(\d{1,2})[./](\d{1,2})[./](\d{4})/))) return `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  return null;
}

// Bir ürün satırının KDV DAHİL tutarı (adet dahil).
// Entegra API: priceIncludedTax = KDV dahil birim fiyat; price/total = KDV HARİÇ (kullanılmaz).
// "27/10/2026 8:45:49 PM" | "2026-10-27 20:45:49" -> "2026-10-27 20:45:49" (sıralama için)
export function zaman(v) {
  const s = metin(v); let m;
  if ((m = s.match(/^(\d{4})-(\d{2})-(\d{2})[ T]?(\d{1,2})?:?(\d{2})?:?(\d{2})?/)))
    return `${m[1]}-${m[2]}-${m[3]} ${(m[4] || "0").padStart(2, "0")}:${m[5] || "00"}:${m[6] || "00"}`;
  if ((m = s.match(/^(\d{1,2})[./](\d{1,2})[./](\d{4})\s*(\d{1,2})?:?(\d{2})?:?(\d{2})?\s*(AM|PM)?/i))) {
    let h = Number(m[4] || 0); const ap = (m[7] || "").toUpperCase();
    if (ap === "PM" && h < 12) h += 12; if (ap === "AM" && h === 12) h = 0;
    return `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")} ${String(h).padStart(2, "0")}:${m[5] || "00"}:${m[6] || "00"}`;
  }
  return "";
}

export function satirTutari(k, adet) {
  const kdvDahil = sayi(k.priceIncludedTax);
  if (kdvDahil != null && kdvDahil > 0) return kdvDahil * adet;
  const fiyat = sayi(k.price), kdv = sayi(k.tax);
  if (fiyat != null) return (fiyat * adet) + (kdv || 0);
  return null;
}

export function satirlariUret(siparisler, { kodlar, pazarKodlari, bugun, turEslesme = VARSAYILAN_TUR, tutarsiz = VARSAYILAN_TUTARSIZ }) {
  const turHarita = new Map(Object.entries(turEslesme || {}).map(([k, v]) => [norm(k), v]));
  const tutarsizSet = new Set((tutarsiz || []).map(norm));
  const out = [];
  for (const s of siparisler) {
    const sno = metin(s.order_number) || metin(s.platform_reference_no) || metin(s.supplier_id);
    if (!sno) continue;
    const kod = metin(s.status);
    const pazarKod = norm(s.supplier);
    const pazar = pazarKodlari[pazarKod] || metin(s.supplier);
    const siparisTarihi = gun(s.datetime);
    // Excel Tarihi: siparişin son değiştiği gün (iade/iptal durumuna geçtiği gün). Yoksa bugün.
    let excelTarihi = gun(s.date_change) || bugun;
    if (siparisTarihi && excelTarihi < siparisTarihi) excelTarihi = siparisTarihi;
    if (excelTarihi > bugun) excelTarihi = bugun;
    const ortak = {
      kaynak_tipi: "otomatik", siparis_no: sno, pazar_yeri: pazar, siparis_tarihi: siparisTarihi,
      xml_durum: kodlar[kod] || `Durum ${kod}`, excel_tarihi: excelTarihi,
      musteri_adi: [metin(s.firstname), metin(s.lastname)].filter(Boolean).join(" ") || metin(s.invoice_fullname) || metin(s.ship_fullname) || null,
      _alternatif: [metin(s.platform_reference_no), metin(s.supplier_id)].filter((x) => x && x !== sno),
      _degisim: zaman(s.date_change) || zaman(s.datetime),
    };
    const kalemler = Array.isArray(s.order_product) ? s.order_product : [];
    // Bir sipariş = bir satır. Çok ürünlü siparişlerde ürünler tek satırda birleştirilir.
    let toplamAdet = 0, toplamTutar = 0, tutarVar = false;
    const adlar = [], kodlar2 = [];
    for (const k of kalemler) {
      const adet = sayi(k.quantity) || 1;
      const ad = metin(k.name) || metin(k.store_stock_name) || metin(k.invoice_name) || "Ürün";
      adlar.push(adet > 1 ? `${ad} ×${adet}` : ad);
      const kod = metin(k.store_stock_code) || metin(k.model) || metin(k.barcode);
      if (kod) kodlar2.push(kod);
      toplamAdet += adet;
      const t = satirTutari(k, adet);
      if (t != null) { toplamTutar += t; tutarVar = true; }
    }
    const tek = kalemler.length === 1;
    // Sipariş tutarı: Entegra'daki sipariş toplamı (grand_total, KDV dahil). Yoksa ürünlerin toplamı.
    const gt = sayi(s.grand_total);
    const tutar = gt != null && gt > 0 ? gt : (tutarVar ? Math.round(toplamTutar * 100) / 100 : null);
    // Durum kuralları: Değişim -> fiyat yok; Kısmi İade -> ürün/adet/fiyat ekip tarafından girilir
    const durumAd = norm(ortak.xml_durum);
    if (durumAd.includes("kısmi")) {
      out.push({ ...ortak, satir_anahtari: `${sno}|siparis`, urun_kodu: null, barkod: null, urun_adi: "", adet: null, birim_fiyat: null, tutar: null, _tutarHam: sayi(s.grand_total) });
      continue;
    }
    const fiyatsiz = tutarsizSet.has(durumAd) || durumAd.includes("değişim");
    const ilkTur = turHarita.get(durumAd);
    out.push({
      ...ortak,
      ...(ilkTur ? { tur: ilkTur } : {}),
      satir_anahtari: `${sno}|siparis`,
      urun_kodu: kodlar2.join(", ") || null,
      barkod: tek ? metin(kalemler[0].barcode) || null : null,
      urun_adi: adlar.join(" + "),
      adet: toplamAdet || 1,
      birim_fiyat: fiyatsiz || !tek ? null : (sayi(kalemler[0].priceIncludedTax) ?? (tutar != null ? Math.round((tutar / (toplamAdet || 1)) * 100) / 100 : null)),
      tutar: fiyatsiz ? null : tutar,
      _tutarHam: tutar,
    });
  }
  return out;
}

// Aynı sipariş numarasıyla birden çok kayıt gelirse (bölünmüş sipariş) en son değişeni esas al
export function tekillestir(satirlar) {
  const t = new Map();
  for (const r of satirlar) { const o = t.get(r.siparis_no); if (!o || (r._degisim || "") >= (o._degisim || "")) t.set(r.siparis_no, r); }
  return [...t.values()];
}

// Tabloda olan otomatik satırlarda Entegra durumu değiştiyse yapılacak güncellemeler.
// Ekibin elle değiştirdiği İptal/İade ve tutar değerlerine dokunulmaz.
export function durumGuncellemeleri(mevcutlar, satirlar, { turEslesme = VARSAYILAN_TUR, tutarsiz = VARSAYILAN_TUTARSIZ } = {}) {
  const turH = new Map(Object.entries(turEslesme || {}).map(([k, v]) => [norm(k), v]));
  const tS = new Set((tutarsiz || []).map(norm));
  const tutarsizMi = (d) => { const n = norm(d); return tS.has(n) || n.includes("değişim") || n.includes("kısmi"); };
  const byNo = new Map();
  for (const r of satirlar) for (const no of [r.siparis_no, ...(r._alternatif || [])]) if (!byNo.has(no)) byNo.set(no, r);
  const out = [];
  for (const m of mevcutlar) {
    if (m.kaynak_tipi !== "otomatik" || m.silindi) continue;
    const r = byNo.get(m.siparis_no);
    if (!r || !r.xml_durum || norm(r.xml_durum) === norm(m.xml_durum)) continue;
    const patch = { xml_durum: r.xml_durum };
    const eskiOto = turH.get(norm(m.xml_durum)) ?? null, yeniOto = turH.get(norm(r.xml_durum)) ?? null;
    const turEl = m.tur && m.tur !== eskiOto; // ekip elle seçmiş
    if (!turEl && (m.tur || null) !== yeniOto) patch.tur = yeniOto;
    const ham = r._tutarHam, eT = tutarsizMi(m.xml_durum), yT = tutarsizMi(r.xml_durum);
    if (yT && !eT && m.tutar != null && ham != null && Math.abs(Number(m.tutar) - ham) < 0.005) patch.tutar = null;
    if (!yT && eT && (m.tutar == null || m.tutar === "") && ham != null) patch.tutar = ham;
    out.push({ id: m.id, siparis_no: m.siparis_no, eski: m.xml_durum, patch });
  }
  return out;
}

async function ayarOku(db, anahtar, varsayilan) {
  const { data, error } = await db.from("ayarlar").select("deger").eq("anahtar", anahtar).maybeSingle();
  if (error) throw error;
  return data?.deger ?? varsayilan;
}

async function main() {
  const bugun = istanbulGun(0);
  const db = DRY ? null : createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
  let taranan = 0;
  try {
    const kodlar = db ? await ayarOku(db, "api_durum_kodlari", VARSAYILAN_KODLAR) : VARSAYILAN_KODLAR;
    const turEslesme = db ? await ayarOku(db, "api_tur_eslesme", VARSAYILAN_TUR) : VARSAYILAN_TUR;
    const tutarsiz = db ? await ayarOku(db, "api_tutarsiz_durumlar", VARSAYILAN_TUTARSIZ) : VARSAYILAN_TUTARSIZ;
    const secili = new Set((db ? await ayarOku(db, "iade_durumlari", VARSAYILAN_DURUMLAR) : VARSAYILAN_DURUMLAR).map(norm));
    const gunSayisi = Number(db ? await ayarOku(db, "api_gun", 90) : 90) || 90;
    const pazarKodlari = { ...VARSAYILAN_PAZAR, ...(db ? await ayarOku(db, "pazaryeri_kodlari", {}) : {}) };
    // Bu tarihten önce VERİLMİŞ siparişler hiç alınmaz (ayarlar.api_baslangic, örn. "2026-10-01")
    const enErken = db ? await ayarOku(db, "api_baslangic", null) : null;
    let baslangic = istanbulGun(-gunSayisi);
    if (enErken && enErken > baslangic) baslangic = enErken;

    const token = await girisYap();
    const siparisler = [];
    const sayim = [];
    for (const [kod, ad] of Object.entries(kodlar)) {
      if (!secili.has(norm(ad))) { sayim.push([ad, null]); continue; }
      const { siparisler: s } = await tumSiparisler(token, { baslangic, bitis: bugun, ekParametre: { status: kod } }, { maxSayfa: 200 });
      const dogru = s.filter((x) => metin(x.status) === kod); // filtre çalışmazsa bile yanlış durum alınmasın
      siparisler.push(...dogru);
      sayim.push([ad, dogru.length]);
    }
    taranan = siparisler.length;
    let satirlar = satirlariUret(siparisler, { kodlar, pazarKodlari, bugun, turEslesme, tutarsiz })
      .filter((r) => !enErken || !r.siparis_tarihi || r.siparis_tarihi >= enErken);
    satirlar = tekillestir(satirlar);
    console.log(`API: ${baslangic} – ${bugun} · ${sayim.map(([a, n]) => `${a}=${n ?? "seçili değil"}`).join(", ")}`);
    console.log(`Toplam ${taranan} sipariş, ${satirlar.length} satır (sipariş başına bir satır)`);

    if (DRY) { console.log(JSON.stringify(satirlar.slice(0, 5), null, 2)); return; }

    // Ayarlar ekranındaki durum listesi için
    const durumKayit = sayim.map(([durum, n]) => ({ durum, son_adet: n ?? 0, son_gorulme: new Date().toISOString() }));
    await db.from("xml_durumlar").upsert(durumKayit, { onConflict: "durum" });

    // Sistemde zaten olan siparişleri bul (sipariş no ya da pazaryeri referans no ile)
    const aranan = [...new Set(satirlar.flatMap((r) => [r.siparis_no, ...r._alternatif]))];
    const mevcut = new Set(), musterisiz = new Set(), mevcutKayitlar = [];
    for (let i = 0; i < aranan.length; i += 150) {
      const { data, error } = await db.from("kayitlar").select("id, siparis_no, musteri_adi, xml_durum, tur, tutar, kaynak_tipi, silindi").in("siparis_no", aranan.slice(i, i + 150));
      if (error) throw error;
      data.forEach((d) => {
        // Elle girilip × ile kaldırılmış satırlar, Entegra'dan gelen siparişi engellemez
        if (d.kaynak_tipi === "manuel" && d.silindi) return;
        mevcut.add(d.siparis_no); mevcutKayitlar.push(d); if (!d.musteri_adi) musterisiz.add(d.siparis_no);
      });
    }
    const yeni = satirlar
      .filter((r) => !mevcut.has(r.siparis_no) && !r._alternatif.some((a) => mevcut.has(a)))
      .map(({ _alternatif, _degisim, _tutarHam, ...r }) => r);
    for (let i = 0; i < yeni.length; i += 500) {
      const { error } = await db.from("kayitlar").upsert(yeni.slice(i, i + 500), { onConflict: "satir_anahtari", ignoreDuplicates: true });
      if (error) throw error;
    }
    console.log(`Yeni eklenen satır: ${yeni.length} (${new Set(yeni.map((r) => r.siparis_no)).size} sipariş)`);

    // Tabloda zaten olan ama müşteri adı boş siparişlere SADECE müşteri adını yaz (başka alana dokunulmaz)
    let tamamlanan = 0;
    for (const r of satirlar) {
      if (!r.musteri_adi) continue;
      for (const no of [r.siparis_no, ...r._alternatif]) {
        if (!musterisiz.has(no)) continue;
        const { error } = await db.from("kayitlar").update({ musteri_adi: r.musteri_adi }).eq("siparis_no", no).is("musteri_adi", null);
        if (error) throw error;
        musterisiz.delete(no); tamamlanan++;
      }
    }
    if (tamamlanan) console.log(`Müşteri adı tamamlanan sipariş: ${tamamlanan}`);

    // Entegra'da durumu değişen siparişleri güncelle (ekibin girdiği bilgiler korunur)
    const guncellemeler = durumGuncellemeleri(mevcutKayitlar, satirlar, { turEslesme, tutarsiz });
    for (const g of guncellemeler) {
      const { error } = await db.from("kayitlar").update(g.patch).eq("id", g.id);
      if (error) throw error;
    }
    if (guncellemeler.length) console.log(`Durumu güncellenen sipariş: ${guncellemeler.length} (${guncellemeler.slice(0, 5).map((g) => `${g.siparis_no}: ${g.eski} → ${g.patch.xml_durum}`).join(", ")}${guncellemeler.length > 5 ? " …" : ""})`);
    await db.from("senkron_log").insert({ basarili: true, siparis: taranan, eslesen: taranan, yeni_satir: yeni.length, mesaj: "API" });
  } catch (e) {
    console.error("Senkron hatası:", e?.message || e);
    if (db) await db.from("senkron_log").insert({ basarili: false, siparis: taranan, mesaj: ("API: " + String(e?.message || e)).slice(0, 500) });
    process.exitCode = 1;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) main();
