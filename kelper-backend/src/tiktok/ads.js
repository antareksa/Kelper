const db = require('../db');
const { dateStringWIB, shiftDateStringWIB } = require('../wib');

// TikTok ad spend (2026-11-23, client-requested: Iklan for TikTok in the
// Dashboard). Not part of the TikTok Shop API: ads live in TikTok API for
// Business (Marketing API), a separate developer app (business-api.tiktok.com
// -> My Apps) that the owner of the ad account authorizes once. Its access
// token does not expire unless the authorization is revoked. Read-only toward
// TikTok: only reports and the account list are read, nothing is changed.
//
// Off unless TIKTOK_ADS_APP_ID and TIKTOK_ADS_SECRET are set in the env file.
// Two kinds of spend, stored apart (source column):
//   'ads'     normal (auction) ads, from the integrated report
//   'gmv_max' GMV Max campaigns, which TikTok reports on their own endpoint

const API = 'https://business-api.tiktok.com/open_api/v1.3';
const AUTH_URL = 'https://business-api.tiktok.com/portal/auth';
const SYNC_INTERVAL_MS = 30 * 60 * 1000;
const BACKFILL_DAYS = 30; // first sync after connecting; a report day range is at most 30 days
const RECENT_DAYS = 3; // later syncs: spend of the last days can still change

db.exec(`
  CREATE TABLE IF NOT EXISTS tiktok_ads_connection (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    access_token TEXT NOT NULL,
    advertisers TEXT NOT NULL,      -- JSON [{id, name, currency}]
    scope TEXT,
    connected_at INTEGER NOT NULL,
    last_sync_at INTEGER,
    last_error TEXT
  );
  CREATE TABLE IF NOT EXISTS tiktok_ads_daily (
    advertiser_id TEXT NOT NULL,
    date TEXT NOT NULL,             -- YYYY-MM-DD, the ad account's own time zone
    source TEXT NOT NULL,           -- 'ads' | 'gmv_max'
    spend REAL NOT NULL,
    gmv REAL,
    fetched_at INTEGER NOT NULL,
    PRIMARY KEY (advertiser_id, date, source)
  );
`);

const appId = () => process.env.TIKTOK_ADS_APP_ID || '';
const secret = () => process.env.TIKTOK_ADS_SECRET || '';
const isAdsConfigured = () => !!(appId() && secret());
const now = () => Math.floor(Date.now() / 1000);

function log(message) {
  // Never the code or the token.
  console.log(`[server] TikTok ads: ${message}`);
}

