/**
 * ============================================================
 * bridgeAuth.js — Header autentikasi ke MT5 Bridge
 * ============================================================
 * Bridge kini berjalan di VPS ber-IP publik, bukan lagi di VM
 * tanpa external IP. Isolasi jaringan tidak lagi melindunginya,
 * sehingga setiap permintaan wajib membawa token rahasia.
 *
 * Token HANYA berasal dari environment (MT5_BRIDGE_TOKEN) dan
 * tidak pernah ditulis di source. Nilainya harus sama persis
 * dengan env var MT5_BRIDGE_TOKEN di VPS.
 * ============================================================
 */

/**
 * Header autentikasi untuk setiap panggilan ke bridge.
 *
 * Mengembalikan objek kosong bila token belum diset, sehingga
 * kegagalannya muncul sebagai 401 yang jelas dari bridge, bukan
 * sebagai permintaan diam-diam tanpa autentikasi.
 *
 * @returns {Object} header siap dipakai axios
 */
export function bridgeAuthHeaders() {
  const token = (process.env.MT5_BRIDGE_TOKEN || '').trim();
  return token ? { 'X-Bridge-Token': token } : {};
}
