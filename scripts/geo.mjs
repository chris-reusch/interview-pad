// Fetches DB-IP's free "IP to City Lite" database (a MaxMind DB file, CC BY 4.0, https://db-ip.com),
// which the private page uses to say roughly where each visitor's address is (server/geo.mjs). Lookups
// happen on the server, against this file: no visitor's address is ever sent anywhere.
//
//   node scripts/geo.mjs <dir>     (then GEO_DB=<dir>/dbip-city-lite.mmdb for the server)
//
// DB-IP publishes a new file at the start of each month. This takes the current month's (UTC), or last
// month's while the current one isn't out yet, and does nothing when <dir> already has it. The file is
// checked by opening it and looking up a few addresses before it replaces the old one. Writes
// <dir>/dbip-city-lite.mmdb, <dir>/VERSION (e.g. 2026-12) and <dir>/NOTICE.txt.

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Geo } from '../server/geo.mjs';

export const GEO_FILE = 'dbip-city-lite.mmdb';
const url = (month) => `https://download.db-ip.com/free/dbip-city-lite-${month}.mmdb.gz`;
const NOTICE = `IP to City Lite database by DB-IP (https://db-ip.com), licensed under the Creative Commons
Attribution 4.0 International License (https://creativecommons.org/licenses/by/4.0/).
Interview Pad's private page uses it to show roughly where visitors' addresses are, and says
"IP Geolocation by DB-IP" with a link to https://db-ip.com wherever it does.
`;

const months = () => {
  const d = new Date();
  const m = (y, mo) => `${y}-${String(mo + 1).padStart(2, '0')}`;
  return [m(d.getUTCFullYear(), d.getUTCMonth()), d.getUTCMonth() ? m(d.getUTCFullYear(), d.getUTCMonth() - 1) : m(d.getUTCFullYear() - 1, 11)];
};

async function main(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const have = fs.existsSync(path.join(dir, 'VERSION')) ? fs.readFileSync(path.join(dir, 'VERSION'), 'utf8').trim() : '';
  for (const month of months()) {
    if (have === month && fs.existsSync(path.join(dir, GEO_FILE))) {
      console.log(`geo: ${month}: already here`);
      return;
    }
    const res = await fetch(url(month), { headers: { 'User-Agent': 'interview-pad-geo/1' } });
    if (res.status === 404) {
      await res.body?.cancel();
      continue; // not out yet: last month's
    }
    if (!res.ok) throw new Error(`${url(month)}: HTTP ${res.status}`);
    const tmp = path.join(dir, `.${GEO_FILE}.${process.pid}.tmp`);
    try {
      await pipeline(Readable.fromWeb(res.body), zlib.createGunzip(), fs.createWriteStream(tmp));
      const geo = new Geo(tmp);
      try {
        const where = geo.where('8.8.8.8');
        if (!/United States/.test(where || '')) throw new Error(`8.8.8.8 looks up as ${JSON.stringify(where)}`);
        console.log(`geo: ${month}: ${geo.describe()}; 8.8.8.8 is in ${where}`);
      } finally {
        geo.close();
      }
      fs.renameSync(tmp, path.join(dir, GEO_FILE));
    } finally {
      fs.rmSync(tmp, { force: true });
    }
    fs.writeFileSync(path.join(dir, 'VERSION'), month + '\n');
    fs.writeFileSync(path.join(dir, 'NOTICE.txt'), NOTICE);
    return;
  }
  throw new Error(`no DB-IP file for ${months().join(' or ')}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const dir = process.argv[2];
  if (!dir) {
    console.error('usage: node scripts/geo.mjs <dir>');
    process.exit(2);
  }
  main(path.resolve(dir)).catch((err) => {
    console.error(`geo: ${err.message}`);
    process.exit(1);
  });
}
