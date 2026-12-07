/* Herinneringen voor geboekte fitchecks.

   Wordt elk kwartier aangeroepen (zie WIJZIGINGEN.md voor de twee manieren) en
   kijkt in de Outlook-agenda naar fitchecks die binnenkort beginnen:

     - 24 uur van tevoren -> herinnering "morgen" (klant + intern)
     - 1 uur van tevoren  -> herinnering "over een uur" (klant + intern)

   Bij een aanroep precies op het kwartier gaat de mail dus precies 24 uur of
   1 uur van tevoren uit. Is er een run gemist (klok te laat of even stuk), dan
   wordt de herinnering bij de volgende run alsnog verstuurd: de dagherinnering
   tot 20 uur van tevoren, de uurherinnering tot 10 minuten van tevoren.

   Aanroep met ?taak=herinneringen doet alleen de herinneringen, ?taak=transcriptie
   alleen het aanzetten van de Teams-transcriptie. Zonder taak allebei (zoals
   vroeger). De klok staat in .github/workflows/herinneringen.yml.

   Welke herinnering al verstuurd is, staat als categorie op de afspraak in
   Outlook ("L2L herinnering dag verstuurd" / "L2L herinnering uur verstuurd").
   Daardoor gaat elke herinnering precies een keer uit, ook als dit adres vaker
   wordt aangeroepen dan nodig.

   Beveiliging: alleen aanroepen met de sleutel uit REMIND_SECRET, als header
   "Authorization: Bearer <sleutel>" of als ?key=<sleutel> in het adres.
   Vercel Cron stuurt automatisch CRON_SECRET mee; die wordt ook geaccepteerd.

   Welke afspraken meetellen: alles met "Link2Leads" in het onderwerp (boekingen
   van /book en handmatige uitnodigingen zoals "Kennismaking Link2Leads x Bedrijf")
   of met de Outlook-categorie "L2L herinnering aan". Categorie "L2L geen
   herinnering" sluit een afspraak uit. Bij "fitcheck" in het onderwerp heet het
   in de mail fitcheck, anders kennismaking. De duur komt uit de afspraak zelf.

   Werkt alleen voor afspraken die in de Outlook-agenda staan
   (dezelfde MS_* variabelen als api/_graph.js). Boekingen die op de .ics-fallback
   liepen, staan niet in de agenda en krijgen dus geen herinnering. */

const nodemailer = require('nodemailer');
const graph = require('./_graph');
const { kleurAgenda } = require('./_kleuren');
const VL = require('./_vragenlijst');
const M = require('./_mail');
const { esc, KLANT_URL } = M;

const CAT_DAG = 'L2L herinnering dag verstuurd';
const CAT_UUR = 'L2L herinnering uur verstuurd';
const CAT_VL = graph.CAT_VL; // 'L2L vragenlijst binnen', gezet door api/klant.js

function transporter() {
  return nodemailer.createTransport({
    host: process.env.MAIL_HOST,
    port: Number(process.env.MAIL_PORT || 465),
    secure: Number(process.env.MAIL_PORT || 465) === 465,
    auth: { user: process.env.MAIL_USER, pass: process.env.MAIL_PASS }
  });
}

function authorized(req) {
  const secrets = [process.env.REMIND_SECRET, process.env.CRON_SECRET].filter(Boolean);
  if (!secrets.length) return false;
  const hdr = String(req.headers['authorization'] || '').replace(/^Bearer\s+/i, '').trim();
  const q = String((req.query && req.query.key) || '').trim();
  return secrets.includes(hdr) || secrets.includes(q);
}

/* 'donderdag 17 september 2026' en '10:00' in Nederlandse tijd. */
function nlDate(d) {
  const s = new Intl.DateTimeFormat('nl-NL', {
    timeZone: 'Europe/Amsterdam', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric'
  }).format(d);
  return s.charAt(0).toUpperCase() + s.slice(1);
}
function nlTime(d) {
  return new Intl.DateTimeFormat('nl-NL', {
    timeZone: 'Europe/Amsterdam', hour: '2-digit', minute: '2-digit', hour12: false
  }).format(d);
}

/* Naam van de deelnemer; zonder naam (of met alleen het mailadres als naam)
   de voornaam uit het mailadres: erik@bedrijf.nl -> Erik. Geeft '' als dat
   geen echte voornaam oplevert (m.zagwijn@ -> 'M', info@ -> 'Info'); de mail
   gebruikt dan een aanhef zonder naam. */
