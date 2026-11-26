/**
 * Prúdová zaťažiteľnosť Iz a korekcie.
 * Iz = Iz_tab · k_teplota · k_zoskupenie
 *
 * Tabuľka Iz je v dátach rozdelená do viacerých datasetov (spoločné hodnoty HD,
 * nemecká odchýlka, časť bez overeného zdroja). Poradie hľadania pre krajinu
 * určuje IZ_CHAIN — prvý dataset, ktorý hodnotu má, vyhráva a jeho referencia
 * ide do výsledku.
 */

import { newResult, step, useRef, addDefault, note, missing, round, fmt, stepUpKey } from './core.js';
import { IZ_CHAIN, dsGrouping } from '../data/norms.js';

/** Je spôsob uloženia v zemi? */
export function isGroundMethod(method) {
  return method === 'D1' || method === 'D2';
}

function chain(insulation, country) {
  return IZ_CHAIN[insulation]?.[country === 'SK' ? 'SK' : 'DE'] || [];
}

/** Iz z tabuľky pre jeden prierez: { value, ref, missing }. */
export function izLookup(lookup, { insulation, method, material, loadedCores, country }, S) {
  let lastRef;
  for (const dsId of chain(insulation, country)) {
    const got = lookup.get(dsId, [method, material, String(loadedCores), String(S)]);
    lastRef = got.ref;
    if (!got.missing) return got;
  }
  return { value: undefined, ref: lastRef, missing: true };
}

/** Všetky prierezy, pre ktoré v niektorom datasete reťazca existuje hodnota. */
export function izSections(lookup, { insulation, method, material, loadedCores, country }) {
  const set = new Set();
  for (const dsId of chain(insulation, country)) {
    const got = lookup.get(dsId, [method, material, String(loadedCores)]);
    if (!got.missing && got.value) Object.keys(got.value).forEach((k) => set.add(Number(k)));
  }
  return [...set].sort((a, b) => a - b);
}

/**
 * Súčiniteľ pre 3. harmonickú v štvor- a päťžilových kábloch (IEC 60364-5-52 tab. E.52.1),
 * prepočítaný na fázový prúd. Nad 33 % sa kábel vyberá podľa prúdu v N ≈ 3·h·Ib,
 * čo je to isté ako znížiť únosnosť pre fázový prúd súčiniteľom k / (3·h).
 */
export function harmonicFactor(lookup, thd) {
  const t = lookup.get('neutralSizing', ['thresholds']);
  if (t.missing) return { factor: 1, ref: t.ref, missing: true };
  const row = t.value.find((x) => thd <= x.thdMax) || t.value[t.value.length - 1];
  const neutralBased = thd > 33;
  const factor = neutralBased ? row.factor / (3 * (thd / 100)) : row.factor;
  return { factor, tableFactor: row.factor, neutralBased, ref: t.ref };
}

const GROUP_LABEL = {
  bunched: 'vo zväzku, v trubke alebo tesne pri sebe',
  singleLayer: 'v jednej vrstve na stene',
  perforatedTray: 'v jednej vrstve na dierovanom rošte',
  buried: 'v zemi, tesne pri sebe',
  buriedDucts: 'v chráničkách v zemi',
};

/* ───────── nemecká tabuľka pre bežné podmienky (25 °C, bez zoskupenia) ───────── */

export const FOOTNOTE_TEXT = {
  thermal13: 'Ak je kábel v zateplenej stene tepelne nepriaznivo (napr. obalený izoláciou zo všetkých strán), daj podľa DIN istič 13 A.',
  woodWall: 'Na drevenej stene daj podľa DIN o jeden stupeň menší istič.',
};

/** Platí nemecká tabuľka pre 25 °C? Len Nemecko, meď, PVC, vo vzduchu, 25 °C, kábel nejde vo zväzku. */
export function de25Applies(lookup, { country, insulation, material, method, ambient, circuits }) {
  if (country !== 'DE' || insulation !== 'PVC' || material !== 'Cu' || isGroundMethod(method)) return false;
  if (Number(ambient) !== 25 || Number(circuits) !== 1) return false;
  return !lookup.get('izPvcDE25', [method]).missing;
}

