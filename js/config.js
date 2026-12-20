/* 全站唯一的資料庫設定（index.html、qrcode.html、timer.html 共用）
 * 建好自己的 Supabase 專案並執行 supabase/schema.sql 後，把 Project URL 與 publishable key 填在這裡。
 * 只能填 publishable（sb_publishable_…）或 anon key，絕對不要填 secret / service_role key。 */
window.IE_CONFIG = {
  supabaseUrl: 'https://pghphueoxpbjqlnmdrqt.supabase.co',   // 例：'https://xxxxxxxx.supabase.co'
  supabaseKey: 'sb_publishable_JDJwkd5bkeZqOtzMOIsvFA_Gb7ty1N9'    // 例：'sb_publishable_xxxxxxxx'
};