const GEEN_VOORNAAM = new Set(['info', 'sales', 'contact', 'hallo', 'hello', 'office', 'admin', 'mail', 'post', 'support', 'team', 'receptie', 'administratie']);
function naamOf(a) {
  const n = String(a.name || '').trim();
  if (n && !n.includes('@')) return n;
  const local = String(a.email || '').split('@')[0].split(/[._-]/)[0].toLowerCase();
  if (local.length < 2 || GEEN_VOORNAAM.has(local) || /\d/.test(local)) return '';
  return local.charAt(0).toUpperCase() + local.slice(1);
}

/* Haalt de gegevens van de prospect uit de afspraak. */
function prospectOf(ev) {
  const ours = new Set(
    [process.env.MS_CALENDAR_USER].concat((process.env.MS_EXTRA_ATTENDEES || '').split(','))
      .map(s => String(s || '').trim().toLowerCase()).filter(Boolean)
  );
  const a = ev.attendees.find(x => x.email && !ours.has(x.email.toLowerCase()));
  const company = (ev.subject.split(' x ')[1] || '').trim();
  const refMatch = ev.bodyPreview.match(/L2L-\d{6}/);
  const phoneMatch = ev.bodyPreview.match(/Telefoon:\s*(.+?)(?=\s*(?:Boekingsnummer|Bedrijf)\b|\s*$)/m);
  return {
    email: a ? a.email : '',
    naam: a ? naamOf(a) : '',                  // '' als onbekend
    name: a ? (naamOf(a) || a.email) : '',     // voor interne mails: naam of mailadres
    company,
    ref: refMatch ? refMatch[0] : '',
    phone: phoneMatch ? phoneMatch[1].trim() : ''
  };
}

/* 'fitcheck' voor boekingen van /book, anders 'kennismaking' (handmatige uitnodigingen). */
function soortOf(ev) {
  return /fitcheck/i.test(ev.subject) ? 'fitcheck' : 'kennismaking';
}
function duurOf(ev) {
  const m = Math.round((ev.endUtc - ev.startUtc) / 60000);
  return (m > 0 && m < 600 ? m : 30) + ' minuten';
}

function joinRow(ev) {
  return ev.joinUrl
    ? ['Deelnemen', { raw: `<a href="${M.escAttr(ev.joinUrl)}" style="color:${M.C.accent2};text-decoration:none;font-weight:700;">Deelnemen via Microsoft Teams</a>` }]
    : ['Format', 'Online via Microsoft Teams · de link staat in je agenda-uitnodiging'];
}

/* Bedrijfsnaam uit het onderwerp, alleen om de vragenlijst te vinden:
   "Kennismaking Link2Leads x Bedrijf", "Fitcheck Bedrijf & Link2Leads",
   "Fitcheck Link2Leads x Bedrijf". */
function bedrijfUitOnderwerp(subject) {
  const s = String(subject || '');
  let m = s.match(/\sx\s+(.+)$/i);
  if (m) return m[1].trim();
  m = s.match(/^(?:fitcheck|kennismaking|gesprek|call)\s+(.+?)\s*(?:&|x|\+|en|met)\s*link2leads/i);
  if (m) return m[1].trim();
  return '';
}

/* Is de vragenlijst binnen? Eerst de categorie op de afspraak; anders kijken
   in Supabase (ook ingevuld voordat de uitnodiging bestond, ander adres van
   hetzelfde bedrijf). Gevonden: categorie alsnog op de afspraak zetten. */
async function checkVragenlijst(ev) {
  if (ev.categories.includes(CAT_VL)) return;
  const ours = new Set(
    [process.env.MS_CALENDAR_USER].concat((process.env.MS_EXTRA_ATTENDEES || '').split(','))
      .map(s => String(s || '').trim().toLowerCase()).filter(Boolean)
  );
  const emails = ev.attendees.map(a => a.email).filter(e => e && !ours.has(e.toLowerCase()) && !/@link2leads\.(nl|co)$/i.test(e));
  try {
    if (await VL.binnen(emails, bedrijfUitOnderwerp(ev.subject))) {
      ev.categories.push(CAT_VL);
      try { await graph.addCategory(ev.id, CAT_VL); } catch (e) { console.error('Categorie vragenlijst:', e.message); }
    }
  } catch (e) {
    console.error('Vragenlijst nakijken:', e.message);
  }
}