/** Tabuľková hodnota Iz pre prierez — z nemeckej 25 °C tabuľky, alebo z reťazca pre 30 °C. */
function baseIz(lookup, q, S, useDe25) {
  if (useDe25) {
    const got = lookup.get('izPvcDE25', [q.method, 'Cu', String(q.loadedCores), String(S)]);
    if (!got.missing) {
      const foot = lookup.dataset('izPvcDE25').footnotes?.[`${q.method}.${q.loadedCores}.${S}`];
      return { ...got, de25: true, foot };
    }
  }
  return { ...izLookup(lookup, q, S), de25: false };
}

/** Korekčný súčiniteľ na teplotu. */
export function tempFactor(lookup, { insulation, method, ambient }) {
  const dsId = isGroundMethod(method) ? 'derateAmbientGround' : 'derateAmbientAir';
  const whole = lookup.get(dsId, [insulation]);
  if (whole.missing || !whole.value) return { factor: undefined, ref: whole.ref, dsId };
  const key = stepUpKey(whole.value, ambient);
  const got = lookup.get(dsId, [insulation, String(key)]);
  return { factor: got.value, usedKey: key, ref: got.ref, dsId, refTemp: isGroundMethod(method) ? 20 : 30 };
}

/** Korekčný súčiniteľ na zoskupenie. */
export function groupingFactor(lookup, { method, circuits, groupingType }) {
  let type = groupingType;
  let typeRef;
  if (!type) {
    const g = lookup.get('groupingByMethod', [method]);
    type = g.value;
    typeRef = g.ref;
  }
  if (!type) return { factor: undefined, ref: typeRef };
  const dsId = dsGrouping(type);
  const whole = lookup.get(dsId, [type]);
  if (whole.missing || !whole.value) return { factor: undefined, ref: whole.ref, type, typeRef };
  // keď presný počet nie je v tabuľke, ber najbližší VYŠŠÍ (menší, prísnejší súčiniteľ)
  const keys = Object.keys(whole.value).map(Number).sort((a, b) => a - b);
  const key = keys.find((k) => circuits <= k) ?? keys[keys.length - 1];
  const got = lookup.get(dsId, [type, String(key)]);
  return { factor: got.value, usedKey: key, ref: got.ref, type, typeRef };
}

/**
 * Iz pre konkrétny prierez vrátane korekcií.
 * @returns Result s r.iz, r.izTable, r.kTemp, r.kGroup, r.sections
 */
