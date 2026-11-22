import { useEffect, useState } from 'react';
import { API_BASE, apiFetch } from './apiBase';
import { colors, card } from './theme';

// Iklan TikTok connection card for Pengaturan (2026-11-23). TikTok ad spend
// comes from TikTok API for Business, a separate app from TikTok Shop: the
// owner of the ad account (TikTok Ads Manager) logs in once. Renders nothing
// until the backend has TIKTOK_ADS_APP_ID / TIKTOK_ADS_SECRET.
function formatTime(ts) {
  if (!ts) return '-';
  return new Date(ts * 1000).toLocaleString('id-ID', { dateStyle: 'short', timeStyle: 'short' });
}

function TikTokAdsAuth() {
  const [status, setStatus] = useState(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);
  const [error, setError] = useState(null);

  async function loadStatus() {
    try {
      const res = await apiFetch(`${API_BASE}/auth/tiktok-ads/status`);
      setStatus(res.ok ? await res.json() : { configured: false });
    } catch {
      setStatus({ configured: false });
    }
  }

  useEffect(() => { loadStatus(); }, []);

  async function call(path, options) {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const res = await apiFetch(`${API_BASE}/auth/tiktok-ads${path}`, options);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || data.error || `HTTP ${res.status}`);
      return data;
    } catch (err) {
      setError(err.message);
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function handleConnect() {
    const data = await call(`/login-url?origin=${encodeURIComponent(window.location.origin)}`);
    if (data?.url) window.location.href = data.url;
  }

  async function handleSync() {
    const data = await call('/sync', { method: 'POST' });
    if (data?.ok) {
      setMessage(data.errors?.length ? null : `Sinkron OK: ${data.days} hari data (${data.start} s/d ${data.end})`);
      if (data.errors?.length) setError(data.errors.join(' | '));
      loadStatus();
    }
  }

  async function handleDisconnect() {
    if (!window.confirm('Putuskan koneksi Iklan TikTok di KELPER? Data biaya iklan yang sudah diambil tetap tersimpan.')) return;
    const data = await call('/logout', { method: 'POST' });
    if (data?.ok) loadStatus();
  }

  if (!status || !status.configured) return null;
  const conn = status.connection;

  return (
    <div style={{ ...card(), flex: 1, minWidth: 260 }}>
      <div style={{ fontSize: 13, color: colors.textDim, marginBottom: 12 }}>Iklan TikTok</div>
      {conn ? (
        <div style={{ minWidth: 0 }}>
          <div style={{ fontSize: 12, color: colors.green, lineHeight: 1.4 }}>✓ Terhubung</div>
          {conn.advertisers.map((a) => (
            <div key={a.id} style={{ fontSize: 12, color: colors.textDim, marginTop: 4 }}>{a.name || a.id}</div>
          ))}
          <div style={{ fontSize: 11, color: colors.textDim, marginTop: 6 }}>Sinkron terakhir: {formatTime(conn.lastSyncAt)}</div>
          {conn.lastError && <div style={{ fontSize: 11, color: colors.red, marginTop: 4 }}>{conn.lastError}</div>}
          <div style={{ display: 'flex', gap: 6, marginTop: 8 }}>
            <button onClick={handleSync} disabled={busy} style={{ fontSize: 11, padding: '2px 8px' }}>{busy ? 'Memuat...' : 'Sinkron'}</button>
            <button onClick={handleConnect} disabled={busy} title="Login ulang ke TikTok for Business, misalnya untuk menambah akun iklan" style={{ fontSize: 11, padding: '2px 8px' }}>Hubungkan ulang</button>
            <button onClick={handleDisconnect} disabled={busy} style={{ fontSize: 11, padding: '2px 8px', opacity: 0.75 }}>Putuskan</button>
          </div>
        </div>
      ) : (
        <>
          <div style={{ fontSize: 11, color: colors.textDim, marginBottom: 8, lineHeight: 1.4 }}>
            Login dengan akun TikTok Ads Manager pemilik akun iklan toko.
          </div>
          <button onClick={handleConnect} disabled={busy} style={{ fontSize: 12, padding: '4px 10px' }}>
            {busy ? 'Membuka TikTok...' : 'Hubungkan Iklan TikTok'}
          </button>
        </>
      )}
      {message && <p style={{ fontSize: 12, color: colors.green, marginTop: 8, marginBottom: 0 }}>{message}</p>}
      {error && <p style={{ fontSize: 12, color: colors.red, marginTop: 8, marginBottom: 0 }}>{error}</p>}
    </div>
  );
}

export default TikTokAdsAuth;
