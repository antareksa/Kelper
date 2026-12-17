const db = require('./db');

// Shipping-label PDFs live in their own table, order_labels (2026-12-17).
// They used to be stored in orders.label_pdf: about 93 KB each, 798 MB of an
// 847 MB live database. Every column added to orders after label_pdf
// (label_ready, platform, delay_skip_at, ...) sits behind the PDF in the row,
// so any query that scanned orders and read one of them read every label ever
// stored, and the Packing Station waited seconds behind those reads. Here
// orders stays small; a label is read only when it is printed.
//
// The old column is kept, but nothing writes it any more: existing labels are
// moved out by startLabelMove() below, a few at a time in the background, and
// getLabel() still falls back to it for a label not moved yet.

const upsert = db.prepare(`
  INSERT INTO order_labels (order_sn, label_pdf, updated_at) VALUES (?, ?, ?)
  ON CONFLICT(order_sn) DO UPDATE SET label_pdf = excluded.label_pdf, updated_at = excluded.updated_at
`);
const clearOld = db.prepare('UPDATE orders SET label_pdf = NULL WHERE order_sn = ? AND label_pdf IS NOT NULL');
const readNew = db.prepare('SELECT label_pdf FROM order_labels WHERE order_sn = ?');
const readOld = db.prepare('SELECT label_pdf FROM orders WHERE order_sn = ?');
const removeOne = db.prepare('DELETE FROM order_labels WHERE order_sn = ?');

function now() {
  return Math.floor(Date.now() / 1000);
}

// Call inside the same transaction as the orders UPDATE that marks the label
// ready, where there is one, so the two never disagree.
function saveLabel(orderSn, pdf) {
  upsert.run(orderSn, pdf, now());
  clearOld.run(orderSn);
}

function getLabel(orderSn) {
  return readNew.get(orderSn)?.label_pdf || readOld.get(orderSn)?.label_pdf || null;
}

function deleteLabel(orderSn) {
  removeOne.run(orderSn);
}

// Background move of the labels still in orders.label_pdf. Walks orders by
// rowid, BATCH rows per short transaction, with a pause between batches, so
// the server keeps answering the stations meanwhile and the rollback journal
// stays a few MB (no second copy of the database is ever needed). A label
// already in order_labels (saved after this started) is newer and wins.
// Safe to stop at any point (restart, crash): the next start goes on where
// it is, and it is a no-op once nothing is left.
const BATCH = 50;
const PAUSE_MS = 100;
const nextBatch = db.prepare(`
  SELECT rowid AS rid, order_sn FROM orders
  WHERE rowid > ? AND label_pdf IS NOT NULL
  ORDER BY rowid LIMIT ${BATCH}
`);
const copyOne = db.prepare(`
  INSERT INTO order_labels (order_sn, label_pdf, updated_at)
  SELECT order_sn, label_pdf, ? FROM orders WHERE rowid = ?
  ON CONFLICT(order_sn) DO NOTHING
`);
const clearOne = db.prepare('UPDATE orders SET label_pdf = NULL WHERE rowid = ?');
const moveBatch = db.transaction((rows) => {
  const t = now();
  for (const r of rows) {
    copyOne.run(t, r.rid);
    clearOne.run(r.rid);
  }
});

function startLabelMove() {
  let lastRowid = 0;
  let moved = 0;
  let started = false;
  function step() {
    let rows;
    try {
      rows = nextBatch.all(lastRowid);
      if (rows.length === 0) {
        if (started) console.log(`[labels] moved ${moved} label PDF(s) out of orders into order_labels; done`);
        return;
      }
      if (!started) {
        started = true;
        console.log('[labels] moving label PDFs out of orders into order_labels, in the background ...');
      }
      moveBatch(rows);
      moved += rows.length;
      lastRowid = rows[rows.length - 1].rid;
      if (moved % 1000 < BATCH) console.log(`[labels] ... ${moved} moved`);
    } catch (err) {
      // Never worth stopping the server for: labels not moved are still read
      // from the old column. Try again in a minute.
      console.error(`[labels] move paused: ${err.message}; retrying in 60 s`);
      setTimeout(step, 60000).unref();
      return;
    }
    setTimeout(step, PAUSE_MS).unref();
  }
  setTimeout(step, 5000).unref(); // let the server finish starting first
}

module.exports = { saveLabel, getLabel, deleteLabel, startLabelMove };
