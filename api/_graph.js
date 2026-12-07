/* Microsoft Graph — maakt de afspraak aan in de Outlook-agenda van Link2Leads
   en laat Outlook zelf de uitnodiging naar de prospect sturen (incl. Teams-link).

   Benodigde omgevingsvariabelen in Vercel:
     MS_TENANT_ID        - de tenant-id uit Entra
     MS_CLIENT_ID        - de app-id (client-id) van de app-registratie
     MS_CLIENT_SECRET    - het geheim van die app-registratie
     MS_CALENDAR_USER    - het postvak waarin de afspraak komt (bijv. demi@link2leads.nl)
     MS_EXTRA_ATTENDEES  - optioneel, komma-gescheiden extra deelnemers (bijv. anneroos@link2leads.nl)
     MS_CHECK_CALENDARS  - optioneel, komma-gescheiden agenda's die meetellen voor de
                           beschikbaarheid. Standaard alleen MS_CALENDAR_USER.

   Ontbreekt een van de eerste vier, dan doet deze module niets en valt
   api/book.js automatisch terug op het meesturen van een .ics-bestand. */

const GRAPH = 'https://graph.microsoft.com/v1.0';

/* Onderwerp van elke afspraak die via /book wordt gemaakt. api/remind.js
   herkent de fitchecks in de agenda aan dit begin van het onderwerp. */
const EVENT_PREFIX = 'Fitcheck Link2Leads';

function configured() {
  return !!(process.env.MS_TENANT_ID && process.env.MS_CLIENT_ID &&
            process.env.MS_CLIENT_SECRET && process.env.MS_CALENDAR_USER);
}

async function token() {
  const url = `https://login.microsoftonline.com/${process.env.MS_TENANT_ID}/oauth2/v2.0/token`;
  const body = new URLSearchParams({
    client_id: process.env.MS_CLIENT_ID,
    client_secret: process.env.MS_CLIENT_SECRET,
    scope: 'https://graph.microsoft.com/.default',
    grant_type: 'client_credentials'
  });

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body
  });

  if (!res.ok) {
    const txt = await res.text();
    throw new Error('Token mislukt (' + res.status + '): ' + txt.slice(0, 300));
  }
  const data = await res.json();
  return data.access_token;
}

function pad(n) { return String(n).padStart(2, '0'); }

/* Schuift 'JJJJ-MM-DD' een aantal dagen op. */
function shiftDate(dateKey, days) {
  const d = new Date(Date.UTC(+dateKey.slice(0, 4), +dateKey.slice(5, 7) - 1, +dateKey.slice(8, 10)));
  d.setUTCDate(d.getUTCDate() + days);
  return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate());
}

/* Zet 'JJJJ-MM-DD' + 'UU:MM' + duur om naar het formaat dat Graph verwacht. */
function window_(dateKey, time, minutes) {
  const h = +time.slice(0, 2), mi = +time.slice(3, 5);
  const endTotal = h * 60 + mi + minutes;
  return {
    start: `${dateKey}T${pad(h)}:${pad(mi)}:00`,
    end: `${dateKey}T${pad(Math.floor(endTotal / 60))}:${pad(endTotal % 60)}:00`
  };
}

/* Persoonlijke link naar /klant met naam, e-mail en bedrijf alvast ingevuld.
   _mail wordt hier pas opgehaald om een kringverwijzing te voorkomen. */
function klantLink(opts) {
  return require('./_mail').klantUrl({ name: opts.name, email: opts.email, company: opts.companyName })
    .replace(/&/g, '&amp;');
}

/* Zoekt de komende afspraak met dit e-mailadres als deelnemer en zet er de
   categorie "L2L vragenlijst binnen" op. Geeft het aantal gemarkeerde afspraken terug. */
async function markVragenlijst(email) {
  if (!configured() || !email) return 0;
  const want = String(email).trim().toLowerCase();
  const events = await listUpcoming(24 * 21);
  let n = 0;
  for (const ev of events || []) {
    if (ev.attendees.some(a => a.email.toLowerCase() === want)) {
      await addCategory(ev.id, CAT_VL);
      n++;
    }
  }
  return n;
}

/* Tekst van de fitcheck-uitnodiging bij een directe boeking via /book.
   Vastgesteld door Demi op 20-11-2026. De Teams-link zet Outlook er zelf onder. */