export function ampacity(i, lookup, r = newResult('Prúdová zaťažiteľnosť Iz')) {
  const { insulation = 'PVC', method = 'B2', material = 'Cu', S } = i;
  const country = i.country === 'SK' ? 'SK' : 'DE';
  const loadedCores = i.loadedCores === 3 ? 3 : 2;
  const circuits = i.circuits === undefined || i.circuits === '' ? 1 : Number(i.circuits);
  const ground = isGroundMethod(method);
  const q = { insulation, method, material, loadedCores, country };

  let ambient = i.ambient;
  if (ambient === undefined || ambient === '' || ambient === null) {
    if (ground) {
      ambient = 20;
      addDefault(r, 'teplota zeme', '20 °C', 'nezadaná — referenčná teplota tabuľky');
    } else if (country === 'DE') {
      ambient = 25;
      addDefault(r, 'teplota okolia', '25 °C',
        'nezadaná — v Nemecku sa pre bežné podmienky počíta s 25 °C (DIN VDE 0298-4); pri teplejšom mieste ju zmeň');
    } else {
      ambient = 30;
      addDefault(r, 'teplota okolia', '30 °C', 'nezadaná — referenčná teplota tabuľky (STN / IEC)');
    }
  } else {
    ambient = Number(ambient);
  }
  if (circuits === 1 && (i.circuits === undefined || i.circuits === '')) {
    addDefault(r, 'počet súbežných obvodov', '1', 'nezadaný — bez zoskupenia');
  }
  if (i.loadedCores === undefined) {
    addDefault(r, 'počet zaťažených žíl', String(loadedCores), 'nezadaný — odvodené z počtu fáz');
  }

  r.sections = izSections(lookup, q);
  if (!r.sections.length) {
    missing(r, `tabuľka Iz pre ${insulation} / ${material} / spôsob ${method} / ${loadedCores} zaťažené žily`);
    note(r, 'Pre túto kombináciu nemám tabuľkovú hodnotu. Nevymýšľam ju — doplň ju v prehľade tabuliek.');
    return r;
  }

  const kT = tempFactor(lookup, { insulation, method, ambient });
  useRef(r, kT.ref);
  const kG = groupingFactor(lookup, { method, circuits, groupingType: i.groupingType });
  useRef(r, kG.ref);
  if (kG.typeRef) useRef(r, kG.typeRef);

  r.kTemp = kT.factor;
  r.kGroup = kG.factor;
  r.kTempKey = kT.usedKey;
  r.kGroupKey = kG.usedKey;
  r.groupingType = kG.type;
  r.ambient = ambient;

  if (kT.factor === undefined) missing(r, `korekcia na teplotu ${ambient} °C pre ${insulation}`);
  if (kG.factor === undefined) missing(r, `korekcia na zoskupenie ${circuits} obvodov`);
  if (circuits > 1 && !i.groupingType && kG.type) {
    addDefault(r, 'uloženie viacerých káblov', GROUP_LABEL[kG.type] || kG.type,
      ground ? 'podľa spôsobu uloženia' : 'nezadané — najprísnejší riadok tabuľky; v jednej vrstve na stene alebo rošte by súčiniteľ bol miernejší');
  }

  /* 3. harmonická — len trojfázový obvod s nulovým vodičom, keď je zadaná */
  let kH = 1;
  let hInfo = null;
  if (loadedCores === 3 && i.thd !== undefined && i.thd !== '' && i.thd !== null && Number(i.thd) > 0) {
    hInfo = harmonicFactor(lookup, Number(i.thd));
    useRef(r, hInfo.ref);
    kH = hInfo.factor;
  }
  r.kHarm = kH;

  const useDe25 = de25Applies(lookup, { country, insulation, material, method, ambient, circuits });
  r.useDe25 = useDe25;

  if (S !== undefined && S !== '' && S !== null) {
    const sNum = Number(S);
    const baseGot = baseIz(lookup, q, sNum, useDe25);
    if (baseGot.missing) {
      missing(r, `Iz pre prierez ${sNum} mm² v tejto tabuľke`);
      note(r, `Prierez ${sNum} mm² nie je v tabuľke. Dostupné: ${r.sections.join(', ')} mm².`);
      return r;
    }
    const base = baseGot.value;
    const tabRef = baseGot.ref;
    useRef(r, tabRef);
    /* nemecká tabuľka je už prepočítaná na 25 °C a platí len bez zoskupenia */
    const kt = baseGot.de25 ? 1 : (kT.factor ?? 1);
    const kg = baseGot.de25 ? 1 : (kG.factor ?? 1);
    const iz = base * kt * kg * kH;
    r.de25 = baseGot.de25;
    r.footnote = baseGot.foot;
    if (baseGot.foot) note(r, FOOTNOTE_TEXT[baseGot.foot]);

    step(r, baseGot.de25 ? 'Zaťažiteľnosť z nemeckej tabuľky pre 25 °C' : 'Tabuľková zaťažiteľnosť',
      `Iz_tab (${insulation}, ${material}, ${method}, ${loadedCores} žily, ${sNum} mm²)`,
      tabRef?.overridden ? 'ručne upravená hodnota' : '—', `${fmt(base, 1)} A`,
      `${tabRef.standard} — ${tabRef.table}${tabRef.verified ? '' : ' (NEOVERENÉ)'}`);
    if (baseGot.de25) {
      step(r, 'Teplota a zoskupenie', 'tabuľka platí pri 25 °C a bez zoskupenia — súčinitele sa nepoužijú',
        `${ambient} °C, ${circuits} obvod`, '1,000');
    } else step(r, 'Korekcia na teplotu',
      'k_teplota',
      `${ground ? 'zem' : 'vzduch'} ${ambient} °C → tabuľka ${kT.usedKey} °C (ref. ${kT.refTemp} °C)`,
      `${fmt(kt, 3)}`,
      kT.ref ? `${kT.ref.standard} — ${kT.ref.table}` : '');
    if (!baseGot.de25) step(r, 'Korekcia na zoskupenie',
      'k_zoskupenie',
      `${circuits} obvod(ov), typ "${kG.type}" → tabuľka ${kG.usedKey}`,
      `${fmt(kg, 3)}`,
      kG.ref ? `${kG.ref.standard} — ${kG.ref.table}` : '');
    if (hInfo) {
      step(r, 'Korekcia na 3. harmonickú',
        hInfo.neutralBased ? 'k_harm = k_E.52.1 / (3 · h)  (kábel sa vyberá podľa prúdu v N)' : 'k_harm = k_E.52.1',
        hInfo.neutralBased ? `${fmt(hInfo.tableFactor, 2)} / (3 · ${fmt(Number(i.thd) / 100, 2)})` : `3. harmonická ${fmt(Number(i.thd), 0)} %`,
        `${fmt(kH, 3)}`,
        `${hInfo.ref.standard} — ${hInfo.ref.table}`);
    }
    step(r, 'Zaťažiteľnosť po korekciách',
      hInfo ? 'Iz = Iz_tab · k_teplota · k_zoskupenie · k_harm' : 'Iz = Iz_tab · k_teplota · k_zoskupenie',
      hInfo ? `${fmt(base, 1)} · ${fmt(kt, 3)} · ${fmt(kg, 3)} · ${fmt(kH, 3)}` : `${fmt(base, 1)} · ${fmt(kt, 3)} · ${fmt(kg, 3)}`,
      `${fmt(iz, 2)} A`);

    r.izTable = base;
    r.iz = iz;
    r.value = round(iz, 2);
    r.unit = 'A';
    r.headline = `Iz = ${fmt(iz, 1)} A (tabuľka ${fmt(base, 1)} A × ${fmt(kt, 2)} × ${fmt(kg, 2)})`;
  }

  return r;
}

/**
 * Iz pre všetky prierezy v tabuľke — pre rýchlu tabuľku a návrh.
 * Každý riadok nesie vlastnú referenciu (ref), lebo hodnoty môžu pochádzať
 * z rôznych datasetov; probe.refs obsahuje len korekčné súčinitele.
 */
export function ampacityAll(i, lookup) {
  const probe = ampacity({ ...i, S: undefined }, lookup);
  const q = {
    insulation: i.insulation || 'PVC',
    method: i.method || 'B2',
    material: i.material || 'Cu',
    loadedCores: i.loadedCores === 3 ? 3 : 2,
    country: i.country === 'SK' ? 'SK' : 'DE',
  };
  const out = [];
  for (const S of probe.sections || []) {
    const got = baseIz(lookup, q, S, probe.useDe25);
    if (got.missing) continue;
    const k = got.de25 ? (probe.kHarm ?? 1) : (probe.kTemp ?? 1) * (probe.kGroup ?? 1) * (probe.kHarm ?? 1);
    out.push({ S, izTable: got.value, iz: got.value * k, ref: got.ref, de25: got.de25, foot: got.foot });
  }
  return { list: out, probe };
}
