const crypto = require('crypto');
const express = require('express');
const { requireAdminAuth } = require('../adminSession');
const ads = require('../tiktok/ads');

// TikTok ads connection (2026-11-23), see src/tiktok/ads.js. Mounted at
// /auth/tiktok-ads, admin-only. Starts from Pengaturan and lands back on the
// same Dashboard at /tiktok-ads/callback (App.jsx).
const router = express.Router();
router.use(requireAdminAuth);

const STATE_TTL_MS = 10 * 60 * 1000;
const pendingStates = new Map(); // state -> { at, redirectUri }

function requireConfigured(req, res, next) {
  if (!ads.isAdsConfigured()) return res.status(404).json({ error: 'tiktok_ads_not_configured' });
  next();
}

router.get('/status', (req, res) => {
  if (!ads.isAdsConfigured()) return res.json({ configured: false });
  res.json({ configured: true, connection: ads.getAdsConnectionSummary() });
});

// The redirect goes back to the Dashboard host the admin is on (live or
// staging); each must be listed as an Advertiser redirect URL in the app.
router.get('/login-url', requireConfigured, (req, res) => {
  let origin;
  try {
    origin = new URL(String(req.query.origin || '')).origin;
  } catch {
    return res.status(400).json({ error: 'origin_required' });
  }
  const redirectUri = `${origin}/tiktok-ads/callback`;
  const state = crypto.randomBytes(16).toString('hex');
  const t = Date.now();
  for (const [s, v] of pendingStates) if (t - v.at > STATE_TTL_MS) pendingStates.delete(s);
  pendingStates.set(state, { at: t, redirectUri });
  res.json({ url: ads.buildAdsAuthUrl(state, redirectUri) });
});

router.get('/exchange', requireConfigured, async (req, res) => {
  const code = req.query.auth_code || req.query.code;
  const pending = pendingStates.get(String(req.query.state || ''));
  pendingStates.delete(String(req.query.state || ''));
  if (!code) return res.status(400).json({ error: 'code_required', message: 'Tidak ada kode otorisasi dari TikTok.' });
  if (!pending || Date.now() - pending.at > STATE_TTL_MS) {
    return res.status(400).json({ error: 'invalid_state', message: 'Sesi otorisasi kedaluwarsa. Klik Hubungkan Iklan TikTok lagi dari Pengaturan.' });
  }
  try {
    const advertisers = await ads.exchangeAdsCode(String(code));
    // First 30 days of spend right away; not awaited, the page need not wait.
    ads.syncTikTokAds({ force: true }).catch((err) => console.error(`[server] TikTok ads first sync failed: ${err.message}`));
    res.json({ ok: true, advertisers });
  } catch (err) {
    console.log(`[server] TikTok ads: connect refused: ${err.tiktokCode ?? ''} ${err.message}`);
    res.status(502).json({ error: 'exchange_failed', message: `TikTok menolak: ${err.message}` });
  }
});

// Live check plus a fresh fetch of the last 30 days (Pengaturan's "Sinkron" button).
router.post('/sync', requireConfigured, async (req, res) => {
  if (!ads.getConnection()) return res.status(400).json({ message: 'Iklan TikTok belum terhubung.' });
  try {
    const result = await ads.syncTikTokAds({ force: true });
    res.json({ ok: true, ...result, connection: ads.getAdsConnectionSummary() });
  } catch (err) {
    res.status(502).json({ ok: false, message: err.message });
  }
});

router.post('/logout', requireConfigured, (req, res) => {
  ads.clearAdsConnection();
  res.json({ ok: true });
});

module.exports = router;
