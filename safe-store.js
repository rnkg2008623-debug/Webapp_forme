// データを「絶対に」消さないための保存まわり(To-Do / Mock / FlashCard / AFK で共通)。
//  1) 書く前に、いまの保存内容を「ひとつ前」「毎日1つ(7日ぶん)」にコピーして残す(上書きミス・読み込みミスから戻せる)
//  2) 読むときは、本体が壊れていたり空だったら、バックアップから自動で戻す
//  3) ブラウザに「消さないで」と頼む(navigator.storage.persist)
//  4) Firebase にも自動でコピー(users/{uid}/appData/{name})。端末のデータが消えても、ログインすれば戻る
import { firestore } from './auth.js?v=134';

const day = () => new Date().toISOString().slice(0, 10);
const parse = s => { try { const d = JSON.parse(s); return d && typeof d === 'object' ? d : null; } catch { return null; } };
const get = k => { try { return localStorage.getItem(k); } catch { return null; } };
const set = (k, v) => { try { localStorage.setItem(k, v); return true; } catch { return false; } };

try { navigator.storage?.persist?.(); } catch { /* 無視 */ }

// 読む: 本体 → ひとつ前 → 毎日のバックアップ(新しい順)。isEmpty(d) が true のものは、中身がないとみなして次を見る
export function readSafe(key, isEmpty = () => false) {
  const cands = [key, key + ':bak'];
  for (let i = 0; i < localStorage.length; i++) { const k = (() => { try { return localStorage.key(i); } catch { return null; } })(); if (k && k.startsWith(key + ':day:')) cands.push(k); }
  cands.sort((a, b) => (a === key ? -1 : b === key ? 1 : a === key + ':bak' ? -1 : b === key + ':bak' ? 1 : b.localeCompare(a)));
  for (const k of cands) { const d = parse(get(k)); if (d && !isEmpty(d)) return d; }
  return parse(get(key));   // どれも空なら、本体(空)のまま
}

// 書く: 上書きの前に、いまの内容をバックアップへ
export function writeSafe(key, obj, { cloud, uid } = {}) {
  const cur = get(key), next = JSON.stringify(obj);
  if (cur && cur !== next) {
    set(key + ':bak', cur);
    const dk = `${key}:day:${day()}`; if (get(dk) == null) {
      set(dk, cur);
      const olds = []; for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k && k.startsWith(key + ':day:')) olds.push(k); }
      olds.sort().slice(0, -7).forEach(k => { try { localStorage.removeItem(k); } catch { /* 無視 */ } });
    }
  }
  const ok = set(key, next);
  if (cloud && uid) pushSoon(cloud, uid, next);
  return ok;
}

const timers = {};
function pushSoon(name, uid, json) { clearTimeout(timers[name]); timers[name] = setTimeout(() => push(name, uid, json), 2500); }
async function push(name, uid, json) {
  if (json.length > 900000) return;   // Firestore の1件の上限に近いときは、端末だけに保存
  try { const { m, db } = await firestore(); await m.setDoc(m.doc(db, 'users', uid, 'appData', name), { json, at: m.serverTimestamp() }); } catch (e) { console.warn('クラウドへのバックアップに失敗', name, e && e.code); }
}

// 起動時: 端末が空なら、クラウドから戻す。端末にデータがあって、クラウドが空なら、クラウドへ入れる
export async function restoreFromCloud(name, key, uid, isEmpty, onRestored) {
  try {
    const { m, db } = await firestore();
    const snap = await m.getDoc(m.doc(db, 'users', uid, 'appData', name));
    const local = readSafe(key, isEmpty);
    if (snap.exists()) {
      const d = parse(snap.data().json);
      if (d && !isEmpty(d) && (!local || isEmpty(local))) { set(key, JSON.stringify(d)); onRestored(d); return; }
    }
    if (local && !isEmpty(local)) { const json = JSON.stringify(local); if (!parse(get(key))) set(key, json); push(name, uid, json); }   // 本体が壊れていたら、戻したものを書き直す
  } catch (e) { console.warn('クラウドの確認に失敗', name, e && e.code); }
}
