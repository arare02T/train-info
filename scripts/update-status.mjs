import fs from 'node:fs/promises';

const PREFS = [
  { code: '210000', name: '岐阜県' },
  { code: '230000', name: '愛知県' }
];

const DISRUPTION_KEYWORDS = ['遅延', '運休', '運転見合わせ', '見合せ', 'ダイヤ乱れ'];
const TRANSFER_KEYWORDS = ['振替輸送', '振替乗車'];

const COMPANY_SOURCES = [
  {
    key: 'jr-central-zairaisen',
    url: 'https://traininfo.jr-central.co.jp/zairaisen/'
  },
  {
    key: 'shinkansen',
    url: 'https://traininfo.jr-central.co.jp/shinkansen/pc/ja/index.html'
  },
  {
    key: 'jr-west',
    url: 'https://trafficinfo.westjr.co.jp/'
  }
];

function extractAlertNames(node, acc = new Set()) {
  if (!node || typeof node !== 'object') return acc;
  if (Array.isArray(node)) {
    for (const item of node) extractAlertNames(item, acc);
    return acc;
  }
  if (typeof node.kind === 'string' && (node.kind.includes('警報') || node.kind.includes('注意報'))) {
    if (node.status !== '解除') {
      acc.add(node.kind);
    }
  }
  for (const val of Object.values(node)) {
    extractAlertNames(val, acc);
  }
  return acc;
}

function evaluateTextStatus(plainText) {
  const matchedDisruption = DISRUPTION_KEYWORDS.find(kw => plainText.includes(kw));
  const hasTransfer = TRANSFER_KEYWORDS.some(kw => plainText.includes(kw));

  if (matchedDisruption && hasTransfer) {
    return { state: 'disruption', note: `${matchedDisruption}・振替輸送あり` };
  }
  if (matchedDisruption) {
    return { state: 'disruption', note: matchedDisruption };
  }
  if (hasTransfer) {
    return { state: 'disruption', note: '振替輸送あり' };
  }
  return { state: 'normal', note: '' };
}

async function fetchWeather() {
  const alerts = [];
  let hasWarning = false;

  for (const pref of PREFS) {
    try {
      const url = `https://www.jma.go.jp/bosai/warning/data/warning/${pref.code}.json`;
      const res = await fetch(url, { headers: { 'User-Agent': 'train-info-portal' } });
      if (!res.ok) continue;
      const json = await res.json();
      const kinds = Array.from(extractAlertNames(json));
      if (kinds.length > 0) {
        alerts.push(`${pref.name}：${kinds.join('・')}`);
        if (kinds.some(k => k.includes('警報'))) {
          hasWarning = true;
        }
      }
    } catch {
      // 取得失敗時はスキップ
    }
  }

  const nowJst = new Date(Date.now() + 9 * 60 * 60 * 1000)
    .toISOString()
    .replace('T', ' ')
    .slice(0, 19) + ' JST';

  if (alerts.length === 0) {
    return {
      active: false,
      level: 'none',
      title: '',
      detail: '',
      updatedAt: nowJst
    };
  }

  return {
    active: true,
    level: hasWarning ? 'warning' : 'advisory',
    title: alerts.join(' / '),
    detail: '気象状況により運行に影響が出る場合があります',
    updatedAt: nowJst
  };
}

async function checkMeitetsuStatus() {
  const detailUrl = 'https://top.meitetsu.co.jp/em/ryokaku/format3.html';
  const emUrl = 'https://top.meitetsu.co.jp/em/';

  try {
    const res = await fetch(detailUrl, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; train-info-portal/3.0)' }
    });

    if (res.status === 404) {
      return { state: 'normal', note: '' };
    }

    if (res.ok) {
      const html = await res.text();
      const plainText = html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
      return evaluateTextStatus(plainText);
    }
  } catch {
    // 通信エラー時は /em/ 側を確認
  }

  try {
    const emRes = await fetch(emUrl, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; train-info-portal/3.0)' }
    });
    if (emRes.ok) {
      const emHtml = await emRes.text();
      const emText = emHtml.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
      if (emText.includes('運行情報はありません')) {
        return { state: 'normal', note: '' };
      }
      const evaluated = evaluateTextStatus(emText);
      if (evaluated.state === 'disruption') {
        return evaluated;
      }
    }
  } catch {
    // 取得不可時は null
  }

  return null;
}

async function checkCompanyDisruption(source) {
  try {
    const res = await fetch(source.url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; train-info-portal/3.0)'
      }
    });
    if (!res.ok) return null;
    const html = await res.text();
    const plainText = html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
    return evaluateTextStatus(plainText);
  } catch {
    return null;
  }
}

async function main() {
  const weatherAlert = await fetchWeather();

  const companies = {
    'jr-central-zairaisen': { state: 'normal', note: '' },
    'shinkansen': { state: 'normal', note: '' },
    'meitetsu': { state: 'normal', note: '' },
    'meitetsu-bus': { state: 'normal', note: '' },
    'gifu-bus': { state: 'normal', note: '' },
    'jr-west': { state: 'normal', note: '' },
    'odekake-net': { state: 'normal', note: '' }
  };

  if (weatherAlert.active) {
    const weatherTargets = ['jr-central-zairaisen', 'shinkansen', 'meitetsu', 'meitetsu-bus', 'gifu-bus'];
    for (const key of weatherTargets) {
      companies[key] = {
        state: 'weather',
        note: weatherAlert.level === 'warning' ? '気象警報' : '気象注意報'
      };
    }
  }

  const meitetsuStatus = await checkMeitetsuStatus();
  if (meitetsuStatus) {
    companies.meitetsu = meitetsuStatus;
  }

  for (const src of COMPANY_SOURCES) {
    const checked = await checkCompanyDisruption(src);
    if (checked && checked.state === 'disruption') {
      companies[src.key] = checked;
    }
  }

  const output = {
    weatherAlert,
    companies
  };

  await fs.writeFile('status.json', JSON.stringify(output, null, 2) + '\n', 'utf8');
}

main();
