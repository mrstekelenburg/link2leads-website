/* /lead (api/lead): "Was dit een goede lead?"

   Een klant krijgt een paar werkdagen na een doorgestuurde reactie een korte mail
   met vier antwoorden. Elk antwoord is een link naar deze pagina:
   link2leads.nl/lead?t=[code]&u=[antwoord]. De klant bevestigt hier met één knop;
   pas dan leggen we het antwoord vast. Dat bevestigen is bewust: mailprogramma's
   openen links soms zelf om ze te controleren, en dat mag niet als antwoord tellen.

   Opslag: Supabase (project Link2Leads Master), tabel lead_feedback. De tabel is
   dicht (RLS); deze functie roept alleen lead_feedback_info en lead_feedback_tik
   aan, die eerst de code controleren. Er gaat vanaf hier nooit een mail uit.
   Aangemaakt 22-12-2026. */

const { rpc } = require('./_vragenlijst');

const ANTWOORD = {
  afspraak: 'Afspraak of offerte',
  gesprek: 'In gesprek',
  niet_bereikt: 'Niet bereikt',
  past_niet: 'Past niet bij ons'
};

function esc(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function tokenOk(t) { return typeof t === 'string' && /^[0-9a-f]{36}$/.test(t); }

function pagina(inhoud) {
  return `<!doctype html>
<html lang="nl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>Goede lead? | Link2Leads</title>
<link rel="icon" type="image/png" sizes="32x32" href="/favicon-32.png">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=DM+Sans:wght@400;500;600;700&display=swap" rel="stylesheet">
<style>
*{box-sizing:border-box}
body{margin:0;background:#08090C;color:#F0EFED;font-family:'DM Sans',system-ui,-apple-system,sans-serif;line-height:1.5}
main{max-width:460px;margin:0 auto;padding:56px 22px 40px}
.logo{display:inline-block;margin-bottom:40px;font-size:18px;font-weight:800;letter-spacing:-.4px;color:#F0EFED;text-decoration:none}
.logo i{font-style:normal;color:#2F6FED}
h1{font-size:25px;line-height:1.25;margin:0 0 10px;font-weight:700}
p{margin:0 0 18px;color:#A3A9B4;font-size:16px}
.keuze{display:block;width:100%;padding:16px 18px;margin:0 0 10px;border-radius:12px;border:1px solid #232733;background:#11131A;color:#F0EFED;font:600 16px 'DM Sans',system-ui,sans-serif;text-align:left;text-decoration:none;cursor:pointer}
.keuze:hover{border-color:#2F6FED}
.keuze.aan{border-color:#2F6FED;background:#0F1523}
.knop{display:block;width:100%;padding:17px 18px;margin:18px 0 0;border:0;border-radius:12px;background:#2F6FED;color:#fff;font:700 17px 'DM Sans',system-ui,sans-serif;cursor:pointer}
textarea{width:100%;min-height:96px;padding:14px;margin:6px 0 0;border-radius:12px;border:1px solid #232733;background:#11131A;color:#F0EFED;font:400 16px 'DM Sans',system-ui,sans-serif;resize:vertical}
label{display:block;margin-top:16px;color:#A3A9B4;font-size:15px}
.klein{font-size:14px;color:#8A919E;margin-top:26px}
.klein a{color:#7EB3FF}
</style>
</head>
<body><main>
<a class="logo" href="https://www.link2leads.nl">Link<i>2</i>Leads</a>
${inhoud}
</main></body></html>`;
}

function wie(info) {
  const naam = esc(info.naam || 'deze lead');
  return info.bedrijf ? `${naam} van ${esc(info.bedrijf)}` : naam;
}

function keuzes(t, gekozen) {
  return Object.keys(ANTWOORD).map(u =>
    `<a class="keuze${u === gekozen ? ' aan' : ''}" href="/lead?t=${t}&amp;u=${u}">${ANTWOORD[u]}</a>`).join('');
}

function onbekend(res) {
  return res.status(404).send(pagina(`<h1>Deze link werkt niet meer</h1><p>Mail ons gerust even, dan zetten we het voor je recht.</p>`));
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');

  try {
    if (req.method === 'GET') {
      const t = String((req.query && req.query.t) || '');
      const u = String((req.query && req.query.u) || '');
      if (!tokenOk(t)) return onbekend(res);
      const info = await rpc('lead_feedback_info', { p_token: t });
      if (!info) return onbekend(res);

      // Zonder (geldig) antwoord in de link: de vier antwoorden om uit te kiezen.
      if (!ANTWOORD[u]) {
        return res.status(200).send(pagina(
          `<h1>Was ${wie(info)} een goede lead?</h1>
           <p>Zo richten wij je campagne op het soort organisaties waar jij het meeste uit haalt.</p>
           ${keuzes(t, info.uitkomst)}`));
      }

      const extra = u === 'past_niet'
        ? `<label for="toel">Wat paste er niet? Hoeft niet, helpt wel.</label>
           <textarea id="toel" name="toelichting" maxlength="1000"></textarea>`
        : '';
      return res.status(200).send(pagina(
        `<h1>Was ${wie(info)} een goede lead?</h1>
         <p>Je koos: <strong style="color:#F0EFED">${ANTWOORD[u]}</strong></p>
         <form method="post" action="/lead">
           <input type="hidden" name="t" value="${t}">
           <input type="hidden" name="u" value="${u}">
           ${extra}
           <button class="knop" type="submit">Klopt, opslaan</button>
         </form>
         <p class="klein">Toch iets anders? <a href="/lead?t=${t}">Kies opnieuw</a></p>`));
    }

    if (req.method === 'POST') {
      let b = req.body || {};
      if (typeof b === 'string') {
        try { b = JSON.parse(b); } catch (e) { b = Object.fromEntries(new URLSearchParams(b)); }
      }
      const t = String(b.t || '');
      const u = String(b.u || '');
      if (!tokenOk(t) || !ANTWOORD[u]) return onbekend(res);
      const klaar = await rpc('lead_feedback_tik', {
        p_token: t, p_uitkomst: u, p_toelichting: b.toelichting ? String(b.toelichting).slice(0, 1000) : null
      });
      if (!klaar) return onbekend(res);
      return res.status(200).send(pagina(
        `<h1>Genoteerd, dank je</h1>
         <p>${wie(klaar)}: <strong style="color:#F0EFED">${ANTWOORD[u]}</strong>.</p>
         <p>We nemen dit mee in op wie we je campagne richten.</p>
         <p class="klein">Verkeerd getikt? <a href="/lead?t=${t}">Pas het aan</a></p>`));
    }

    res.setHeader('Allow', 'GET, POST');
    return res.status(405).send(pagina(`<h1>Deze link werkt niet meer</h1>`));
  } catch (e) {
    console.error('Leadfeedback:', e.message);
    return res.status(500).send(pagina(
      `<h1>Er ging iets mis</h1><p>Je antwoord is niet opgeslagen. Probeer het over een minuut opnieuw via de link in de mail.</p>`));
  }
};