async function sendDag(t, ev, p, from, notify) {
  const datum = nlDate(ev.startUtc), tijd = nlTime(ev.startUtc), g = soortOf(ev), duur = duurOf(ev);
  const firstName = p.naam.split(' ')[0];
  const vlBinnen = ev.categories.includes(CAT_VL);
  const kUrl = M.klantUrl({ name: p.naam, email: p.email, company: p.company });

  // Klant
  await t.sendMail({
    from, to: p.email,
    subject: `Morgen om ${tijd}: je ${g} met Link2Leads${vlBinnen ? '' : ' · vragenlijst nog open'}`,
    text: [
      `Hi${firstName ? ' ' + firstName : ''},`,
      ``,
      `Morgen om ${tijd} (Nederlandse tijd) staat je ${g} met Link2Leads. ${duur} via Microsoft Teams.`,
      ev.joinUrl ? `Deelnemen: ${ev.joinUrl}` : `De deelnamelink staat in je agenda-uitnodiging.`,
      ``,
      vlBinnen
        ? `Je antwoorden op de vragenlijst hebben we ontvangen, dank je wel. Dan kunnen we morgen direct de diepte in.`
        : `Je vragenlijst hebben we nog niet binnen. Vul je hem voor morgen in, dan maken we vooraf een analyse van jouw markt en doelgroep en komen we morgen met een concreet plan. Zonder je antwoorden gaat een groot deel van het gesprek op aan uitvragen. Het zijn 13 korte vragen, ongeveer 6 minuten: ${kUrl}`,
      ``,
      `Beslis je dit samen met iemand? Stuur de uitnodiging gerust door.`,
      ``,
      `Komt het toch niet uit? Antwoord op deze mail, dan prikken we een ander moment.`,
      ``,
      `Bedankt en tot morgen.`,
      `${M.SIGNER} · Link2Leads`,
      `${M.SITE}`,
      ``,
      p.ref ? `Ref ${p.ref}` : ''
    ].filter(l => l !== null).join('\n'),
    html: M.shell({
      title: `Morgen: je ${g}`,
      badge: 'Herinnering',
      footerNote: `Je ontvangt deze mail omdat je een ${g} met Link2Leads hebt gepland.`,
      preheader: `Morgen ${datum.toLowerCase()} om ${tijd} · ${duur} via Microsoft Teams`,
      ref: p.ref,
      body: [
        M.h1(`Morgen om ${esc(tijd)}: je ${g}${firstName ? ', ' + esc(firstName) : ''}`),
        vlBinnen
          ? M.p(`Een korte herinnering. Morgen staat je ${g} met Link2Leads. Je antwoorden op de vragenlijst hebben we ontvangen, dank je wel. Beslis je dit samen met iemand? Stuur de uitnodiging gerust door. Komt het toch niet uit? Antwoord op deze mail, dan prikken we een ander moment.`, { gap: 24 })
          : M.p(`Een korte herinnering: morgen staat je ${g} met Link2Leads. Eén ding nog vooraf.`, { gap: 24 }),
        vlBinnen ? '' : M.prepBlock('', 'reminder', g, { name: p.naam, email: p.email, company: p.company }),
        vlBinnen ? '' : M.spacer(),
        M.detailTable([
          ['Datum', datum],
          ['Tijd', `${tijd} (Nederlandse tijd)`],
          ['Duur', duur],
          joinRow(ev)
        ]),
        M.spacer(),
        vlBinnen ? '' : M.p(`Beslis je dit samen met iemand? Stuur de uitnodiging gerust door. Komt het toch niet uit? Antwoord op deze mail, dan prikken we een ander moment.`, { gap: 24 }),
        M.signoff('', { tot: 'morgen' })
      ].join('')
    })
  });

  // Intern
  await t.sendMail({
    from, to: notify, replyTo: p.email || undefined,
    subject: `Morgen ${tijd}: ${g} met ${p.name}${p.company ? ' (' + p.company + ')' : ''}${vlBinnen ? '' : ' · vragenlijst nog niet binnen'}`,
    html: M.shell({
      title: `Morgen: ${g}`,
      badge: 'Intern · herinnering',
      preheader: `${p.name} · ${datum} om ${tijd}`,
      ref: p.ref,
      body: [
        M.h1(`Morgen om ${esc(tijd)}: ${g} met ${esc(p.name)}`),
        M.p(vlBinnen
          ? `De klant heeft de herinnering gekregen. De vragenlijst is binnen.`
          : `De klant heeft de herinnering gekregen, met bovenaan de vraag om de vragenlijst in te vullen. Volgens de agenda is die nog niet binnen (ander e-mailadres gebruikt? Check dan de inbox).`, { gap: 24 }),
        M.detailTable([
          ['Vragenlijst', vlBinnen ? 'Binnen' : 'Nog niet binnen'],
          ['Naam', p.name],
          ['E-mail', p.email ? { raw: `<a href="mailto:${M.escAttr(p.email)}" style="color:${M.C.accent2};">${esc(p.email)}</a>` } : ''],
          ['Bedrijf', p.company],
          ['Telefoon', p.phone],
          ['Datum', datum],
          ['Tijd', `${tijd} (Nederlandse tijd) · ${duur}`],
          ev.joinUrl ? ['Teams', { raw: `<a href="${M.escAttr(ev.joinUrl)}" style="color:${M.C.accent2};">Deelnemen</a>` }] : null,
          ev.webLink ? ['Agenda', { raw: `<a href="${M.escAttr(ev.webLink)}" style="color:${M.C.accent2};">Open in Outlook</a>` }] : null
        ])
      ].join('')
    })
  });
}