function escHtml(v) {
  return String(v == null ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function uitnodigingTekst(opts) {
  const voornaam = String(opts.name || '').trim().split(/\s+/)[0] || '';
  const d = new Date(String(opts.dateKey) + 'T12:00:00Z');
  const dag = d.toLocaleDateString('nl-NL', { weekday: 'long', timeZone: 'UTC' });
  const datum = d.toLocaleDateString('nl-NL', { day: 'numeric', month: 'long', timeZone: 'UTC' });
  const tijd = String(opts.time || '');
  const link = klantLink(opts);
  return (
    `<div>Hi ${escHtml(voornaam)},</div><div><br></div>` +
    `<div>Leuk dat je een fitcheck hebt ingepland. Hierbij de uitnodiging voor ${dag} ${datum} om ${tijd} uur.</div><div><br></div>` +
    `<div>Handig als je vooraf even je gegevens achterlaat via <a href="${link}">link2leads.nl/klant</a>. Dan weet ik wat je aanbod en doelgroep zijn en kan ik ${dag} direct met een strategie komen in plaats van eerst alles uit te vragen. Niet verplicht, wel makkelijk.</div><div><br></div>` +
    `<div>Tot ${dag}!</div><div><br></div>` +
    `<div>Groet,</div>` +
    `<div><b>Demi Stekelenburg</b><br>Founder | <b>Link</b><b><i>2</i></b><b>Leads</b></div>`
  );
}

/* Maakt de afspraak aan. Geeft { joinUrl, webLink, id } terug bij succes,
   of null als er geen configuratie is. Gooit een fout als Graph weigert. */
async function createEvent(opts) {
  if (!configured()) return null;

  const dk = String(opts.dateKey || '');
  const tm = String(opts.time || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dk) || !/^\d{2}:\d{2}$/.test(tm)) {
    throw new Error('Ongeldige datum of tijd voor de agenda-afspraak');
  }

  const w = window_(dk, tm, opts.minutes || 30);
  const user = encodeURIComponent(process.env.MS_CALENDAR_USER);

  const attendees = [{
    emailAddress: { address: opts.email, name: opts.name || opts.email },
    type: 'required'
  }];

  (process.env.MS_EXTRA_ATTENDEES || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
    .forEach(a => attendees.push({ emailAddress: { address: a }, type: 'required' }));

  const body = {
    subject: EVENT_PREFIX + (opts.companyName ? ' x ' + opts.companyName : ''),
    body: {
      contentType: 'HTML',
      content:
        uitnodigingTekst(opts)
    },
    start: { dateTime: w.start, timeZone: 'W. Europe Standard Time' },
    end: { dateTime: w.end, timeZone: 'W. Europe Standard Time' },
    attendees,
    isOnlineMeeting: true,
    onlineMeetingProvider: 'teamsForBusiness',
    allowNewTimeProposals: true,
    reminderMinutesBeforeStart: 15,
    transactionId: String(opts.ref || Date.now())
  };

  const res = await fetch(`${GRAPH}/users/${user}/events`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + (await token()),
      'Content-Type': 'application/json',
      Prefer: 'outlook.timezone="W. Europe Standard Time"'
    },
    body: JSON.stringify(body)
  });

  if (!res.ok) {
    const txt = await res.text();
    throw new Error('Agenda-afspraak mislukt (' + res.status + '): ' + txt.slice(0, 400));
  }

  const ev = await res.json();
  const joinUrl = (ev.onlineMeeting && ev.onlineMeeting.joinUrl) || null;

  // Fitcheck automatisch laten opnemen en transcriberen, zodat de dagtaak
  // het transcript na afloop kan lezen. Mislukt dit, dan gaat de boeking
  // gewoon door; de fout staat in de Vercel-logs.
  let transcriptie = 'niet geprobeerd';
  if (joinUrl) {
    try {
      transcriptie = await enableAutoTranscription(joinUrl, process.env.MS_CALENDAR_USER);
    } catch (err) {
      transcriptie = 'mislukt: ' + err.message;
      console.error('Transcriptie:', err.message);
    }
  }

  return {
    id: ev.id,
    webLink: ev.webLink,
    joinUrl,
    transcriptie
  };
}

