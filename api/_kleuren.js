/* Kleuren in Demi's agenda.

   Je dag zet blokken in de agenda met een emoji vooraan (🏋️ gym, 🍳 eten, ...).
   De koppeling van Je dag kan zelf geen kleur zetten; deze code wel. Bij elke
   aanroep van api/remind.js krijgt elk item zonder een van onze kleuren de
   juiste categorie (= kleur in Outlook):

     Gym       groen    🏋️
     Eten      oranje   🍳 🥗 🥤 🍽️ 🍇
     Werk      blauw    🧠
     Routine   grijs    📬 🚶 ⚖️
     Reizen    paars    ✈️ 🚗
     Afspraak  rood     alle andere items met een tijd (fitchecks, meetings)

   Hele-dag-items zonder emoji (Marbella, kerstvakantie) blijven zonder kleur.
   Bestaande categorieën (zoals "L2L herinnering aan") blijven staan; onze kleur
   komt vooraan. Heeft een item al een van onze kleuren, dan blijft het met rust,
   ook als Demi die kleur zelf heeft veranderd. */

const KLEUREN = [
  { naam: 'Gym', kleur: 'preset4', emoji: ['\u{1F3CB}'] },
  { naam: 'Eten', kleur: 'preset1', emoji: ['\u{1F373}', '\u{1F957}', '\u{1F964}', '\u{1F37D}', '\u{1F347}'] },
  { naam: 'Werk', kleur: 'preset7', emoji: ['\u{1F9E0}'] },
  { naam: 'Routine', kleur: 'preset12', emoji: ['\u{1F4EC}', '\u{1F6B6}', '\u{2696}'] },
  { naam: 'Reizen', kleur: 'preset8', emoji: ['\u{2708}', '\u{1F697}'] },
  { naam: 'Afspraak', kleur: 'preset0', emoji: [] }
];
const NAMEN = KLEUREN.map(k => k.naam);

function kleurVoor(ev) {
  const s = String(ev.subject || '').trim();
  for (const k of KLEUREN) if (k.emoji.some(e => s.startsWith(e))) return k.naam;
  if (ev.isAllDay) return null;
  return 'Afspraak';
}

async function zorgVoorCategorieen(GRAPH, user, tok) {
  const res = await fetch(`${GRAPH}/users/${user}/outlook/masterCategories`, { headers: { Authorization: 'Bearer ' + tok } });
  if (!res.ok) return 'categorielijst niet leesbaar (' + res.status + ')';
  const bestaand = ((await res.json()).value || []).map(c => c.displayName);
  const gemist = [];
  for (const k of KLEUREN) {
    if (bestaand.includes(k.naam)) continue;
    const r = await fetch(`${GRAPH}/users/${user}/outlook/masterCategories`, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName: k.naam, color: k.kleur })
    });
    if (!r.ok) gemist.push(k.naam + ' (' + r.status + ')');
  }
  return gemist.length ? 'niet aangemaakt: ' + gemist.join(', ') : 'ok';
}

/* dagen: hoe ver vooruit; max: hoeveel items per aanroep (de rest volgt bij de
   volgende aanroep, zodat de functie nooit te lang loopt). */
async function kleurAgenda(GRAPH, tokenFn, opts) {
  const o = Object.assign({ dagen: 100, max: 120, tijd: 20000 }, opts || {});
  const t0 = Date.now();
  const tok = await tokenFn();
  const user = encodeURIComponent(process.env.MS_CALENDAR_USER);
  const categorieen = await zorgVoorCategorieen(GRAPH, user, tok);

  const van = new Date(Date.now() - 24 * 3600 * 1000).toISOString().slice(0, 19);
  const tot = new Date(Date.now() + o.dagen * 24 * 3600 * 1000).toISOString().slice(0, 19);
  let url = `${GRAPH}/users/${user}/calendarView?startDateTime=${van}&endDateTime=${tot}` +
    `&$select=id,subject,isAllDay,isCancelled,categories&$top=200`;

  let gekleurd = 0, fouten = 0;
  while (url && gekleurd < o.max && Date.now() - t0 < o.tijd) {
    const res = await fetch(url, { headers: { Authorization: 'Bearer ' + tok } });
    if (!res.ok) throw new Error('Agenda lezen mislukt (' + res.status + ')');
    const data = await res.json();
    for (const ev of (data.value || [])) {
      if (gekleurd >= o.max || Date.now() - t0 >= o.tijd) break;
      if (ev.isCancelled) continue;
      const cats = ev.categories || [];
      if (cats.some(c => NAMEN.includes(c))) continue;
      const naam = kleurVoor(ev);
      if (!naam) continue;
      const r = await fetch(`${GRAPH}/users/${user}/events/${encodeURIComponent(ev.id)}`, {
        method: 'PATCH',
        headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' },
        body: JSON.stringify({ categories: [naam].concat(cats) })
      });
      if (r.ok) gekleurd++; else fouten++;
    }
    url = data['@odata.nextLink'] || null;
  }
  return { categorieen, gekleurd, fouten, klaar: !url };
}

module.exports = { kleurAgenda, kleurVoor, NAMEN };