async function sendUur(t, ev, p, from, notify) {
  const datum = nlDate(ev.startUtc), tijd = nlTime(ev.startUtc), g = soortOf(ev), duur = duurOf(ev);
  const firstName = p.naam.split(' ')[0];
  const vlBinnen = ev.categories.includes(CAT_VL);

  // Klant
  await t.sendMail({
    from, to: p.email,
    subject: `Over een uur: je ${g} met Link2Leads (${tijd})${vlBinnen ? '' : ' · vragenlijst nog open'}`,
    text: [
      `Hi${firstName ? ' ' + firstName : ''},`,
      ``,
      `Over een uur, om ${tijd} (Nederlandse tijd), begint je ${g} met Link2Leads. ${duur} via Microsoft Teams.`,
      ev.joinUrl ? `Deelnemen: ${ev.joinUrl}` : `De deelnamelink staat in je agenda-uitnodiging.`,
      ``,
      vlBinnen ? null : `Je vragenlijst hebben we nog niet binnen. Vul je hem nu nog in, dan kijken we straks meteen naar een plan voor jou in plaats van eerst alles uit te vragen. 13 korte vragen, ongeveer 6 minuten: ${M.klantUrl({ name: p.naam, email: p.email, company: p.company })}`,
      vlBinnen ? null : ``,
      `Tot zo.`,
      `${M.SIGNER} · Link2Leads`,
      `${M.SITE}`,
      ``,
      p.ref ? `Ref ${p.ref}` : ''
    ].filter(l => l !== null).join('\n'),
    html: M.shell({
      title: `Over een uur: je ${g}`,
      badge: 'Herinnering',
      footerNote: `Je ontvangt deze mail omdat je een ${g} met Link2Leads hebt gepland.`,
      preheader: `Vandaag om ${tijd} · ${duur} via Microsoft Teams`,
      ref: p.ref,
      body: [
        M.h1(`Over een uur: je ${g}${firstName ? ', ' + esc(firstName) : ''}`),
        M.p(`Om ${esc(tijd)} begint je ${g} met Link2Leads. Je kunt hieronder direct deelnemen.`, { gap: 24 }),
        vlBinnen ? '' : M.prepBlock('', 'reminder-uur', g, { name: p.naam, email: p.email, company: p.company }),
        vlBinnen ? '' : M.spacer(),
        M.detailTable([
          ['Datum', datum],
          ['Tijd', `${tijd} (Nederlandse tijd)`],
          ['Duur', duur],
          joinRow(ev)
        ]),
        M.spacer(),
        ev.joinUrl ? M.button(ev.joinUrl, 'Deelnemen via Microsoft Teams') : '',
        ev.joinUrl ? M.spacer() : '',
        M.signoff('', { lead: 'Tot zo.' })
      ].join('')
    })
  });

  // Intern
  await t.sendMail({
    from, to: notify, replyTo: p.email || undefined,
    subject: `Over een uur (${tijd}): ${g} met ${p.name}${p.company ? ' (' + p.company + ')' : ''}`,
    html: M.shell({
      title: `Over een uur: ${g}`,
      badge: 'Intern · herinnering',
      preheader: `${p.name} · vandaag om ${tijd}`,
      ref: p.ref,
      body: [
        M.h1(`Over een uur: ${g} met ${esc(p.name)}`),
        M.p(`Om ${esc(tijd)}. De klant heeft dezelfde herinnering gekregen.`, { gap: 24 }),
        M.detailTable([
          ['Vragenlijst', vlBinnen ? 'Binnen' : 'Nog niet binnen'],
          ['Naam', p.name],
          ['E-mail', p.email ? { raw: `<a href="mailto:${M.escAttr(p.email)}" style="color:${M.C.accent2};">${esc(p.email)}</a>` } : ''],
          ['Bedrijf', p.company],
          ['Telefoon', p.phone],
          ['Tijd', `${tijd} (Nederlandse tijd) · ${duur}`],
          ev.joinUrl ? ['Teams', { raw: `<a href="${M.escAttr(ev.joinUrl)}" style="color:${M.C.accent2};">Deelnemen</a>` }] : null,
          ev.webLink ? ['Agenda', { raw: `<a href="${M.escAttr(ev.webLink)}" style="color:${M.C.accent2};">Open in Outlook</a>` }] : null
        ])
      ].join('')
    })
  });
}