/* Zet bij de Teams-vergadering achter een agenda-afspraak "automatisch opnemen
   en transcriberen" aan. Werkt alleen als de app-registratie de toepassings-
   machtiging OnlineMeetings.ReadWrite.All heeft (met beheerderstoestemming) en
   er in Teams een application access policy voor deze app en het postvak staat.

   Graph wil hier het object-ID van de organisator, niet het mailadres.
   - Oude deelnamelinks (/l/meetup-join/...) bevatten dat ID zelf ("Oid").
   - Nieuwe korte links (/meet/<nummer>?p=...) niet. Dan halen we het ID uit
     MS_TRANSCRIBE_USERS, in de vorm mail=object-id, bijvoorbeeld
     demi@link2leads.nl=f73a58da-....  `organizer` is het mailadres van de
     agenda waarin de afspraak staat. */
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function transcribeEntries() {
  return (process.env.MS_TRANSCRIBE_USERS || process.env.MS_CHECK_CALENDARS || process.env.MS_CALENDAR_USER || '')
    .split(',').map(s => s.trim()).filter(Boolean)
    .map(s => {
      const [mail, id] = s.split('=').map(x => (x || '').trim());
      return { mail, id: GUID.test(id) ? id : null };
    });
}

function objectIdFor(mail) {
  if (!mail) return null;
  if (GUID.test(mail)) return mail;
  const hit = transcribeEntries().find(e => e.mail.toLowerCase() === String(mail).toLowerCase());
  return hit ? hit.id : null;
}

async function enableAutoTranscription(joinUrl, organizer) {
  const m = decodeURIComponent(joinUrl).match(/"Oid":"([0-9a-f-]{36})"/i);
  const organizerId = (m && m[1]) || objectIdFor(organizer || process.env.MS_CALENDAR_USER);
  if (!organizerId) return 'geen object-ID voor ' + (organizer || 'organisator') + ' (zet mail=object-id in MS_TRANSCRIBE_USERS)';
  const tok = await token();
  const base = `${GRAPH}/users/${organizerId}/onlineMeetings`;

  async function zoek(filter) {
    const res = await fetch(base + '?$filter=' + filter, { headers: { Authorization: 'Bearer ' + tok } });
    if (!res.ok) {
      const txt = await res.text();
      throw new Error('Vergadering zoeken mislukt (' + res.status + '): ' + txt.slice(0, 250));
    }
    const data = await res.json();
    return (data.value || [])[0] || null;
  }

  let meeting = await zoek(`JoinWebUrl%20eq%20'${encodeURIComponent(joinUrl)}'`);
  if (!meeting) {
    // Korte link: zoek op het vergadering-ID (de cijfers na /meet/).
    const nr = joinUrl.match(/\/meet\/(\d+)/);
    if (nr) meeting = await zoek(`joinMeetingIdSettings/joinMeetingId%20eq%20'${nr[1]}'`);
  }
  if (!meeting) return 'vergadering niet gevonden';

  const patch = await fetch(`${base}/${encodeURIComponent(meeting.id)}`, {
    method: 'PATCH',
    headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' },
    body: JSON.stringify({ allowRecording: true, allowTranscription: true, recordAutomatically: true })
  });
  if (!patch.ok) {
    const txt = await patch.text();
    throw new Error('Opname aanzetten mislukt (' + patch.status + '): ' + txt.slice(0, 250));
  }
  return 'aan';
}

/* Zet een tijdstip in wereldtijd om naar Amsterdamse datum en minuten.
   Werkt ongeacht de tijdzone van de server of van het Outlook-account. */
function utcToAmsterdam(isoZonderZone) {
  const d = new Date(isoZonderZone.slice(0, 19) + 'Z');
  const p = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Amsterdam',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false
  }).formatToParts(d).reduce((a, x) => (a[x.type] = x.value, a), {});
  const uur = +p.hour === 24 ? 0 : +p.hour;
  return {
    dateKey: `${p.year}-${p.month}-${p.day}`,
    minutes: uur * 60 + (+p.minute),
    label: `${p.year}-${p.month}-${p.day} ${pad(uur)}:${p.minute}`
  };
}

/* Woorden in een hele-dag-item die betekenen dat Demi die dag niet beschikbaar is. */
const DAG_DICHT = /\b(vrij|vrije|vakantie|verlof|vrijaf|dagje|uit eten|eten|etentje|lunch|diner|bruiloft|feest|verjaardag|jarig|ziek|weg|offline|niet beschikbaar|onbeschikbaar|geen werk|geen calls|geen meetings|blok|geblokt|bezet|afwezig|day off|holiday|vacation|ooo|out of office|vlucht|flight|reisdag|verhuizing|verhuizen)\b/i;