// One Marketing API call. GET params that are arrays/objects go as JSON text.
async function call(method, path, { token, query, body } = {}) {
  const url = new URL(API + path);
  for (const [k, v] of Object.entries(query || {})) {
    url.searchParams.set(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
  }
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers['Access-Token'] = token;
  const res = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const json = await res.json().catch(() => null);
  if (!res.ok || !json || json.code !== 0) {
    const err = new Error(json?.message || `HTTP ${res.status}`);
    err.tiktokCode = json?.code;
    err.requestId = json?.request_id;
    throw err;
  }
  return json.data;
}

function buildAdsAuthUrl(state, redirectUri) {
  const q = new URLSearchParams({ app_id: appId(), state, redirect_uri: redirectUri });
  return `${AUTH_URL}?${q}`;
}

async function listAdvertisers(token) {
  const data = await call('GET', '/oauth2/advertiser/get/', { token, query: { app_id: appId(), secret: secret() } });
  return (data?.list || []).map((a) => ({ id: String(a.advertiser_id), name: a.advertiser_name || null }));
}

async function exchangeAdsCode(authCode) {
  const data = await call('POST', '/oauth2/access_token/', { body: { app_id: appId(), secret: secret(), auth_code: authCode } });
  const token = data?.access_token;
  if (!token) throw new Error('TikTok tidak mengirim access token');
  let advertisers = (data.advertiser_ids || []).map((id) => ({ id: String(id), name: null }));
  try {
    const named = await listAdvertisers(token);
    if (named.length) advertisers = named;
  } catch (err) {
    log(`advertiser list failed after connect: ${err.tiktokCode ?? ''} ${err.message}`);
  }
  db.prepare(`
    INSERT INTO tiktok_ads_connection (id, access_token, advertisers, scope, connected_at)
    VALUES (1, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET access_token = excluded.access_token, advertisers = excluded.advertisers,
      scope = excluded.scope, connected_at = excluded.connected_at, last_sync_at = NULL, last_error = NULL
  `).run(token, JSON.stringify(advertisers), JSON.stringify(data.scope || []), now());
  log(`connected, ${advertisers.length} ad account(s): ${advertisers.map((a) => a.name || a.id).join(', ') || '-'}`);
  return advertisers;
}

function getConnection() {
  const row = db.prepare('SELECT * FROM tiktok_ads_connection WHERE id = 1').get();
  if (!row) return null;
  return { ...row, advertisers: JSON.parse(row.advertisers || '[]') };
}

function getAdsConnectionSummary() {
  const c = getConnection();
  if (!c) return null;
  return { advertisers: c.advertisers, connectedAt: c.connected_at, lastSyncAt: c.last_sync_at, lastError: c.last_error };
}

function clearAdsConnection() {
  db.prepare('DELETE FROM tiktok_ads_connection').run();
  log('disconnected (spend already fetched is kept)');
}

const upsertDay = db.prepare(`
  INSERT INTO tiktok_ads_daily (advertiser_id, date, source, spend, gmv, fetched_at)
  VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT(advertiser_id, date, source) DO UPDATE SET spend = excluded.spend, gmv = excluded.gmv, fetched_at = excluded.fetched_at
`);

const dayOf = (row) => String(row?.dimensions?.stat_time_day || '').slice(0, 10);

// Normal ads: spend per day for the whole ad account.
async function fetchAuctionSpend(token, advertiserId, start, end) {
  const rows = [];
  let page = 1;
  for (;;) {
    const data = await call('GET', '/report/integrated/get/', {
      token,
      query: {
        advertiser_id: advertiserId,
        report_type: 'BASIC',
        data_level: 'AUCTION_ADVERTISER',
        dimensions: ['stat_time_day'],
        metrics: ['spend'],
        start_date: start,
        end_date: end,
        page,
        page_size: 100,
      },
    });
    rows.push(...(data?.list || []));
    if (page >= (data?.page_info?.total_page || 1)) break;
    page += 1;
  }
  return rows.map((r) => ({ date: dayOf(r), spend: Number(r.metrics?.spend) || 0, gmv: null }));
}

// GMV Max: reported per TikTok Shop store. The stores this ad account runs
// GMV Max for; if TikTok does not list them, the connected TikTok shops.
async function gmvMaxStoreIds(token, advertiserId) {
  try {
    const data = await call('GET', '/gmv_max/store/list/', { token, query: { advertiser_id: advertiserId } });
    const ids = (data?.store_list || data?.list || []).map((s) => String(s.store_id || s.id)).filter(Boolean);
    if (ids.length) return ids;
  } catch (err) {
    log(`GMV Max store list failed (${advertiserId}): ${err.tiktokCode ?? ''} ${err.message}`);
  }
  return db.prepare('SELECT shop_id FROM tiktok_shops').all().map((s) => String(s.shop_id));
}

async function fetchGmvMaxSpend(token, advertiserId, start, end) {
  const storeIds = await gmvMaxStoreIds(token, advertiserId);
  if (!storeIds.length) return [];
  const byDay = new Map();
  let page = 1;
  for (;;) {
    const data = await call('GET', '/gmv_max/report/get/', {
      token,
      query: {
        advertiser_id: advertiserId,
        store_ids: storeIds,
        // GMV Max needs a main dimension besides the day (error 40002);
        // per ad account gives the same daily totals as per campaign (live 2026-11-23).
        dimensions: ['advertiser_id', 'stat_time_day'],
        metrics: ['cost', 'gross_revenue'],
        start_date: start,
        end_date: end,
        page,
        page_size: 100,
      },
    });
    for (const r of data?.list || []) {
      const d = dayOf(r);
      const cur = byDay.get(d) || { date: d, spend: 0, gmv: 0 };
      cur.spend += Number(r.metrics?.cost) || 0;
      cur.gmv += Number(r.metrics?.gross_revenue) || 0;
      byDay.set(d, cur);
    }
    if (page >= (data?.page_info?.total_page || 1)) break;
    page += 1;
  }
  return [...byDay.values()];
}

async function syncTikTokAds({ force = false } = {}) {
  const conn = getConnection();
  if (!isAdsConfigured() || !conn) return null;
  const end = dateStringWIB(0);
  const firstSync = force || !conn.last_sync_at;
  const start = shiftDateStringWIB(end, -((firstSync ? BACKFILL_DAYS : RECENT_DAYS) - 1));
  const errors = [];
  let days = 0;

  for (const adv of conn.advertisers) {
    for (const [source, fetcher] of [['ads', fetchAuctionSpend], ['gmv_max', fetchGmvMaxSpend]]) {
      try {
        const rows = (await fetcher(conn.access_token, adv.id, start, end)).filter((r) => r.date);
        db.transaction(() => {
          // A day in the range TikTok has no row for had no spend.
          db.prepare('DELETE FROM tiktok_ads_daily WHERE advertiser_id = ? AND source = ? AND date BETWEEN ? AND ?').run(adv.id, source, start, end);
          for (const r of rows) upsertDay.run(adv.id, r.date, source, r.spend, r.gmv, now());
        })();
        days += rows.length;
      } catch (err) {
        errors.push(`${source} ${adv.name || adv.id}: ${err.tiktokCode ?? ''} ${err.message}`);
      }
    }
  }
  const lastError = errors.join(' | ') || null;
  db.prepare('UPDATE tiktok_ads_connection SET last_sync_at = ?, last_error = ? WHERE id = 1').run(now(), lastError);
  log(`synced ${start}..${end}, ${days} day row(s)${lastError ? `, errors: ${lastError}` : ''}`);
  return { start, end, days, errors };
}

// TikTok ad spend per date, every ad account and both kinds together.
// Returns null when TikTok ads were never connected (nothing to show), else
// { total, days } where days is how many of the dates have a row.
function tiktokAdSpend(dates) {
  if (!dates.length) return null;
  const everConnected = getConnection() || db.prepare('SELECT 1 FROM tiktok_ads_daily LIMIT 1').get();
  if (!everConnected) return null;
  const row = db
    .prepare(`SELECT COALESCE(SUM(spend), 0) AS total, COUNT(DISTINCT date) AS days FROM tiktok_ads_daily WHERE date IN (${dates.map(() => '?').join(',')})`)
    .get(...dates);
  return { total: row.total, days: row.days };
}

function startTikTokAdsSync() {
  if (!isAdsConfigured()) return;
  async function loop() {
    try {
      await syncTikTokAds();
    } catch (err) {
      console.error(`[server] TikTok ads sync failed: ${err.message}`);
    }
    setTimeout(loop, SYNC_INTERVAL_MS);
  }
  loop();
}

module.exports = {
  isAdsConfigured,
  buildAdsAuthUrl,
  exchangeAdsCode,
  listAdvertisers,
  getAdsConnectionSummary,
  getConnection,
  clearAdsConnection,
  syncTikTokAds,
  tiktokAdSpend,
  startTikTokAdsSync,
};