module.exports = async (req, res) => {
  if (!authorized(req)) return res.status(401).json({ ok: false, error: 'Geen of verkeerde sleutel' });
  if (!graph.configured()) return res.status(200).json({ ok: false, error: 'MS_* variabelen ontbreken, geen agenda' });

  const notify = process.env.NOTIFY_EMAIL || 'demi@link2leads.nl';
  const from = `"Link2Leads" <${process.env.MAIL_FROM || 'info@link2leads.nl'}>`;
  const t = transporter();
  const log = [];
  const taak = String((req.query && req.query.taak) || '').toLowerCase();
  const doeHerinneringen = taak !== 'transcriptie';
  const doeTranscriptie = taak !== 'herinneringen';

  try {
    const events = doeHerinneringen ? await graph.listUpcoming(26) : [];
    const now = Date.now();

    for (const ev of events) {
      if (/fit check with Link2Leads/i.test(String(ev.bodyPreview || ''))) continue; // internationale boeking (link2leads.co) heeft eigen herinneringen
      const minutes = (ev.startUtc.getTime() - now) / 60000;
      const p = prospectOf(ev);
      const wie = `${p.name || '?'} ${ev.startUtc.toISOString().slice(0, 16)}`;

      if (!p.email) { log.push(`overgeslagen (geen deelnemer): ${wie}`); continue; }

      const dagAl = ev.categories.includes(CAT_DAG), uurAl = ev.categories.includes(CAT_UUR);
      const dagNu = minutes > 20 * 60 && minutes <= 24 * 60 + 1 && !dagAl && !uurAl;
      const uurNu = !dagNu && minutes > 10 && minutes <= 60 + 1 && !uurAl;
      if (dagNu || uurNu) await checkVragenlijst(ev);
      if (dagNu) {
        await sendDag(t, ev, p, from, notify);
        await graph.addCategory(ev.id, CAT_DAG);
        log.push(`dag-herinnering: ${wie}`);
      } else if (uurNu) {
        await sendUur(t, ev, p, from, notify);
        await graph.addCategory(ev.id, CAT_UUR);
        log.push(`uur-herinnering: ${wie}`);
      }
    }

    // Elke Teams-vergadering die wij organiseren automatisch laten opnemen en
    // transcriberen. Een fout hier mag de herinneringen nooit tegenhouden.
    let transcriptie = [];
    if (doeTranscriptie) try {
      transcriptie = await graph.transcribeUpcoming(7);
    } catch (err) {
      transcriptie = ['mislukt: ' + err.message];
      console.error('Transcriptie:', err.message);
    }

    // Kleuren in Demi's agenda op basis van de emoji (zie api/_kleuren.js).
    // Een fout hier mag de herinneringen nooit tegenhouden.
    let kleuren = null;
    try {
      kleuren = await kleurAgenda(graph.GRAPH, graph.token);
    } catch (err) {
      kleuren = 'mislukt: ' + err.message;
      console.error('Kleuren:', err.message);
    }

    return res.status(200).json({ ok: true, gecontroleerd: events.length, verstuurd: log, transcriptie, kleuren });
  } catch (err) {
    console.error('remind.js', err);
    return res.status(500).json({ ok: false, error: err.message, verstuurd: log });
  }
};