/* Planningsblokken die Claude in de agenda zet (eten, taken, gym, Je dag lezen, wandelen)
   zijn zacht: er mag een fitcheck overheen geboekt worden; Claude schuift het blok
   daarna zelf op. Reisdagen en alles wat Demi zelf plant (zonder emoji) blijven blokkeren. */
const ZACHT = ['\u{1F4EC}', '\u{1F9E0}', '\u{1F373}', '\u{1F957}', '\u{1F964}', '\u{1F37D}', '\u{1F347}', '\u{1F6B6}', '\u{1F3CB}'];
function isZacht(ev) {
  const s = String(ev.subject || '').trim();
  return !ev.isAllDay && ZACHT.some(e => s.startsWith(e));
}

function blocksWholeDay(ev) {
  if (ev.showAs === 'oof') return true;
  return DAG_DICHT.test(String(ev.subject || ''));
}

/* Leest de daadwerkelijke agenda-items tussen twee tijdstippen.
   Anders dan de vrij/bezet-weergave telt hier ALLES mee wat in de agenda
   staat, ook items die als "Vrij" gemarkeerd zijn. Geannuleerde items
   worden overgeslagen.

   Geeft een lijst terug van { start, end } in minuten sinds middernacht.
   Een afspraak van een hele dag geeft { start: 0, end: 1440 }. */
async function getBusy(dateKey) {
  module.exports.lastRaw = [];
  if (!configured()) return null;

  const cals = (process.env.MS_CHECK_CALENDARS || process.env.MS_CALENDAR_USER)
    .split(',').map(x => x.trim()).filter(Boolean);

  // Microsoft leest de datums in de vraag als wereldtijd, niet als lokale tijd.
  // Daarom vragen we een ruimere periode op en knippen we hieronder zelf
  // precies de gevraagde dag eruit, op basis van de lokale tijden in het antwoord.
  const dayBefore = shiftDate(dateKey, -1);
  const dayAfter = shiftDate(dateKey, 1);
  const from = `${dayBefore}T00:00:00`;
  const to = `${dayAfter}T23:59:59`;
  const tok = await token();
  const busy = [];

  for (const cal of cals) {
    const url = `${GRAPH}/users/${encodeURIComponent(cal)}/calendarView` +
      `?startDateTime=${from}&endDateTime=${to}` +
      `&$select=subject,start,end,isAllDay,isCancelled,showAs&$top=250&$orderby=start/dateTime`;

    // Bewust geen Prefer-header: Microsoft levert dan wereldtijd,
    // en die rekenen we hieronder zelf om naar Amsterdamse tijd.
    const res = await fetch(url, { headers: { Authorization: 'Bearer ' + tok } });

    if (!res.ok) {
      const txt = await res.text();
      throw new Error('Agenda uitlezen mislukt voor ' + cal + ' (' + res.status + '): ' + txt.slice(0, 250));
    }

    const data = await res.json();

    for (const ev of (data.value || [])) {
      if (ev.isCancelled) continue;
      if (isZacht(ev)) {
        module.exports.lastRaw.push({ onderwerp: ev.subject || '(geen onderwerp)', zacht: true, blokt: false });
        continue;
      }

      const rs = String((ev.start && ev.start.dateTime) || '');
      const re = String((ev.end && ev.end.dateTime) || '');
      if (rs.length < 16 || re.length < 16) continue;

      let sDate, sMin, eDate, eMin, sLabel, eLabel;

      // Een item van een hele dag blokt alleen als het om vrij of weg zijn
      // gaat (dagje vrij, vakantie, uit eten) of als Afwezig staat aangevinkt.
      // Een plaats of geheugensteuntje als "Malaga" laat de dag boekbaar.
      if (ev.isAllDay && !blocksWholeDay(ev)) {
        module.exports.lastRaw.push({
          onderwerp: ev.subject || '(geen onderwerp)',
          heleDag: true,
          blokt: false,
          wereldtijd: rs.slice(0, 16) + ' tot ' + re.slice(0, 16)
        });
        continue;
      }

      if (ev.isAllDay) {
        // Bij afspraken van een hele dag staat er geen echt tijdstip in;
        // de datum zelf is leidend en er wordt niet omgerekend.
        sDate = rs.slice(0, 10); sMin = 0; sLabel = sDate + ' (hele dag)';
        eDate = re.slice(0, 10); eMin = 0; eLabel = eDate + ' (hele dag)';
      } else {
        const a = utcToAmsterdam(rs), b = utcToAmsterdam(re);
        sDate = a.dateKey; sMin = a.minutes; sLabel = a.label;
        eDate = b.dateKey; eMin = b.minutes; eLabel = b.label;
      }

      module.exports.lastRaw.push({
        onderwerp: ev.subject || '(geen onderwerp)',
        heleDag: !!ev.isAllDay,
        wereldtijd: rs.slice(0, 16) + ' tot ' + re.slice(0, 16),
        amsterdam: sLabel + ' tot ' + eLabel
      });

      if (sDate > dateKey || eDate < dateKey) continue;
      if (eDate === dateKey && eMin === 0 && sDate < dateKey) continue;

      const startMin = sDate < dateKey ? 0 : sMin;
      const endMin = eDate > dateKey ? 1440 : eMin;
      if (endMin > startMin) busy.push({ start: startMin, end: endMin });
    }
  }

  return busy;
}

/* Alle gesprekken in de agenda die tussen nu en over `hoursAhead` uur beginnen
   en waar een herinnering voor moet. Regel: het woord "Link2Leads" in het
   onderwerp (fitchecks van /book beginnen met EVENT_PREFIX, handmatige
   uitnodigingen heten bijv. "Kennismaking Link2Leads x Bedrijf") of de
   categorie CAT_AAN. Categorie CAT_UIT sluit een afspraak uit.
   Tijden komen in wereldtijd terug (ISO met Z), inclusief deelnemers,
   categorieën en de Teams-link. Voor api/remind.js. */
const CAT_AAN = 'L2L herinnering aan';
// Gezet door api/klant.js zodra de prospect de vragenlijst op /klant heeft ingestuurd.
const CAT_VL = 'L2L vragenlijst binnen';
const CAT_UIT = 'L2L geen herinnering';

async function listUpcoming(hoursAhead) {
  if (!configured()) return null;
  const user = encodeURIComponent(process.env.MS_CALENDAR_USER);
  const from = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const to = new Date(Date.now() + (hoursAhead || 26) * 60 * 60 * 1000).toISOString();
  const url = `${GRAPH}/users/${user}/calendarView` +
    `?startDateTime=${encodeURIComponent(from)}&endDateTime=${encodeURIComponent(to)}` +
    `&$select=id,subject,start,end,isCancelled,isAllDay,attendees,categories,onlineMeeting,webLink,bodyPreview` +
    `&$top=100&$orderby=start/dateTime`;

  const res = await fetch(url, { headers: { Authorization: 'Bearer ' + (await token()) } });
  if (!res.ok) {
    const txt = await res.text();
    throw new Error('Agenda uitlezen mislukt (' + res.status + '): ' + txt.slice(0, 250));
  }
  const data = await res.json();
  return (data.value || [])
    .filter(ev => {
      if (ev.isCancelled || ev.isAllDay) return false;
      const cats = ev.categories || [];
      if (cats.includes(CAT_UIT)) return false;
      const subj = String(ev.subject || '');
      return subj.startsWith(EVENT_PREFIX) || /link2leads/i.test(subj) || cats.includes(CAT_AAN);
    })
    .map(ev => ({
      id: ev.id,
      subject: ev.subject,
      startUtc: new Date(String(ev.start.dateTime).slice(0, 19) + 'Z'),
      endUtc: new Date(String(ev.end.dateTime).slice(0, 19) + 'Z'),
      attendees: (ev.attendees || []).map(a => ({
        email: (a.emailAddress && a.emailAddress.address) || '',
        name: (a.emailAddress && a.emailAddress.name) || ''
      })),
      categories: ev.categories || [],
      joinUrl: (ev.onlineMeeting && ev.onlineMeeting.joinUrl) || null,
      webLink: ev.webLink || null,
      bodyPreview: ev.bodyPreview || ''
    }));
}

/* Zet bij ELKE Teams-vergadering die iemand van ons organiseert (komende
   `days` dagen) automatisch opnemen en transcriberen aan, niet alleen bij
   fitchecks. Agenda's: MS_TRANSCRIBE_USERS (komma-gescheiden), anders
   MS_CHECK_CALENDARS, anders MS_CALENDAR_USER. Een afspraak die al is
   aangezet krijgt de categorie CAT_TRANS, zodat hij maar een keer wordt
   behandeld. Afspraken die iemand buiten ons organiseert, kunnen we niet
   aanzetten; die slaan we over. Wordt aangeroepen vanuit api/remind.js. */
const CAT_TRANS = 'L2L transcriptie aan';

async function transcribeUpcoming(days) {
  if (!configured()) return [];
  const users = transcribeEntries().map(e => e.mail);
  const from = new Date(Date.now() - 30 * 60 * 1000).toISOString();
  const to = new Date(Date.now() + (days || 7) * 24 * 60 * 60 * 1000).toISOString();
  const tok = await token();
  const log = [];

  for (const u of users) {
    const url = `${GRAPH}/users/${encodeURIComponent(u)}/calendarView` +
      `?startDateTime=${encodeURIComponent(from)}&endDateTime=${encodeURIComponent(to)}` +
      `&$select=id,subject,isCancelled,isOrganizer,isOnlineMeeting,onlineMeeting,categories&$top=200`;
    const res = await fetch(url, { headers: { Authorization: 'Bearer ' + tok } });
    if (!res.ok) {
      log.push(`${u}: agenda niet leesbaar (${res.status})`);
      continue;
    }
    const data = await res.json();
    for (const ev of (data.value || [])) {
      const joinUrl = ev.onlineMeeting && ev.onlineMeeting.joinUrl;
      if (ev.isCancelled || !ev.isOrganizer || !joinUrl) continue;
      if ((ev.categories || []).includes(CAT_TRANS)) continue;
      try {
        const r = await enableAutoTranscription(joinUrl, u);
        if (r === 'aan') await addCategory(ev.id, CAT_TRANS, u);
        log.push(`${u}: ${ev.subject || '(geen onderwerp)'}: ${r}`);
      } catch (err) {
        log.push(`${u}: ${ev.subject || '(geen onderwerp)'}: mislukt: ${err.message}`);
      }
    }
  }
  return log;
}

/* Zet een categorie op de afspraak. Categorieën zijn alleen zichtbaar voor de
   eigenaar van de agenda, dus de deelnemers krijgen hier geen update-mail van.
   Zo weet api/remind.js welke herinnering al verstuurd is. Zonder `owner`
   gaat het om de agenda van MS_CALENDAR_USER. */
async function addCategory(eventId, category, owner) {
  if (!configured()) return;
  const user = encodeURIComponent(owner || process.env.MS_CALENDAR_USER);
  const getRes = await fetch(`${GRAPH}/users/${user}/events/${encodeURIComponent(eventId)}?$select=categories`, {
    headers: { Authorization: 'Bearer ' + (await token()) }
  });
  const cur = getRes.ok ? ((await getRes.json()).categories || []) : [];
  if (cur.includes(category)) return;
  const res = await fetch(`${GRAPH}/users/${user}/events/${encodeURIComponent(eventId)}`, {
    method: 'PATCH',
    headers: { Authorization: 'Bearer ' + (await token()), 'Content-Type': 'application/json' },
    body: JSON.stringify({ categories: cur.concat([category]) })
  });
  if (!res.ok) {
    const txt = await res.text();
    throw new Error('Categorie zetten mislukt (' + res.status + '): ' + txt.slice(0, 250));
  }
}

/* Overlapt [start, end) met een van de bezette blokken? */
function overlaps(busy, start, end) {
  return busy.some(b => start < b.end && b.start < end);
}

/* Is één specifiek tijdslot nog helemaal vrij? */
async function isFree(dateKey, time, minutes) {
  const busy = await getBusy(dateKey);
  if (busy === null) return true;
  const start = +time.slice(0, 2) * 60 + +time.slice(3, 5);
  return !overlaps(busy, start, start + (minutes || 30));
}

module.exports = { GRAPH, token, configured, createEvent, enableAutoTranscription, transcribeUpcoming, CAT_TRANS, getBusy, overlaps, isFree, listUpcoming, addCategory, EVENT_PREFIX, CAT_AAN, CAT_UIT, CAT_VL, markVragenlijst };
