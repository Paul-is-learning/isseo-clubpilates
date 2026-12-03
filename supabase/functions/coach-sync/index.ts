// ═══════════════════════════════════════════════════════════════════════════
// Edge Function — coach-sync (v2 : invitations nominatives)
// ═══════════════════════════════════════════════════════════════════════════
// Stockage central des prospects du CP Sales Coach, SANS compte Supabase pour
// les salariés. Deux niveaux d'accès :
//  - COACH_CODE (secret)      → rôle "admin" (Paul) : tout + gestion équipe
//  - code d'invitation perso  → rôle "rep" : prospects uniquement
// Les invitations vivent dans la ligne `_coach_access` de `studios`, les
// prospects dans `_coach_prospects`. Rien d'autre n'est accessible par ce
// chemin — jamais de JWT, donc jamais d'accès au reste de la table.
//
// Body: { code, action, ... }
//  - ping                     : valide le code → { ok, role, rep }
//  - pull | push | delete     : prospects (admin + rep)
//  - team_list                : admin — liste des invitations (avec codes)
//  - team_add { nom }         : admin — crée une invitation, code généré
//  - team_toggle { id, actif }: admin — suspend / réactive
//  - team_del { id }          : admin — supprime l'invitation
//
// Déployée avec --no-verify-jwt. Secret : COACH_CODE (= code maître admin).
// ═══════════════════════════════════════════════════════════════════════════

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { RateLimited, refreshSummary, summaryOn } from "../_shared/summary.ts";
import { getRow, putRow, rateLimit, readProspectsRow, revStr, safeEq, writeProspectsRow } from "../_shared/store.ts";
import { boostJournal } from "../_shared/boostlog.ts";
import { ROW_PUSH, rappelPush, sendPush } from "../_shared/push.ts";
import { BUCKET, Contrat, PACK_LBL, SITE, b64, bicOk, buildPdf, decrypt, encrypt, fileName, ibanOk, ipHash, mailEnvoi, mailSigne, newToken, rowId, sendMail, skey, studioMail } from "../_shared/contrat.ts";
import { AIRCALL_STUDIO, aircallGet, aircallHeaders, aircallPost, callTs, matchAircallUser, telKey, transcriptText } from "../_shared/aircall.ts";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};
const ROW_PROSPECTS = "_coach_prospects";
const ROW_ACCESS = "_coach_access";
const ROW_STATS = "_coach_stats";
const ROW_IC = "_ic_data";
const ROW_TRAIN = "_training";
const ROW_AGENDA = "_coach_agenda"; // agenda d'équipe : RDV au studio et événements partagés
const MAX_AGENDA = 4000;
const MAX_IC = 8000;
const MAX_EVENTS = 20000;
const EV_TYPES = ["appel", "essai", "venu", "abo", "perdu"];
const DEFAULT_PRIMES: Record<string, number> = { "1": 10, "2": 25, "3": 50 };
const MAX_PROSPECTS = 5000;
const TRASH_MAX = 500; // fiches gardées dans la corbeille
const MAX_INVITES = 50;
// Champs maîtres venus de Fitness Boost (boost-sync) : jamais acceptés depuis un téléphone,
// toujours recopiés depuis la fiche serveur. Sur une fiche liée (bid), nom, tel et commercial
// appartiennent aussi à Boost.
const BOOST_FIELDS = ["bid", "bclub", "bst", "bupd", "email", "src", "bnotes", "bnok", "bclient", "cPhone", "cSms", "cEmail", "cWa", "brap", "bsync", "bset", "bentry", "bq", "bqs", "bqr", "bqe", "bmember", "bqi", "bqis", "bnew", "bnews", "temp", "btemp", "bauto", "bconv", "sum"];
// deno-lint-ignore no-explicit-any
function keepBoost(clean: any, ex: any) {
  if (!ex) return;
  for (const f of BOOST_FIELDS) if (f in ex) clean[f] = ex[f];
  if (ex.bid) { clean.nom = ex.nom; clean.tel = ex.tel; clean.rep = String(ex.rep || ""); }
  // Statut changé depuis l'outil : il n'est plus « posé par Boost »
  if (ex.bset && clean.statut !== ex.statut) clean.bset = false;
}
// Changement fait dans l'outil sur une fiche Boost (statut, rappel) : mis en file pour boost-push,
// qui l'écrira dans Boost (bq = à envoyer, bqs = signature du dernier envoi)
// deno-lint-ignore no-explicit-any
// Client en attente de signature (statut abo + attSig) : rien n'est envoyé à Boost tant que le contrat
// n'est pas signé ; à la levée de l'attente (signature en ligne ou contrat papier reçu), « client » part.
// deno-lint-ignore no-explicit-any
const sigWait = (x: any) => !!x && x.statut === "abo" && !!x.attSig && !(x.contrat && x.contrat.signe);
function markBq(next: any, ex: any, by: string): boolean {
  if (!ex?.bid) return false;
  if (sigWait(next)) return false;
  if (next.statut === ex.statut && sigWait(ex) === sigWait(next) && String(next.rappel || "") === String(ex.rappel || "") && String(next.rappelH || "") === String(ex.rappelH || "")) return false;
  next.bq = { statut: next.statut, rappel: String(next.rappel || ""), rappelH: String(next.rappelH || ""), at: new Date().toISOString(), by: String(by || "").slice(0, 60) };
  return true;
}
// Envoi immédiat vers Boost (sans attendre le passage de la minute) : boost-push est appelé
// en arrière-plan avec la clé du planificateur ; s'il échoue, le passage suivant s'en charge.
// deno-lint-ignore no-explicit-any
async function pushBoostNow(admin: any) {
  try {
    const { data } = await admin.from("coach_store").select("data").eq("id", "_boost_cron").maybeSingle();
    const key = String(data?.data?.key || "");
    if (!key) return;
    const job = fetch((Deno.env.get("SUPABASE_URL") || "") + "/functions/v1/boost-push?action=run", { method: "POST", headers: { "x-sync-key": key } }).then((r) => r.body?.cancel()).catch(() => {});
    // deno-lint-ignore no-explicit-any
    const rt = (globalThis as any).EdgeRuntime;
    if (rt?.waitUntil) rt.waitUntil(job); else await job;
  } catch (_e) { /* best effort */ }
}
// Refus d'appel noté dans Boost : le numéro ne quitte jamais le serveur
// deno-lint-ignore no-explicit-any
const outP = (p: any) => (p && p.cPhone === false ? { ...p, tel: "", noCall: true } : p);

// Modifie une fiche par son identifiant : écriture conditionnelle, rejouée si un autre écrit au même moment.
// `fn` rend false quand il n'y a rien à changer.
// deno-lint-ignore no-explicit-any
async function patchFiche(admin: any, pid: string, fn: (p: any) => boolean): Promise<void> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const row = await readProspectsRow(admin);
    // deno-lint-ignore no-explicit-any
    const list: any[] = Array.isArray(row.data?.prospects) ? row.data.prospects : [];
    const p = list.find((x) => x && x.id === pid);
    if (!p || !fn(p)) return;
    if (await writeProspectsRow(admin, row, { ...row.data, prospects: list })) return;
    await new Promise((r) => setTimeout(r, 120 + Math.floor(Math.random() * 200)));
  }
  console.warn("[patchFiche] conflit d'écriture persistant", pid);
}

function json(obj: unknown, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });
}
// Saisie tolérante au téléphone : casse, espaces, tiret oublié, O/0 et I/1 confondus
// (« n0ah 1234 » = « NOAH-1234 »). Appliqué aux deux côtés de chaque comparaison.
const norm = (s: unknown) =>
  String(s ?? "").toUpperCase().replace(/[\s-]/g, "").replace(/0/g, "O").replace(/1/g, "I");

// Codes d'invitation : PRÉNOM-XXXX-XXXX, tirage cryptographique, alphabet sans
// caractères ambigus (ni 0/O ni 1/I/L) · ~8·10¹¹ combinaisons par prénom.
const CODE_ABC = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
function randChunk(n: number) {
  const b = crypto.getRandomValues(new Uint8Array(n));
  return Array.from(b, (x) => CODE_ABC[x % CODE_ABC.length]).join("");
}
function genCode(nom: string, taken: (c: string) => boolean): string {
  const base = String(nom || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^A-Za-z]/g, "").toUpperCase().slice(0, 8) || "CP";
  for (let t = 0; t < 20; t++) {
    const c = base + "-" + randChunk(4) + "-" + randChunk(4);
    if (!taken(c)) return c;
  }
  return "";
}
const ROW_OTP = "_coach_otp";
const OTP_TTL_MS = 10 * 60 * 1000, OTP_TRIES = 5, MAX_DEVICES = 4, DEVICE_TTL_MS = 30 * 24 * 3600 * 1000;
const sha = async (t: string) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t)))).map((b) => b.toString(16).padStart(2, "0")).join("");
const maskEmail = (e: string) => { const [u, d] = e.split("@"); return (u || "").slice(0, 2) + "•••@" + (d || ""); };
async function sendOtpMail(to: string, nom: string, c: string): Promise<boolean> {
  const key = Deno.env.get("RESEND_API_KEY");
  if (!key) return false;
  const first = nom.split(" ")[0] || "";
  const html = `<div style="font-family:Arial,sans-serif;max-width:420px;margin:auto;padding:24px;color:#1F2A44">
    <p>Bonjour ${first.replace(/[<>&"]/g, "")},</p><p>Votre code de connexion au <b>CP Sales Coach</b> :</p>
    <p style="font-size:30px;font-weight:700;letter-spacing:6px;text-align:center;margin:22px 0">${c}</p>
    <p style="font-size:13px;color:#6B7590">Valable 10 minutes. Si vous n'êtes pas à l'origine de cette connexion, prévenez votre responsable.</p></div>`;
  try {
    const r = await fetch("https://api.resend.com/emails", { method: "POST", headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
      body: JSON.stringify({ from: "CP Sales Coach <noreply@isseo-dev.com>", to: [to], subject: "Code de connexion · " + c, html, text: "Votre code de connexion au CP Sales Coach : " + c + " (valable 10 minutes)." }) });
    await r.body?.cancel(); return r.ok;
  } catch { return false; }
}
const DENIED = "Code invalide, ou déjà utilisé sur un autre appareil · voir le responsable";

// ── Page Intro Class d'isseo : gérant connecté (jeton Supabase), jamais de code ──
// Renvoie le planning IC, le journal des ventes et l'équipe SANS les codes ni
// les appareils. Le barème ne s'écrit qu'avec un profil isseo administrateur.
// deno-lint-ignore no-explicit-any
async function isseoIC(admin: any, req: Request, body: any, action: string) {
  const jwt = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  const { data: u } = await admin.auth.getUser(jwt);
  const uid = u?.user?.id;
  if (!uid) return json({ error: "Session isseo requise" }, 401);
  const { data: prof } = await admin.from("profiles").select("role").eq("id", uid).maybeSingle();
  if (!prof) return json({ error: "Accès refusé" }, 403);
  const ic = await getRow(admin, ROW_IC);
  if (action === "isseo_ic_bareme") {
    if (prof.role !== "admin") return json({ error: "Réservé aux administrateurs" }, 403);
    const b = body.bareme || {};
    const clean = {
      id: "bar_" + Date.now(),
      effet: String(b.effet || new Date().toISOString().slice(0, 10)).slice(0, 10),
      coach: Math.max(0, Math.min(1000, Number(b.coach) || 0)),
      p1: Math.max(0, Math.min(1000, Number(b.p1) || 0)),
      p2: Math.max(0, Math.min(1000, Number(b.p2) || 0)),
      p3: Math.max(0, Math.min(1000, Number(b.p3) || 0)),
    };
    // deno-lint-ignore no-explicit-any
    ic.baremes = [...(ic.baremes || []), clean].sort((a: any, b2: any) => (a.effet < b2.effet ? -1 : 1));
    await putRow(admin, ROW_IC, ic);
  }
  const st = await getRow(admin, ROW_STATS);
  const acc = await getRow(admin, ROW_ACCESS);
  // deno-lint-ignore no-explicit-any
  const invites = ((acc.invites as any[]) || []).map((i) => ({
    nom: String(i?.nom || ""), studio: String(i?.studio || ""), actif: i?.actif !== false, nocom: i?.nocom === true, coach: i?.coach === true,
  }));
  return json({ ok: true, slots: ic.slots || [], sessions: ic.sessions || [], baremes: ic.baremes || [], events: st.events || [], invites });
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    const body = await req.json();
    const { code, action } = body;

    const COACH_CODE = Deno.env.get("COACH_CODE");
    if (!COACH_CODE) return json({ error: "COACH_CODE non configuré" }, 500);

    const admin = createClient(
      Deno.env.get("SUPABASE_URL") ?? "",
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? ""
    );

    if (action === "isseo_ic" || action === "isseo_ic_bareme") return await isseoIC(admin, req, body, action);

    // ── Planificateur (toutes les 5 min) : alertes « rappel dans 10 min » · clé du planificateur, jamais un code ──
    if (action === "rappel_push") {
      const given = req.headers.get("x-sync-key") || "";
      const { data: cron } = await admin.from("coach_store").select("data").eq("id", "_boost_cron").maybeSingle();
      const cronKey = String(cron?.data?.key || "");
      if (!(cronKey.length >= 32 && safeEq(given, cronKey))) return json({ error: "Clé invalide" }, 401);
      const store = (await readProspectsRow(admin)).data;
      return json({ ok: true, ...(await rappelPush(admin, Array.isArray(store?.prospects) ? store.prospects : [])) });
    }

    // ── Page de signature (client, sans code) : lecture du contrat par son jeton, puis signature ──
    if (action === "contrat_get" || action === "contrat_sign") {
      const tok = String(body.t || "");
      if (!/^[0-9a-f]{32}$/.test(tok)) return json({ error: "Lien invalide" }, 404);
      const c = (await getRow(admin, rowId(tok))) as Contrat;
      if (!c || !c.token) return json({ error: "Lien invalide ou expiré" }, 404);
      const pub = { nom: c.nom, studio: c.studio, tel: c.tel, email: c.email, naiss: c.naiss, adr: c.adr, pack: PACK_LBL[c.pack] || "", montant: c.montant, date: c.date, status: c.status, signedAt: c.signedAt || "" };
      if (action === "contrat_get") {
        // Accusé de réception : première ouverture du lien par le client, notée sur le contrat et sur la fiche
        if (c.status === "envoye" && !c.openedAt) {
          const vu = new Date().toISOString();
          try {
            await putRow(admin, rowId(tok), { ...c, openedAt: vu });
            // Fiche sans trace du contrat (copie écrasée par un autre appareil) : on la rétablit au passage
            await patchFiche(admin, c.pid, (p) => {
              if ((p.contrat && p.contrat.signe) || (p.contrat && p.contrat.tok === tok && p.contrat.vu)) return false;
              p.contrat = { ...(p.contrat && p.contrat.tok === tok ? p.contrat : {}), at: c.at, by: c.by, to: c.email, tok, vu }; p.maj = vu; return true;
            });
          } catch (e) { console.warn("[contrat_get] vu", e); }
        }
        return json({ ok: true, contrat: pub });
      }
      if (c.status === "signe") return json({ error: "Ce contrat est déjà signé" }, 409);
      // Le client complète lui-même son identité sur la page de signature
      const nomIn = String(body.nom || "").trim().slice(0, 80), naissIn = String(body.naiss || ""), adrIn = String(body.adr || "").trim().slice(0, 120), telIn = String(body.tel || "").trim().slice(0, 30);
      if (nomIn.length < 3) return json({ error: "Nom et prénom requis" }, 400);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(naissIn)) return json({ error: "Date de naissance requise" }, 400);
      if (adrIn.length < 8) return json({ error: "Adresse complète requise" }, 400);
      if (telIn.replace(/\D/g, "").length < 9) return json({ error: "Téléphone requis" }, 400);
      c.nom = nomIn; c.naiss = naissIn; c.adr = adrIn; c.tel = telIn;
      const mailIn = String(body.email || "").trim().slice(0, 120);
      if (!c.email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mailIn)) c.email = mailIn; // lien envoyé par SMS : le client donne son adresse
      const iban = ibanOk(String(body.iban || "")), bic = body.bic ? bicOk(String(body.bic)) : "";
      if (!iban) return json({ error: "IBAN invalide · vérifiez la saisie" }, 400);
      if (bic === null) return json({ error: "BIC invalide · 8 ou 11 caractères" }, 400);
      if (body.accept !== true) return json({ error: "Merci d'accepter les conditions générales de vente" }, 400);
      if (String(body.lu || "").trim().toLowerCase().replace(/\s+/g, " ") !== "lu et approuvé") return json({ error: "Écrivez « Lu et approuvé »" }, 400);
      const png = String(body.sig || "").replace(/^data:image\/png;base64,/, "");
      if (!png || png.length < 400 || png.length > 400_000 || !/^[A-Za-z0-9+/=]+$/.test(png)) return json({ error: "Signature manquante" }, 400);
      const at = new Date().toISOString(), ih = await ipHash(req);
      let pdf: Uint8Array;
      try { pdf = await buildPdf(c, { pngBase64: png, iban, bic: bic || "", at, ipHash: ih }); } catch (e) { console.warn("[contrat_sign] pdf", e); return json({ error: "Impossible de préparer le contrat signé" }, 502); }
      const path = skey(c.studio) + "/" + c.token + ".pdf";
      // Coffre privé des contrats signés (créé à la première signature ; aucune policy publique)
      try { await admin.storage.createBucket(BUCKET, { public: false, fileSizeLimit: 5 * 1024 * 1024, allowedMimeTypes: ["application/pdf"] }); } catch { /* existe déjà */ }
      const up = await admin.storage.from(BUCKET).upload(path, pdf, { contentType: "application/pdf", upsert: true });
      if (up.error) { console.warn("[contrat_sign] storage", up.error); return json({ error: "Enregistrement impossible" }, 502); }
      const signed: Contrat = { ...c, status: "signe", signedAt: at, file: path, ibanEnc: await encrypt(iban), ibanLast: iban.slice(-4), bic: bic || "", ipHash: ih };
      await putRow(admin, rowId(tok), signed);
      // La fiche du client garde la trace (visible dans l'assistant au prochain rafraîchissement)
      try {
        // deno-lint-ignore no-explicit-any
        let sale: any = null;
        await patchFiche(admin, c.pid, (p) => {
          const waiting = p.statut === "abo" && !!p.attSig;
          p.contrat = { ...(p.contrat || {}), tok, to: c.email, signe: at, file: path }; p.naiss = c.naiss; p.adr = c.adr; if (!p.tel) p.tel = c.tel; p.maj = at;
          delete p.attSig; // signature reçue : « Client en attente de signature » → « Client », automatiquement
          boostJournal(p, "email", at, "contrat signé en ligne");
          // La vente n'était pas encore comptée (elle attendait la signature) : elle l'est maintenant, datée de la signature
          sale = waiting ? { k: String(p.id) + ":abo", type: "abo", rep: String(p.vendeur || p.rep || "").slice(0, 60), nom: String(p.nom || "").slice(0, 80), pack: String(p.pack || "").slice(0, 2), v2: String(p.v2 || "").slice(0, 60), fullCom: p.fullCom === true, icId: String(p.icId || "").slice(0, 60), studio: String(p.studio || "").slice(0, 60), dur: 0, ts: at } : null;
          // … et Boost reçoit « client » (fiche liée seulement)
          if (waiting && p.bid) p.bq = { statut: "abo", rappel: "", rappelH: "", at, by: "signature" };
          return true;
        });
        if (sale) {
          try {
            const acc = await getRow(admin, ROW_ACCESS);
            const primes: Record<string, number> = { ...DEFAULT_PRIMES, ...((acc?.primes as Record<string, number>) || {}) };
            const st = await getRow(admin, ROW_STATS);
            // deno-lint-ignore no-explicit-any
            const events: any[] = Array.isArray(st?.events) ? st.events : [];
            const ev = { ...sale, prime: Math.max(0, Math.min(1000, Number(primes[sale.pack]) || 0)) };
            const i = events.findIndex((e) => e && e.k === ev.k);
            if (i >= 0) events[i] = ev; else events.push(ev);
            await putRow(admin, ROW_STATS, { ...st, events });
          } catch (e) { console.warn("[contrat_sign] vente", e); }
          pushBoostNow(admin);
        }
      } catch (e) { console.warn("[contrat_sign] fiche", e); }
      const sm = studioMail(c.studio), m = mailSigne(signed);
      // Copie e-mail avec IBAN masqué (l'original complet reste dans le coffre, consultable depuis la fiche)
      let mailPdf = pdf;
      try { mailPdf = await buildPdf(c, { pngBase64: png, iban, bic: bic || "", at, ipHash: ih, mask: true }); } catch (e) { console.warn("[contrat_sign] pdf masqué", e); mailPdf = new Uint8Array(0); }
      // Sans e-mail client : l'exemplaire part au studio seulement (le contrat est de toute façon dans Joseph)
      const dest = c.email || sm;
      const r = mailPdf.length && dest ? await sendMail({ to: dest, cc: sm && sm !== dest ? [sm] : [], replyTo: sm || undefined, ...m, attachments: [{ filename: fileName(c.nom), base64: b64(mailPdf) }] }, c.studio) : { ok: false };
      return json({ ok: true, signedAt: at, mailed: r.ok && !!c.email });
    }

    // ── Limite d'essais : 8 échecs en 15 min depuis une même adresse → blocage 15 min ──
    const rl = await rateLimit(admin, req);
    if (rl.blocked) return json({ error: "Trop d'essais · réessayez dans 15 minutes" }, 429);

    // ── Résolution du code : maître ou invitation active ──
    const accRow = { data: await getRow(admin, ROW_ACCESS) };
    let invites: any[] = (accRow?.data?.invites as any[]) || [];
    let primes: Record<string, number> = { ...DEFAULT_PRIMES, ...((accRow?.data?.primes as Record<string, number>) || {}) };
    const saveInvites = () =>
      putRow(admin, ROW_ACCESS, { invites, primes, adminAvatar: accRow?.data?.adminAvatar ?? null });

    let role = "";
    let rep = "";
    let mgr = false;
    if (norm(code) && safeEq(norm(code), norm(COACH_CODE))) {
      role = "admin";
      mgr = true;
    } else {
      const inv = invites.find((i) => i && i.actif !== false && norm(i.code) === norm(code));
      if (inv) {
        // 1 code = 1 appareil : le premier appareil qui utilise le code le réclame ;
        // tout autre appareil est refusé (l'admin peut libérer via team_device_reset).
        // Identifiant d'appareil obligatoire (sinon le verrou se contournait en l'omettant),
        // et même réponse qu'un code faux : rien n'indique de l'extérieur qu'un code existe.
        const dev = String(body.device || "").slice(0, 80);
        if (!dev) { await rl.fail(); return json({ error: DENIED }, 401); }
        // Appareils de confiance : avec un email renseigné, le salarié se connecte de partout ;
        // tout nouvel appareil (ou inutilisé depuis 30 jours) est validé par un code reçu par email.
        // Sans email : règle historique « 1 code = 1 appareil ».
        const now = new Date().toISOString();
        let devs: any[] = Array.isArray(inv.devices) ? inv.devices : [];
        if (inv.device && !devs.some((d) => d.id === inv.device)) devs.push({ id: inv.device, at: inv.deviceAt || now, seen: now });
        devs = devs.filter((d) => Date.now() - Date.parse(d.seen || d.at || 0) < DEVICE_TTL_MS);
        const known = devs.find((d) => d.id === dev);
        const email = String(inv.email || "").trim();
        if (!known) {
          if (!email) {
            if (devs.length) { await rl.fail(); return json({ error: DENIED }, 401); }
            devs.push({ id: dev, at: now, seen: now });
          } else {
            const otpRow = await getRow(admin, ROW_OTP);
            const cur = otpRow[inv.id] || null;
            const sent = cur && cur.dev === dev && Date.parse(cur.exp) > Date.now() ? cur : null;
            const typed = String(body.otp || "").replace(/\D/g, "");
            if (typed) {
              if (!sent || sent.tries >= OTP_TRIES) { await rl.fail(); return json({ error: "Code expiré · demandez-en un nouveau", otp: true, to: maskEmail(email) }, 428); }
              if (!safeEq(await sha(typed + ":" + inv.id + ":" + dev), sent.h)) {
                sent.tries = (sent.tries || 0) + 1; otpRow[inv.id] = sent; await putRow(admin, ROW_OTP, otpRow); await rl.fail();
                return json({ error: "Code incorrect · " + Math.max(0, OTP_TRIES - sent.tries) + " essai(s) restant(s)", otp: true, to: maskEmail(email) }, 428);
              }
              delete otpRow[inv.id]; await putRow(admin, ROW_OTP, otpRow);
              devs.push({ id: dev, at: now, seen: now, ua: String(req.headers.get("user-agent") || "").slice(0, 120) });
              if (devs.length > MAX_DEVICES) devs = devs.sort((a, b) => String(b.seen).localeCompare(String(a.seen))).slice(0, MAX_DEVICES);
            } else {
              // Nouveau code au plus une fois par minute (renvoi demandé ou première tentative)
              const recent = cur && Date.now() - Date.parse(cur.at) < 60000;
              if (recent && cur.dev !== dev) { await rl.fail(); return json({ error: "Un code vient d'être envoyé · patientez une minute" }, 429); }
              if (!sent || body.resend === true && !recent) {
                const c = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, "0");
                otpRow[inv.id] = { h: await sha(c + ":" + inv.id + ":" + dev), dev, at: now, exp: new Date(Date.now() + OTP_TTL_MS).toISOString(), tries: 0 };
                await putRow(admin, ROW_OTP, otpRow);
                const okMail = await sendOtpMail(email, String(inv.nom || ""), c);
                if (!okMail) return json({ error: "Envoi de l'email impossible · réessayez dans un instant" }, 502);
              }
              return json({ error: "Code envoyé par email", otp: true, to: maskEmail(email) }, 428);
            }
          }
        } else known.seen = now;
        delete inv.device; delete inv.deviceAt;
        inv.devices = devs;
        if (!known) await saveInvites(); // sinon sauvegardé au « ping » (lastSeen)
        role = "rep";
        rep = String(inv.nom || "");
        mgr = inv.manager === true;
        if (action === "ping") { inv.lastSeen = new Date().toISOString(); await saveInvites(); }
      }
    }
    if (!role) { await rl.fail(); return json({ error: DENIED }, 401); }
    await rl.ok();

    let myAvatar = "";
    let myStudio = "";
    let myStudiosRaw: string[] = [];
    if (role === "admin") myAvatar = String(accRow?.data?.adminAvatar?.avatar || "");
    else {
      const inv = invites.find((i) => norm(i.code) === norm(code)); myAvatar = String(inv?.avatar || ""); myStudio = String(inv?.studio || "");
      myStudiosRaw = Array.isArray(inv?.studios) && inv.studios.length ? inv.studios.map(String) : (myStudio ? [myStudio] : []);
    }

    // ── Cloisonnement par studio ──
    // Code maître : tous les studios. Salarié / recruteur : uniquement le studio de son
    // invitation (lecture ET écriture). Invitation sans studio (héritage) : accès complet,
    // signalé dans Équipe pour être corrigé.
    const sk = (s: unknown) => String(s ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z]/g, "");
    const STUDIOS = ["La Garenne-Colombes", "Montpellier Lattes", "La Défense"];
    const canon = (s: unknown) => {
      const k = sk(s);
      if (!k) return "";
      return STUDIOS.find((x) => sk(x) === k) || (k.length >= 5 ? STUDIOS.find((x) => sk(x).includes(k) || k.includes(sk(x))) : "") || "";
    };
    if (myStudio && canon(myStudio)) myStudio = canon(myStudio);
    // Une invitation peut couvrir plusieurs studios (ex. Tom : Lattes + La Garenne-Colombes)
    const myStudios = [...new Set(myStudiosRaw.map((x) => canon(x) || x).filter((x) => sk(x)))];
    if (!myStudio && myStudios.length) myStudio = myStudios[0];
    const scoped = role !== "admin" && myStudios.length > 0;
    const inMine = (x: any) => !scoped || myStudios.some((st) => sk(x?.studio) === sk(st));
    // Studio d'un élément créé par un salarié : celui qu'il a choisi s'il y a accès, sinon son 1er studio
    const pickStudio = (want: unknown) => { const c = canon(want); return c && myStudios.some((st) => sk(st) === sk(c)) ? c : myStudio; };
    // Élément envoyé par un salarié cloisonné : toujours estampillé à SON studio (jamais refusé
    // en silence, sinon la fiche ou la vente serait perdue) ; modifier un élément existant d'un
    // autre studio reste interdit (garde « i >= 0 && !inMine(existant) » à chaque écriture).
    // existing = la version serveur de l'élément (si elle existe) : une copie sans studio ou mal
    // orthographiée n'efface jamais le studio déjà connu ; un élément neuf n'est jamais orphelin.
    const ownStudio = (x: any, existing?: any) => {
      if (scoped) { x.studio = inMine({ studio: canon(x?.studio) }) ? canon(x?.studio) : (existing && inMine(existing) ? String(existing.studio) : myStudio); return true; }
      x.studio = canon(x?.studio) || canon(existing?.studio) || String(existing?.studio || "") || STUDIOS[0];
      return true;
    };

    if (action === "ping") return json({ ok: true, role, rep, manager: mgr, primes, avatar: myAvatar, studio: myStudio, studios: myStudios, scoped });

    // ── Contrat d'inscription : envoi au client (lien de signature + PDF pré-rempli), fichier signé, IBAN (managers) ──
    // Aperçu du contrat (même rendu que l'envoi), sans enregistrement ni e-mail
    if (action === "contrat_preview") {
      const c: Contrat = {
        token: "apercu", pid: "", studio: canon(body.studio) || myStudio || "", nom: String(body.nom || "").trim().slice(0, 80), tel: String(body.tel || "").slice(0, 30), email: String(body.to || "").trim().slice(0, 120),
        naiss: String(body.naiss || "").slice(0, 10), adr: String(body.adr || "").slice(0, 120), pack: String(body.pack || ""), montant: String(body.montant || "").slice(0, 80),
        date: /^\d{4}-\d{2}-\d{2}$/.test(String(body.date || "")) ? String(body.date) : new Date().toISOString().slice(0, 10), by: rep, at: new Date().toISOString(), status: "envoye",
      };
      try { return json({ ok: true, pdf: b64(await buildPdf(c)) }); } catch (e) { console.warn("[contrat_preview]", e); return json({ error: "Impossible de préparer le PDF" }, 502); }
    }
    if (action === "contrat_send") {
      const to = String(body.to || "").trim(), nom = String(body.nom || "").trim().slice(0, 80);
      const studio = canon(body.studio) || myStudio || "", who = String(body.rep || rep || "").trim().slice(0, 40);
      // Mode lien (2 déc. 2026) : le contrat est créé sans e-mail, le commercial envoie le lien par SMS ;
      // l'e-mail du client est alors facultatif (demandé sur la page de signature s'il manque)
      const linkOnly = body.nomail === true;
      if ((!linkOnly || to) && (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to) || to.length > 120)) return json({ error: "Adresse e-mail du client invalide" }, 400);
      if (!nom) return json({ error: "Nom du client requis" }, 400);
      if (!PACK_LBL[String(body.pack || "")]) return json({ error: "Abonnement requis" }, 400);
      // Identité complète obligatoire : elle est imprimée sur le contrat
      if (!String(body.tel || "").trim()) return json({ error: "Téléphone requis" }, 400);
      if (!String(body.montant || "").trim()) return json({ error: "Montant mensuel requis" }, 400);
      const c: Contrat = {
        token: newToken(), pid: String(body.pid || "").slice(0, 60), studio, nom, tel: String(body.tel || "").slice(0, 30), email: to,
        naiss: String(body.naiss || "").slice(0, 10), adr: String(body.adr || "").slice(0, 120), pack: String(body.pack), montant: String(body.montant || "").slice(0, 80),
        date: /^\d{4}-\d{2}-\d{2}$/.test(String(body.date || "")) ? String(body.date) : new Date().toISOString().slice(0, 10),
        by: who, at: new Date().toISOString(), status: "envoye",
      };
      let pdf: Uint8Array;
      try { pdf = await buildPdf(c); } catch (e) { console.warn("[contrat_send] pdf", e); return json({ error: "Impossible de préparer le PDF" }, 502); }
      const m = mailEnvoi(c, who), sm = studioMail(studio);
      const r = linkOnly ? { ok: true, how: "lien" } : await sendMail({ to, cc: sm ? [sm] : [], replyTo: sm || undefined, ...m, attachments: [{ filename: fileName(nom), base64: b64(pdf) }] }, studio);
      if (!r.ok) return json({ error: (r as { err?: string }).err || "Envoi impossible" }, 502);
      await putRow(admin, rowId(c.token), c);
      // La fiche porte la trace de l'envoi côté serveur (pas seulement sur l'appareil qui a envoyé)
      try {
        await patchFiche(admin, c.pid, (p) => {
          if (p.contrat && p.contrat.signe) return false;
          p.contrat = { at: c.at, by: c.by, to: c.email, tok: c.token, pack: c.pack, offre: String(body.offre || "").slice(0, 10), montant: c.montant, date: c.date }; p.maj = c.at;
          boostJournal(p, linkOnly ? "sms" : "email", c.at, (linkOnly ? "lien du contrat d'inscription créé" : "contrat d'inscription envoyé") + (c.by ? " · " + String(c.by).split(/\s+/)[0] : ""));
          return true;
        });
      } catch (e) { console.warn("[contrat_send] fiche", e); }
      return json({ ok: true, token: c.token, how: r.how, link: SITE + "signer.html?t=" + c.token });
    }
    if (action === "contrat_file" || action === "contrat_iban") {
      const tok = String(body.token || "");
      if (!/^[0-9a-f]{32}$/.test(tok)) return json({ error: "Contrat introuvable" }, 404);
      const c = (await getRow(admin, rowId(tok))) as Contrat;
      if (!c || !c.token || c.status !== "signe") return json({ error: "Contrat pas encore signé" }, 404);
      if (scoped && !inMine({ studio: c.studio })) return json({ error: "Accès refusé" }, 403);
      if (action === "contrat_iban") {
        if (role !== "admin" && !mgr) return json({ error: "Réservé aux managers" }, 403);
        return json({ ok: true, iban: await decrypt(c.ibanEnc || ""), bic: c.bic || "", nom: c.nom, signedAt: c.signedAt });
      }
      const { data: su, error } = await admin.storage.from(BUCKET).createSignedUrl(c.file || "", 300);
      if (error || !su?.signedUrl) return json({ error: "Fichier indisponible" }, 502);
      const { data: sd } = await admin.storage.from(BUCKET).createSignedUrl(c.file || "", 300, { download: fileName(c.nom) });
      return json({ ok: true, url: su.signedUrl, dl: sd?.signedUrl || su.signedUrl, signedAt: c.signedAt });
    }

    // ── Avatars : chacun définit le sien, tout le monde voit ceux des autres ──
    if (action === "avatar_set") {
      const av = String(body.avatar || "");
      const okI = av.startsWith("I|") && av.length < 20 && /^[\w-]+$/.test(av.slice(2));
      if (av && !okI && !(av.startsWith("E|") && av.length < 40) && !(av.startsWith("P|data:image/") && av.length <= 14000))
        return json({ error: "Avatar invalide" }, 400);
      if (role === "admin") {
        (accRow?.data || {});
        const adminAvatar = av ? { nom: String(body.nom || "").slice(0, 60), avatar: av } : null;
        await putRow(admin, ROW_ACCESS, { invites, primes, adminAvatar });
      } else {
        const inv = invites.find((i) => norm(i.code) === norm(code));
        if (inv) { inv.avatar = av; await saveInvites(); }
      }
      return json({ ok: true });
    }

    if (action === "avatars") {
      const map: Record<string, string> = {};
      const putKey = (nom: unknown, avatar: string) => {
        const first = String(nom || "").trim().split(" ")[0].toLowerCase();
        if (!first || !avatar) return;
        map[first] = avatar;
        const plain = first.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
        if (plain && plain !== first) map[plain] = avatar;
      };
      for (const i of invites) if (i.avatar) putKey(i.nom, String(i.avatar));
      const aa = accRow?.data?.adminAvatar;
      if (aa && aa.avatar) putKey(aa.nom, String(aa.avatar));
      return json({ ok: true, avatars: map });
    }

    // ── Journal de performance (immuable : les stats survivent aux fiches) ──
    // ── Intro Class : _ic_data = { slots, sessions, baremes } ──
    if (action === "ic_pull" || action === "ic_push" || action === "ic_del" || action === "ic_bareme_set") {
      const icRow = { data: await getRow(admin, ROW_IC) };
      const ic = icRow?.data || {};
      let slots: any[] = ic.slots || [];
      let sessions: any[] = ic.sessions || [];
      let baremes: any[] = ic.baremes || [];
      let coachs: any[] = ic.coachs || [];
      const saveIC = () =>
        putRow(admin, ROW_IC, { slots, sessions, baremes, coachs });

      const icOut = () => json({ ok: true, slots: slots.filter(inMine), sessions: sessions.filter(inMine), baremes, coachs: coachs.filter(inMine) });
      if (action === "ic_pull") return icOut();

      if (action === "ic_bareme_set") {
        if (role !== "admin" && !mgr) return json({ error: "Réservé aux managers" }, 403);
        const b = body.bareme || {};
        const clean = {
          id: "bar_" + Date.now(),
          effet: String(b.effet || new Date().toISOString().slice(0, 10)).slice(0, 10),
          coach: Math.max(0, Math.min(1000, Number(b.coach) || 0)),
          p1: Math.max(0, Math.min(1000, Number(b.p1) || 0)),
          p2: Math.max(0, Math.min(1000, Number(b.p2) || 0)),
          p3: Math.max(0, Math.min(1000, Number(b.p3) || 0)),
          pu: Math.max(0, Math.min(1000, Number(b.pu) || 0)), // pack 10 séances
        };
        baremes.push(clean);
        baremes.sort((a, b2) => (a.effet < b2.effet ? -1 : 1));
        await saveIC();
        return json({ ok: true, baremes });
      }

      if (action === "ic_push") {
        const inSlots: any[] = Array.isArray(body.slots) ? body.slots : [];
        const inSess: any[] = Array.isArray(body.sessions) ? body.sessions : [];
        for (const s of inSlots) {
          if (!s || !s.id) continue;
          const clean = { id: String(s.id).slice(0, 60), studio: String(s.studio || "").slice(0, 60),
            jour: Math.max(0, Math.min(6, Number(s.jour) || 0)), heure: String(s.heure || "").slice(0, 5),
            coach: String(s.coach || "").slice(0, 60), actif: s.actif !== false,
            maj: String(s.maj || new Date().toISOString()) };
          const i = slots.findIndex((x) => x.id === clean.id);
          if (i >= 0 && !inMine(slots[i])) continue;
          ownStudio(clean, i >= 0 ? slots[i] : null);
          if (i < 0) slots.push(clean); else if ((clean.maj || "") >= (slots[i].maj || "")) slots[i] = clean;
        }
        for (const s of inSess) {
          if (!s || !s.id) continue;
          const clean = { id: String(s.id).slice(0, 60), studio: String(s.studio || "").slice(0, 60),
            date: String(s.date || "").slice(0, 10), heure: String(s.heure || "").slice(0, 5),
            coach: String(s.coach || "").slice(0, 60),
            statut: ["prevue", "faite", "annulee"].includes(String(s.statut)) ? String(s.statut) : "prevue",
            booked: Math.max(0, Math.min(99, Number(s.booked) || 0)),
            show: Math.max(0, Math.min(99, Number(s.show) || 0)),
            // inscrits (fiches Mes prospects) pointés présents à l'issue du cours
            pres: (Array.isArray(s.pres) ? s.pres : []).slice(0, 60).map((x: any) => String(x || "").slice(0, 40)).filter(Boolean),
            // personnes signées saisies dans l'onglet : nom, pack (1, 2, 3 ou u = 10 séances), 1 ou 2 vendeurs
            signes: (Array.isArray(s.signes) ? s.signes : []).slice(0, 40).filter((x: any) => x && x.id && x.nom).map((x: any) => ({
              id: String(x.id).slice(0, 40), nom: String(x.nom).slice(0, 80), pid: String(x.pid || "").slice(0, 40),
              pack: ["1", "2", "3", "u"].includes(String(x.pack)) ? String(x.pack) : "",
              v: (Array.isArray(x.v) ? x.v : []).slice(0, 2).map((n: any) => String(n || "").slice(0, 40)).filter(Boolean),
              at: String(x.at || "").slice(0, 30), by: String(x.by || "").slice(0, 40) })),
            maj: String(s.maj || new Date().toISOString()) };
          const i = sessions.findIndex((x) => x.id === clean.id);
          if (i >= 0 && !inMine(sessions[i])) continue;
          ownStudio(clean, i >= 0 ? sessions[i] : null);
          if (i < 0) sessions.push(clean); else if ((clean.maj || "") >= (sessions[i].maj || "")) sessions[i] = clean;
        }
        const inCoachs: any[] = Array.isArray(body.coachs) ? body.coachs : [];
        for (const c of inCoachs) {
          if (!c || !c.id || !c.nom) continue;
          const clean = { id: String(c.id).slice(0, 60), nom: String(c.nom).slice(0, 60),
            studio: String(c.studio || "").slice(0, 60), maj: String(c.maj || new Date().toISOString()) };
          const i = coachs.findIndex((x) => x.id === clean.id);
          if (i >= 0 && !inMine(coachs[i])) continue;
          ownStudio(clean, i >= 0 ? coachs[i] : null);
          if (i < 0) coachs.push(clean); else if ((clean.maj || "") >= (coachs[i].maj || "")) coachs[i] = clean;
        }
        if (coachs.length > 200) coachs = coachs.slice(-200);
        if (sessions.length > MAX_IC) sessions = sessions.slice(-MAX_IC);
        await saveIC();
        return icOut();
      }

      if (action === "ic_del") {
        if (role !== "admin" && !mgr) return json({ error: "Réservé aux recruteurs" }, 403);
        const ids: string[] = Array.isArray(body.ids) ? body.ids.map(String) : [];
        const keep = (x: any) => !ids.includes(x.id) || !inMine(x);
        slots = slots.filter(keep);
        sessions = sessions.filter(keep);
        coachs = coachs.filter(keep);
        await saveIC();
        return icOut();
      }
    }

    // ── Agenda d'équipe : RDV physiques (prospects ou libres), partagés par studio ──
    // Chaque écriture renvoie la liste complète visible par ce salarié. Dernier écrit gagne (maj).
    if (action === "agenda_pull" || action === "agenda_set" || action === "agenda_del") {
      const ag = await getRow(admin, ROW_AGENDA);
      // deno-lint-ignore no-explicit-any
      let items: any[] = Array.isArray(ag.items) ? (ag.items as any[]) : [];
      const now = new Date().toISOString();
      const agOut = () => json({ ok: true, agenda: items.filter((e) => inMine({ studio: e?.studio })), arev: now });
      if (action === "agenda_pull") return agOut();
      if (action === "agenda_del") {
        const id = String(body.id || "").slice(0, 40);
        const i = items.findIndex((e) => e.id === id);
        if (i >= 0) { if (!inMine(items[i])) return json({ error: "Événement d'un autre studio" }, 403); items.splice(i, 1); await putRow(admin, ROW_AGENDA, { items }); }
        return agOut();
      }
      // deno-lint-ignore no-explicit-any
      const e: any = body.ev && typeof body.ev === "object" ? body.ev : null;
      if (!e || !e.id) return json({ error: "Événement manquant" }, 400);
      const i = items.findIndex((x) => x.id === String(e.id).slice(0, 40));
      const ex = i >= 0 ? items[i] : null;
      if (ex && !inMine(ex)) return json({ error: "Événement d'un autre studio" }, 403);
      const date = /^\d{4}-\d{2}-\d{2}$/.test(String(e.date || "")) ? String(e.date) : "";
      if (!date) return json({ error: "Date manquante" }, 400);
      const clean = {
        id: String(e.id).slice(0, 40),
        type: e.type === "autre" ? "autre" : "rdv", // rdv = rendez-vous physique au studio ; autre = événement d'équipe
        date,
        h: /^\d{2}:\d{2}$/.test(String(e.h || "")) ? String(e.h) : "",
        dur: Math.max(0, Math.min(600, Math.round(Number(e.dur) || 0))),
        titre: String(e.titre || "").slice(0, 120),
        pid: String(e.pid || "").slice(0, 60), // fiche prospect liée (facultatif)
        nom: String(e.nom || "").slice(0, 80),
        who: String(e.who || "").slice(0, 40), // commercial qui assure le RDV (prénom)
        note: String(e.note || "").slice(0, 500),
        done: e.done === "venu" || e.done === "absent" || e.done === "fait" ? e.done : "",
        by: String(ex?.by || e.by || rep || "").slice(0, 40),
        at: String(ex?.at || now).slice(0, 30),
        maj: now,
        studio: "",
      };
      ownStudio(clean, ex);
      if (ex && String(ex.maj || "") > String(e.maj || "") && e.maj) { /* copie plus ancienne : le serveur garde la sienne */ return agOut(); }
      if (i >= 0) items[i] = clean; else items.push(clean);
      // Les événements de plus de 400 jours sont oubliés, la liste reste bornée
      const cut = new Date(Date.now() - 400 * 864e5).toISOString().slice(0, 10);
      items = items.filter((x) => String(x.date || "") >= cut);
      if (items.length > MAX_AGENDA) items = items.slice(-MAX_AGENDA);
      await putRow(admin, ROW_AGENDA, { items });
      return agOut();
    }

    // ── Formation : scores du parcours de cas pratiques, par salarié ──
    // Le serveur attribue le score au code CONNECTÉ (un salarié ne peut pas
    // valider la formation d'un autre). Meilleur score conservé.
    if (action === "train_push" || action === "train_pull" || action === "train_del") {
      const tRow = { data: await getRow(admin, ROW_TRAIN) };
      const map: Record<string, Record<string, { s: number; ts: string }>> = (tRow?.data?.map as any) || {};

      if (action === "train_del") {
        if (role !== "admin") return json({ error: "Réservé au responsable" }, 403);
        const who = String(body.who || "").trim().toLowerCase();
        if (who && map[who]) delete map[who];
        await putRow(admin, ROW_TRAIN, { map });
        return json({ ok: true, map });
      }

      if (action === "train_push") {
        const who = (role === "admin" ? String(body.nom || "admin") : rep).trim().split(" ")[0].toLowerCase();
        const scen = String(body.scen || "").slice(0, 24);
        const score = Math.max(0, Math.min(100, Math.round(Number(body.score) || 0)));
        if (!who || !scen) return json({ error: "Scénario manquant" }, 400);
        map[who] = map[who] || {};
        const prev = map[who][scen];
        if (!prev || score > prev.s) map[who][scen] = { s: score, ts: new Date().toISOString() };
        await putRow(admin, ROW_TRAIN, { map });
      }
      return json({ ok: true, map });
    }

    if (action === "stats_del") {
      if (role !== "admin" && !mgr) return json({ error: "Réservé aux recruteurs" }, 403);
      const stRow = { data: await getRow(admin, ROW_STATS) };
      let events: any[] = (stRow?.data?.events as any[]) || [];
      const ks: string[] = Array.isArray(body.ks) ? body.ks.map(String) : [];
      const pfx = String(body.prefix || "");
      events = events.filter((e) => !inMine(e) || (!ks.includes(e.k) && !(pfx && String(e.k).startsWith(pfx))));
      // Vente annulée : mémorisée, pour qu'aucun appareil ni aucune fiche ne la refasse compter
      const voids: Record<string, string> = { ...((stRow?.data?.voids as Record<string, string>) || {}) };
      if (body.void === true) for (const k of ks) if (/:abo$/.test(k)) voids[k.slice(0, -4).slice(0, 80)] = new Date().toISOString();
      const vk = Object.keys(voids); if (vk.length > 2000) for (const k of vk.sort((a, b) => voids[a].localeCompare(voids[b])).slice(0, vk.length - 2000)) delete voids[k];
      await putRow(admin, ROW_STATS, { events, voids });
      return json({ ok: true, events: events.filter(inMine), voids });
    }

    if (action === "stats_pull" || action === "stats_push") {
      const stRow = { data: await getRow(admin, ROW_STATS) };
      let events: any[] = (stRow?.data?.events as any[]) || [];
      const voids: Record<string, string> = (stRow?.data?.voids as Record<string, string>) || {};
      // Une vente annulée ne revient jamais, même si elle a été réécrite avant l'annulation mémorisée
      const voided = (e: any) => e?.type === "abo" && voids[String(e.k).replace(/:abo$/, "")] && String(e.ts || "") <= voids[String(e.k).replace(/:abo$/, "")];
      if (events.some(voided)) { events = events.filter((e) => !voided(e)); await putRow(admin, ROW_STATS, { events, voids }); }

      if (action === "stats_push") {
        const incoming: any[] = Array.isArray(body.events) ? body.events : [];
        for (const e of incoming) {
          if (!e || !e.k || !EV_TYPES.includes(String(e.type))) continue;
          const clean = {
            k: String(e.k).slice(0, 80), type: String(e.type),
            rep: String(e.rep || rep).slice(0, 60), nom: String(e.nom || "").slice(0, 80),
            pack: String(e.pack || "").slice(0, 2),
            v2: String(e.v2 || "").slice(0, 60),
            fullCom: e.fullCom === true,
            icId: String(e.icId || "").slice(0, 60),
            studio: String(e.studio || "").slice(0, 60),
            prime: Math.max(0, Math.min(1000, Number(e.prime) || 0)),
            dur: Math.max(0, Math.min(14400, Math.round(Number(e.dur) || 0))),
            ts: String(e.ts || new Date().toISOString()),
          };
          const vTs = voids[clean.k.replace(/:abo$/, "")];
          if (clean.type === "abo" && vTs && clean.ts <= vTs) continue; // vente annulée renvoyée par un appareil
          const i = events.findIndex((x) => x.k === clean.k);
          if (i >= 0 && !inMine(events[i])) continue;
          ownStudio(clean, i >= 0 ? events[i] : null);
          if (i < 0) events.push(clean);
          else if ((clean.ts || "") >= (events[i].ts || "")) events[i] = clean;
        }
        if (events.length > MAX_EVENTS) events = events.slice(-MAX_EVENTS);
        await putRow(admin, ROW_STATS, { events, voids });
      }
      return json({ ok: true, events: events.filter(inMine), voids });
    }

    // ── Barème des primes (admin uniquement) ──
    if (action === "primes_set") {
      if (role !== "admin") return json({ error: "Réservé au responsable" }, 403);
      const p = body.primes || {};
      for (const k of ["1", "2", "3"]) {
        const v = Number(p[k]);
        if (!isNaN(v)) primes[k] = Math.max(0, Math.min(1000, v));
      }
      await saveInvites();
      return json({ ok: true, primes });
    }

    // ── Gestion de l'équipe (admin uniquement) ──
    if (String(action).startsWith("team_")) {
      if (role !== "admin" && !mgr) return json({ error: "Réservé aux recruteurs" }, 403);

      const taken = (c: string) => norm(c) === norm(COACH_CODE) || invites.some((i) => norm(i.code) === norm(c));

      // Seul le code maître promeut ou rétrograde un recruteur
      if (action === "team_manager") {
        if (role !== "admin") return json({ error: "Réservé au responsable" }, 403);
        const inv = invites.find((i) => i.id === String(body.id));
        if (!inv) return json({ error: "Invitation introuvable" }, 404);
        inv.manager = body.manager === true;
        await saveInvites();
        return json({ ok: true, invites: invites.filter(inMine) });
      }

      // Drapeaux métier (admin) : coach (donne des IC) · nocom (non commissionné, ex. associé)
      if (action === "team_flag") {
        if (role !== "admin") return json({ error: "Réservé au responsable" }, 403);
        const inv = invites.find((i) => i.id === String(body.id));
        if (!inv) return json({ error: "Invitation introuvable" }, 404);
        if (typeof body.coach === "boolean") inv.coach = body.coach;
        if (typeof body.nocom === "boolean") inv.nocom = body.nocom;
        await saveInvites();
        return json({ ok: true, invites: invites.filter(inMine) });
      }

      // Un recruteur ne peut pas suspendre/supprimer un autre recruteur, ni toucher un autre studio
      if (role !== "admin" && (action === "team_toggle" || action === "team_del" || action === "team_device_reset" || action === "team_regen")) {
        const target = invites.find((i) => i.id === String(body.id));
        if (target && target.manager === true) return json({ error: "Invitation d'un recruteur · réservé au responsable" }, 403);
        if (target && !inMine(target)) return json({ error: "Invitation d'un autre studio" }, 403);
      }

      // Studio d'affectation (code maître) : c'est lui qui définit ce qu'une personne voit
      if (action === "team_studio") {
        if (role !== "admin") return json({ error: "Réservé au responsable" }, 403);
        const inv = invites.find((i) => i.id === String(body.id));
        if (!inv) return json({ error: "Invitation introuvable" }, 404);
        const st = canon(body.studio);
        if (!st) return json({ error: "Studio inconnu · choisir parmi : " + STUDIOS.join(", ") }, 400);
        inv.studio = st;
        if (Array.isArray(inv.studios) && inv.studios.length) inv.studios = [st, ...inv.studios.filter((x: string) => sk(x) !== sk(st))];
        await saveInvites();
        return json({ ok: true, invites: invites.filter(inMine) });
      }

      // Plusieurs studios pour une invitation (code maître) : le 1er est le studio principal
      if (action === "team_studios") {
        if (role !== "admin") return json({ error: "Réservé au responsable" }, 403);
        const inv = invites.find((i) => i.id === String(body.id));
        if (!inv) return json({ error: "Invitation introuvable" }, 404);
        const list2 = [...new Set((Array.isArray(body.studios) ? body.studios : []).map((x: unknown) => canon(x)).filter(Boolean))] as string[];
        if (!list2.length) return json({ error: "Au moins un studio" }, 400);
        inv.studio = list2[0]; inv.studios = list2;
        await saveInvites();
        return json({ ok: true, invites: invites.filter(inMine) });
      }

      if (action === "team_list") return json({ ok: true, invites: invites.filter(inMine) });

      // Nouveau code pour une invitation (fuite, doute) : l'ancien cesse de marcher, l'appareil est libéré
      if (action === "team_regen") {
        const inv = invites.find((i) => i.id === String(body.id));
        if (!inv) return json({ error: "Invitation introuvable" }, 404);
        const c = genCode(inv.nom, taken);
        if (!c) return json({ error: "Génération du code impossible" }, 500);
        inv.code = c; delete inv.device; delete inv.deviceAt; inv.devices = []; inv.regen = new Date().toISOString();
        await saveInvites();
        return json({ ok: true, invites: invites.filter(inMine) });
      }

      // Renouvellement de TOUS les codes (code maître uniquement)
      if (action === "team_regen_all") {
        if (role !== "admin") return json({ error: "Réservé au responsable" }, 403);
        for (const inv of invites) {
          const c = genCode(inv.nom, taken);
          if (!c) return json({ error: "Génération du code impossible" }, 500);
          inv.code = c; delete inv.device; delete inv.deviceAt; inv.devices = []; inv.regen = new Date().toISOString();
        }
        await saveInvites();
        return json({ ok: true, invites: invites.filter(inMine) });
      }

      if (action === "team_add") {
        const nom = String(body.nom || "").trim().slice(0, 60);
        const studio = scoped ? pickStudio(body.studio) : canon(body.studio);
        if (!nom) return json({ error: "Nom requis" }, 400);
        if (!studio) return json({ error: "Studio d'affectation obligatoire · choisir parmi : " + STUDIOS.join(", ") }, 400);
        if (invites.length >= MAX_INVITES) return json({ error: "Limite d'invitations atteinte" }, 400);
        const newCode = genCode(nom, taken);
        if (!newCode) return json({ error: "Génération du code impossible" }, 500);
        const em = String(body.email || "").trim().toLowerCase().slice(0, 120);
        if (em && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(em)) return json({ error: "Adresse email invalide" }, 400);
        const inv = { id: "inv_" + Date.now(), nom, studio, code: newCode, actif: true, manager: false, created: new Date().toISOString(), lastSeen: "", email: em };
        invites.push(inv);
        await saveInvites();
        return json({ ok: true, invite: inv });
      }

      if (action === "team_toggle") {
        const inv = invites.find((i) => i.id === String(body.id));
        if (!inv) return json({ error: "Invitation introuvable" }, 404);
        inv.actif = body.actif !== false;
        await saveInvites();
        return json({ ok: true, invites: invites.filter(inMine) });
      }

      if (action === "team_email") {
        const inv3 = invites.find((i) => i.id === String(body.id));
        if (!inv3 || !inMine(inv3)) return json({ error: "Invitation introuvable" }, 404);
        if (inv3.manager === true && role !== "admin") return json({ error: "Réservé au responsable" }, 403);
        const em = String(body.email || "").trim().toLowerCase().slice(0, 120);
        if (em && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(em)) return json({ error: "Adresse email invalide" }, 400);
        inv3.email = em;
        await saveInvites();
        return json({ ok: true, invites: invites.filter(inMine) });
      }

      if (action === "team_device_reset") {
        const inv2 = invites.find((i) => i.id === String(body.id));
        if (!inv2) return json({ error: "Invitation introuvable" }, 404);
        delete inv2.device; delete inv2.deviceAt; inv2.devices = [];
        await saveInvites();
        return json({ ok: true, invites: invites.filter(inMine) });
      }

      if (action === "team_del") {
        const gone = invites.find((i) => i.id === String(body.id));
        invites = invites.filter((i) => i.id !== String(body.id));
        await saveInvites();
        // Disparition définitive : scores de formation + événements du journal
        if (gone && gone.nom) {
          const nomLc = String(gone.nom).trim().toLowerCase();
          const who = nomLc.split(" ")[0];
          try {
            const tRow = { data: await getRow(admin, ROW_TRAIN) };
            const tmap: Record<string, unknown> = (tRow?.data?.map as any) || {};
            if (tmap[who]) {
              delete tmap[who];
              await putRow(admin, ROW_TRAIN, { map: tmap });
            }
          } catch (_e) { /* best effort */ }
          try {
            const stRow = { data: await getRow(admin, ROW_STATS) };
            const evts: any[] = (stRow?.data?.events as any[]) || [];
            const kept = evts.filter((ev) => String(ev.rep || "").trim().toLowerCase() !== nomLc);
            if (kept.length !== evts.length) {
              await putRow(admin, ROW_STATS, { ...(stRow?.data || {}), events: kept });
            }
          } catch (_e) { /* best effort */ }
        }
        return json({ ok: true, invites: invites.filter(inMine) });
      }

      return json({ error: "Action inconnue" }, 400);
    }

    // ── Prospects (admin + rep) ──
    // Signal léger de changement : les téléphones interrogent « rev » toutes les ~15 s et ne
    // retéléchargent la liste que si elle a changé
    if (action === "rev") {
      const { data: rv } = await admin.from("coach_store").select("updated_at").eq("id", ROW_PROSPECTS).maybeSingle();
      const { data: cv } = await admin.from("coach_store").select("updated_at").eq("id", "_allo_calls").maybeSingle();
      return json({ ok: true, rev: revStr(rv?.updated_at), crev: String(cv?.updated_at || "") });
    }

    // Remise à zéro administrative : date la purge pour que chaque appareil
    // vide son stock local au lieu de re-pousser d'anciennes fiches. Écriture directe voulue :
    // la purge efface tout, y compris ce qu'un autre écrirait pendant la requête.
    if (action === "purge_all") {
      if (role !== "admin") return json({ error: "Réservé au responsable" }, 403);
      const newEpoch = Date.now();
      // Rejouée jusqu'à passer : la purge l'emporte sur toute écriture concurrente
      for (let attempt = 0; attempt < 6; attempt++) {
        const row = await readProspectsRow(admin);
        if (await writeProspectsRow(admin, row, { prospects: [], epoch: newEpoch })) break;
        if (attempt === 5) return json({ error: "Purge impossible · réessayez" }, 409);
      }
      return json({ ok: true, prospects: [], epoch: newEpoch });
    }

    const tomb: string[] = ((await getRow(admin, "_coach_tomb")).ids as string[]) || [];
    const tombSet = new Set(tomb);
    const revNow = async () => { const { data: rv } = await admin.from("coach_store").select("updated_at").eq("id", ROW_PROSPECTS).maybeSingle(); return revStr(rv?.updated_at); };
    // Lecture de la liste AVEC sa version (updated_at) : l'enregistrement ne passe que si personne
    // (boost-sync, boost-push, webhooks Aircall/Allo, autre téléphone) n'a écrit entre-temps
    const readList = async () => {
      const row = await readProspectsRow(admin);
      return { data: row.data || {}, rev: revStr(row.updated_at), row };
    };

    // Écriture concurrente entre la lecture et l'enregistrement : l'action est rejouée sur une
    // lecture fraîche (3 essais), la modification s'applique donc toujours aux données à jour.
    // Aucune action qui enregistre n'a d'effet extérieur (Boost, Aircall, email) avant saveList :
    // l'envoi vers Boost (pushBoostNow) ne part qu'après un enregistrement réussi. Les actions en
    // lecture seule (pull, historique, appel et transcription Aircall) répondent au 1er passage.
    replay: for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await new Promise((r) => setTimeout(r, 120 + Math.floor(Math.random() * 200)));
      const cur = await readList();
      let list: any[] = (cur.data.prospects as any[]) || [];
      const epoch: number = Number(cur.data.epoch) || 0;
      let savedRev = "";
      // Enregistrement conditionnel : false si la liste a changé depuis la lecture (rien n'est écrit)
      const saveList = async (): Promise<boolean> => {
        const data = { ...cur.data, prospects: list, epoch };
        const rev = await writeProspectsRow(admin, cur.row, data);
        if (!rev) return false;
        savedRev = revStr(rev);
        return true;
      };
      // rev lu avec la liste : jamais la version d'une écriture que la liste renvoyée ne contient pas
      if (action === "pull") {
        // Appels Allo sans fiche (numéros inconnus, collègues) : affichés dans l'historique d'appels
        const { data: cl } = await admin.from("coach_store").select("data,updated_at").eq("id", "_allo_calls").maybeSingle();
        // deno-lint-ignore no-explicit-any
        const calls = ((cl?.data?.items as any[]) || []).filter((c) => inMine({ studio: c?.studio }));
        // Agenda d'équipe (RDV au studio) : livré avec chaque lecture, l'appli le garde en cache
        const ag = await getRow(admin, ROW_AGENDA);
        // deno-lint-ignore no-explicit-any
        const agenda = (Array.isArray(ag.items) ? (ag.items as any[]) : []).filter((e) => inMine({ studio: e?.studio }));
        return json({ ok: true, prospects: list.filter(inMine).map(outP), epoch, studio: myStudio, studios: myStudios, scoped, tomb, rev: cur.rev || await revNow(), calls, crev: String(cl?.updated_at || ""), agenda });
      }

      // ── Historique d'une fiche : activités Boost (appels + durée, SMS, emails, WhatsApp, RDV…)
      // et, pour Montpellier Lattes, les appels Aircall de ce numéro. Lu à la demande, rien n'est stocké.
      if (action === "boost_history") {
        const p = list.find((x) => x.id === String(body.id || ""));
        if (!p || !inMine(p)) return json({ error: "Fiche introuvable" }, 404);
        // deno-lint-ignore no-explicit-any
        let items: any[] = [];
        let boostOk = false, boost = false;
        const TOK: Record<string, string> = { garenne: "BOOST_TOKEN_GARENNE", lattes: "BOOST_TOKEN_LATTES", defense: "BOOST_TOKEN_DEFENSE" };
        const token = p.bid ? (Deno.env.get(TOK[p.bclub] || "") || "") : "";
        const jobs: Promise<void>[] = [];
        if (token) {
          boost = true;
          jobs.push((async () => {
            const H = { Authorization: "Bearer " + token, Accept: "application/json" };
            const B = "https://www.app-boost.com/api/v1";
            const [ra, ru] = await Promise.all([
              fetch(B + "/activities?prospect_id=" + encodeURIComponent(p.bid) + "&limit=200", { headers: H, redirect: "manual" }),
              fetch(B + "/users", { headers: H, redirect: "manual" }),
            ]);
            if (ra.status !== 200) { await ra.body?.cancel(); await ru.body?.cancel(); return; }
            // deno-lint-ignore no-explicit-any
            const acts: any[] = (await ra.json().catch(() => ({})))?.data || [];
            // deno-lint-ignore no-explicit-any
            const users: any[] = ru.status === 200 ? ((await ru.json().catch(() => ({})))?.data || []) : [];
            if (ru.status !== 200) await ru.body?.cancel();
            const uname = new Map(users.map((u) => [String(u?.id), String(u?.name || "")]));
            boostOk = true;
            items = items.concat(acts.map((a) => ({
              src: "Boost", at: String(a?.created_at || ""), sched: String(a?.scheduled_at || ""), type: String(a?.action_type || ""),
              rdv: String(a?.rdv_type || ""), st: String(a?.status || ""), dur: Number(a?.duration) || 0,
              title: String(a?.title || "").slice(0, 120), txt: String(a?.description || a?.content || "").slice(0, 800),
              who: uname.get(String(a?.user_id || "")) || "", auto: a?.est_auto === true, venu: a?.est_venu ?? null,
              ds: String(a?.delivery_status || ""),
            })));
          })());
        }
        // Aircall : appels de ce numéro (studio de Lattes uniquement)
        const digits = String(p.tel || "").replace(/\D/g, "");
        const e164 = digits.length === 10 && digits.startsWith("0") ? "+33" + digits.slice(1) : digits ? "+" + digits : "";
        if (sk(p.studio) === sk(AIRCALL_STUDIO) && e164 && aircallHeaders()) {
          jobs.push((async () => {
            const r = await aircallGet("/calls/search?phone_number=" + encodeURIComponent(e164) + "&order=desc&per_page=50");
            // deno-lint-ignore no-explicit-any
            const calls: any[] = (r.body?.calls || []).filter((c: any) => telKey(c?.raw_digits) === telKey(e164));
            items = items.concat(calls.map((c) => ({
              src: "Aircall", id: String(c?.id || ""), at: callTs(c), type: c?.answered_at ? "appel_ok" : "appel_nok",
              dir: c?.direction === "outbound" ? "sortant" : "entrant", dur: Number(c?.duration) || 0, sec: true,
              who: String(c?.user?.name || ""), line: String(c?.number?.name || "").replace(/^Club Pilates\s*/i, ""),
              rec: !!(c?.recording || c?.asset), vm: !!c?.voicemail,
            })));
          })());
        }
        await Promise.all(jobs);
        return json({ ok: true, boost: boost && boostOk, items });
      }

      // ── Créer un prospect depuis l'outil · créé dans Boost par boost-push (bnew), sans doublon ──
      if (action === "contact_create") {
        const nom = String(body.nom || "").trim().slice(0, 80);
        const digits = String(body.tel || "").replace(/\D/g, "");
        const tel = !digits ? "" : digits.length === 11 && digits.startsWith("33") ? "0" + digits.slice(2) : digits.length === 10 && digits.startsWith("0") ? digits : "+" + digits;
        const email = String(body.email || "").trim().slice(0, 120);
        const SRC = ["site_web", "reseaux_sociaux", "bouche_a_oreille", "publicite", "google_my_business", "autre"];
        const source = SRC.includes(String(body.source)) ? String(body.source) : "autre";
        const note = String(body.note || "").trim().slice(0, 300);
        if (!nom) return json({ error: "Le nom est obligatoire" }, 400);
        if (!digits && !email) return json({ error: "Un téléphone ou un email est nécessaire" }, 400);
        if (digits && digits.length < 9) return json({ error: "Numéro de téléphone incomplet" }, 400);
        if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ error: "Adresse email invalide" }, 400);
        const studio = scoped ? pickStudio(body.studio) : (canon(body.studio) || "");
        if (!studio) return json({ error: "Studio obligatoire · choisir parmi : " + STUDIOS.join(", ") }, 400);
        const k9 = digits.slice(-9);
        const dup = list.find((x) => sk(x.studio) === sk(studio) && ((k9.length === 9 && String(x.tel || "").replace(/\D/g, "").slice(-9) === k9) || (email && String(x.email || "").toLowerCase() === email.toLowerCase())));
        const now = new Date().toISOString();
        const by = String(rep || (role === "admin" ? String(body.rep || "Paul") : "")).slice(0, 60);
        // Fiche provisoire « Contact 07… » créée par la téléphonie pour un numéro inconnu (jamais liée à Boost) :
        // elle devient la vraie fiche (nom, email, source, note) et part dans Boost, ses appels sont gardés
        if (dup && !dup.bid && !dup.bnew && /^Contact\s/i.test(String(dup.nom || ""))) {
          Object.assign(dup, { nom, email: email || dup.email || "", note: note || dup.note || "", src: source, rep: dup.rep || by, maj: now,
            bnew: { nom, tel: dup.tel || tel, email: email || dup.email || "", source, note, at: now, by } });
          if (!(await saveList())) continue replay;
          await pushBoostNow(admin);
          return json({ ok: true, completed: true, prospect: outP(dup) });
        }
        if (dup) return json({ ok: true, exists: true, prospect: outP(dup) });
        const np: any = { id: "p_" + Date.now() + Math.random().toString(36).slice(2, 6), nom, tel, email, note, statut: "rappeler", rappel: "", rappelH: "", rappelBy: "", obj: "", fiche: "", pack: "", appels: [],
          rep: by, studio, ts: now, maj: now, src: source, bentry: now,
          bnew: { nom, tel, email, source, note, at: now, by } };
        list.push(np);
        if (!(await saveList())) continue replay;
        await pushBoostNow(admin);
        return json({ ok: true, prospect: outP(np) });
      }

      // ── Température du lead (chaud / tiède / froid, vide = automatique) · badge Boost mis à jour ──
      if (action === "temp_set") {
        const i = list.findIndex((x) => x.id === String(body.id || ""));
        if (i < 0 || !inMine(list[i])) return json({ error: "Fiche introuvable" }, 404);
        const t = String(body.temp || "");
        if (t && !["chaud", "tiede", "froid"].includes(t)) return json({ error: "Température inconnue" }, 400);
        const p = list[i];
        p.temp = t; p.maj = new Date().toISOString();
        if (p.bid) p.bqi = { ...(p.bqi && p.bqi.notes !== undefined ? { notes: p.bqi.notes } : {}), nom: p.nom, tel: p.tel, email: p.email || "", badge: t, at: p.maj, by: String(rep || (role === "admin" ? "Paul" : "")).slice(0, 60) };
        if (!(await saveList())) continue replay;
        if (p.bid) await pushBoostNow(admin);
        return json({ ok: true, prospect: outP(p) });
      }

      // ── Laisser une note : ajoutée en tête des notes Boost (datée, signée) et envoyée aussitôt ──
      if (action === "note_add") {
        const i = list.findIndex((x) => x.id === String(body.id || ""));
        if (i < 0 || !inMine(list[i])) return json({ error: "Fiche introuvable" }, 404);
        const text = String(body.text || "").trim().replace(/\s+\n/g, "\n").slice(0, 600);
        if (!text) return json({ error: "Note vide" }, 400);
        const p = list[i];
        const now = new Date();
        const stamp = new Intl.DateTimeFormat("fr-FR", { timeZone: "Europe/Paris", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }).format(now).replace(",", "");
        const by = String(rep || (role === "admin" ? String(body.nom || "Paul") : "")).trim().split(/\s+/)[0] || "Équipe";
        const line = stamp + " · " + by + " : " + text;
        if (p.bid) {
          p.bnotes = (line + (p.bnotes ? "\n" + p.bnotes : "")).slice(0, 2000);
          p.bqi = { nom: p.nom, tel: p.tel, email: p.email || "", notes: p.bnotes, at: now.toISOString(), by };
        } else p.note = (line + (p.note ? " · " + p.note : "")).slice(0, 300);
        p.maj = now.toISOString();
        if (!(await saveList())) continue replay;
        if (p.bid) await pushBoostNow(admin);
        return json({ ok: true, prospect: outP(p), boost: !!p.bid });
      }

      // ── Supprimer une note : une ligne des notes Boost (Boost mis à jour) ou une note de l'outil ──
      if (action === "note_del") {
        const i = list.findIndex((x) => x.id === String(body.id || ""));
        if (i < 0 || !inMine(list[i])) return json({ error: "Fiche introuvable" }, 404);
        const line = String(body.line || "").trim();
        if (!line) return json({ error: "Note vide" }, 400);
        const p = list[i];
        const now = new Date();
        const by = String(rep || (role === "admin" ? String(body.nom || "Paul") : "")).trim().split(/\s+/)[0] || "Équipe";
        if (body.boost && p.bid) {
          const lines = String(p.bnotes || "").split("\n");
          const j = lines.findIndex((l) => l.trim() === line);
          if (j < 0) return json({ error: "Note introuvable (déjà supprimée ?)" }, 404);
          lines.splice(j, 1);
          p.bnotes = lines.join("\n").replace(/^\n+|\n+$/g, "");
          p.bqi = { nom: p.nom, tel: p.tel, email: p.email || "", notes: p.bnotes, at: now.toISOString(), by };
        } else {
          const parts = String(p.note || "").split(" · ").map((x: string) => x.trim()).filter(Boolean);
          const j = parts.indexOf(line);
          if (j < 0) return json({ error: "Note introuvable (déjà supprimée ?)" }, 404);
          parts.splice(j, 1);
          p.note = parts.join(" · ");
        }
        p.maj = now.toISOString();
        if (!(await saveList())) continue replay;
        if (body.boost && p.bid) await pushBoostNow(admin);
        return json({ ok: true, prospect: outP(p), boost: !!(body.boost && p.bid) });
      }

      // ── Modifier les coordonnées d'une fiche (nom, téléphone, email, notes Boost) ──
      // Appliqué tout de suite dans l'outil ; pour une fiche Boost, mis en file (bqi) pour boost-push,
      // et protégé de la synchro tant que Boost n'a pas été mis à jour.
      if (action === "contact_edit") {
        const i = list.findIndex((x) => x.id === String(body.id || ""));
        if (i < 0 || !inMine(list[i])) return json({ error: "Fiche introuvable" }, 404);
        const p = list[i];
        const nom = String(body.nom ?? p.nom ?? "").trim().slice(0, 80);
        const digits = String(body.tel ?? "").replace(/\D/g, "");
        const tel = !digits ? "" : digits.length === 11 && digits.startsWith("33") ? "0" + digits.slice(2) : digits.length === 10 && digits.startsWith("0") ? digits : "+" + digits;
        const email = String(body.email ?? "").trim().slice(0, 120);
        const notes = body.notes === undefined ? undefined : String(body.notes).slice(0, 2000);
        if (!nom) return json({ error: "Le nom est obligatoire" }, 400);
        if (digits && digits.length < 9) return json({ error: "Numéro de téléphone incomplet" }, 400);
        if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ error: "Adresse email invalide" }, 400);
        // Refus d'appel : le numéro n'est jamais envoyé au téléphone, un champ vide le conserve
        const keepTel = p.cPhone === false && !digits;
        p.nom = nom; if (!keepTel) p.tel = tel; p.email = email; if (notes !== undefined && p.bid) p.bnotes = notes;
        p.maj = new Date().toISOString();
        if (p.bid) p.bqi = { nom, tel: keepTel ? p.tel : tel, email, ...(notes !== undefined ? { notes } : {}), at: p.maj, by: String(rep || (role === "admin" ? "Paul" : "")).slice(0, 60) };
        if (!(await saveList())) continue replay;
        if (p.bid) await pushBoostNow(admin);
        return json({ ok: true, prospect: outP(p), boost: !!p.bid });
      }

      // ── Appel lancé depuis Aircall (Lattes) : l'appel démarre dans l'application Aircall du conseiller ──
      if (action === "aircall_dial") {
        const p = list.find((x) => x.id === String(body.id || ""));
        if (!p || !inMine(p)) return json({ error: "Fiche introuvable" }, 404);
        if (p.cPhone === false) return json({ ok: false, reason: "refus d'appel noté dans Boost" });
        if (sk(p.studio) !== sk(AIRCALL_STUDIO) || !aircallHeaders()) return json({ ok: false, reason: "studio sans Aircall" });
        const digits = String(p.tel || "").replace(/\D/g, "");
        const to = digits.length === 10 && digits.startsWith("0") ? "+33" + digits.slice(1) : digits ? "+" + digits : "";
        if (!to) return json({ ok: false, reason: "pas de numéro" });
        // Le code maître (Paul) appelle depuis le compte Aircall de Tom s'il n'a pas le sien
        const who = role === "admin" ? String(body.nom || "") : rep;
        const ul = await aircallGet("/users?per_page=50");
        const users = ul.body?.users || [];
        const u = matchAircallUser(users, who) || (role === "admin" ? matchAircallUser(users, "Tom") : null);
        if (!u?.id) return json({ ok: false, reason: "pas de compte Aircall pour " + (who || "ce poste") });
        const ud = await aircallGet("/users/" + u.id);
        // deno-lint-ignore no-explicit-any
        const nums: any[] = ud.body?.user?.numbers || [];
        if (!nums.length) return json({ ok: false, reason: "aucune ligne Aircall attribuée à " + u.name });
        const r = await aircallPost("/users/" + u.id + "/calls", { number_id: nums[0].id, to });
        if (r.status === 204 || r.status === 200 || r.status === 201) return json({ ok: true, ligne: String(nums[0].name || ""), conseiller: String(u.name || "") });
        return json({ ok: false, reason: r.status === 400 || r.status === 405 ? "Aircall indisponible · ouvrez l'application Aircall et passez en disponible" : "Aircall a refusé l'appel (" + r.status + ")" });
      }

      // ── Transcription Aircall d'un appel (vérifie que l'appel concerne bien ce numéro) ──
      if (action === "aircall_transcript") {
        const p = list.find((x) => x.id === String(body.id || ""));
        if (!p || !inMine(p)) return json({ error: "Fiche introuvable" }, 404);
        const callId = String(body.call || "").replace(/\D/g, "");
        if (!callId) return json({ error: "Appel manquant" }, 400);
        const c = await aircallGet("/calls/" + callId);
        if (!c.body?.call || telKey(c.body.call.raw_digits) !== telKey(p.tel)) return json({ error: "Appel introuvable pour cette fiche" }, 404);
        const t = await aircallGet("/calls/" + callId + "/transcription");
        return json({ ok: true, text: t.status === 200 ? transcriptText(t.body).slice(0, 20000) : "", http: t.status });
      }

      if (action === "push") {
        const incoming: any[] = Array.isArray(body.prospects) ? body.prospects : [];
        let queued = false; // un statut ou un rappel à envoyer à Boost
        for (const p of incoming) {
          if (!p || !p.id || tombSet.has(String(p.id))) continue;
          // On ne garde que les champs attendus (pas de payload arbitraire)
          const clean = {
            id: String(p.id), nom: String(p.nom || ""), tel: String(p.tel || ""),
            note: String(p.note || ""), statut: String(p.statut || "rappeler"),
            rappel: String(p.rappel || ""), rappelH: String(p.rappelH || "").slice(0, 5), rappelBy: String(p.rappelBy || "").slice(0, 30), obj: String(p.obj || ""),
            fiche: String(p.fiche || "").slice(0, 4000),
            pack: String(p.pack || ""),
            v2: String(p.v2 || "").slice(0, 60),
            fullCom: p.fullCom === true,
            icId: String(p.icId || "").slice(0, 60),
            icBook: String(p.icBook || "").slice(0, 60), // inscription à une Intro Class (séance d'essai)
            icWait: p.icWait === true, // liste d'attente : veut une Intro Class, dates pas encore connues (ouverture)
            matInt: p.matInt === true, // intéressé(e) par une séance découverte Pilates Mat avant l'ouverture
            lostWhy: String(p.lostWhy || "").slice(0, 20), // raison de perte (prix, distance, horaires, pasprete, concurrent, sansrep)
            smsVeille: String(p.smsVeille || "").slice(0, 10), // date (AAAA-MM-JJ) du dernier SMS de confirmation envoyé
            naiss: String(p.naiss || "").slice(0, 10), // date de naissance (contrat d'inscription)
            adr: String(p.adr || "").slice(0, 120), // adresse postale (contrat d'inscription)
            // Client en attente de signature : date du passage en client (vide une fois le contrat signé ou reçu en papier)
            attSig: p.attSig && String(p.statut) === "abo" ? String(p.attSig).slice(0, 30) : undefined,
            sigPapier: p.sigPapier ? String(p.sigPapier).slice(0, 30) : undefined,
            sigRel: p.sigRel ? String(p.sigRel).slice(0, 30) : undefined, // dernière relance de signature par SMS
            // Contrat d'inscription envoyé par e-mail : quand, par qui, à quelle adresse
            contrat: p.contrat && typeof p.contrat === "object" && p.contrat.at ? { at: String(p.contrat.at).slice(0, 30), by: String(p.contrat.by || "").slice(0, 40), to: String(p.contrat.to || "").slice(0, 120), tok: String(p.contrat.tok || "").slice(0, 32), signe: String(p.contrat.signe || "").slice(0, 30), file: String(p.contrat.file || "").slice(0, 120), vu: String(p.contrat.vu || "").slice(0, 30), pack: String(p.contrat.pack || "").slice(0, 2), offre: String(p.contrat.offre || "").slice(0, 10), montant: String(p.contrat.montant || "").slice(0, 80), date: String(p.contrat.date || "").slice(0, 10) } : undefined,
            // Profil pour le coach : objectif, douleurs/santé, pratique, contraintes (140 car. chacun)
            prof: ["obj", "doul", "prat", "contr"].reduce((o: Record<string, string>, k) => { o[k] = String((p.prof || {})[k] || "").slice(0, 140); return o; }, {}),
            // Résumés IA des appels (plateforme Allo) : {ts, txt}, 20 max, 5000 car.
            appels: Array.isArray(p.appels)
              ? p.appels.slice(-20).map((a: any) => ({ id: String(a?.id || "").slice(0, 40), ts: String(a?.ts || "").slice(0, 30), rx: String(a?.rx || "").slice(0, 30), sv: Number(a?.sv) || 0, txt: String(a?.txt || "").slice(0, 9000) })).filter((a: any) => a.txt)
              : [],
            rep: String(p.rep || rep), studio: String(p.studio || ""),
            // Commercial qui suit la relation (prénom) et mise de côté « À rappeler à l'ouverture »
            suivi: String(p.suivi || "").slice(0, 40),
            vendeur: String(p.vendeur || "").slice(0, 40), // qui a fait signer (vente, primes)
            // Classe unitaire : pack de séances (n) et prix pratiqué, propres à chaque fiche
            unit: p.unit && typeof p.unit === "object" && Number(p.unit.n) > 0
              ? { n: Math.round(Number(p.unit.n)), prix: Number(p.unit.prix) > 0 ? Math.round(Number(p.unit.prix) * 100) / 100 : null, at: String(p.unit.at || "").slice(0, 30) }
              : undefined,
            // appel en cours (prévenir l'équipe) : qui et depuis quand
            enCours: p.enCours && typeof p.enCours === "object" && p.enCours.at ? { by: String(p.enCours.by || "").slice(0, 40), at: String(p.enCours.at).slice(0, 30) } : null,
            rk: p.rk === "rdv" || p.rk === "retry" ? p.rk : undefined, // rappel convenu avec le prospect ou retentative (tri du jour)
            clos: p.clos ? String(p.clos).slice(0, 30) : undefined, // dernière clôture d'appel validée (Ma journée : « Fait aujourd'hui »)
            ouverture: p.ouverture && typeof p.ouverture === "object" && p.ouverture.at
              ? { at: String(p.ouverture.at).slice(0, 30), by: String(p.ouverture.by || "").slice(0, 40), note: String(p.ouverture.note || "").slice(0, 300) }
              : undefined,
            // Fiche transférée d'un commercial à un autre (départ, réorganisation) : message affiché au nouveau commercial
            transf: p.transf && typeof p.transf === "object" && p.transf.at
              ? { from: String(p.transf.from || "").slice(0, 40), to: String(p.transf.to || "").slice(0, 40), at: String(p.transf.at).slice(0, 30) }
              : undefined,
            ts: String(p.ts || new Date().toISOString()),
            maj: String(p.maj || p.ts || new Date().toISOString()),
          };
          const i = list.findIndex((x) => x.id === clean.id);
          if (i >= 0 && !inMine(list[i])) continue;
          // Copie d'avant le transfert (appareil pas encore resynchronisé) : le transfert est gardé
          if (i >= 0 && list[i].transf && list[i].transf.at && (!clean.transf || String(clean.transf.at) < String(list[i].transf.at))) {
            clean.transf = list[i].transf;
            if (!clean.suivi || clean.suivi === list[i].transf.from) clean.suivi = list[i].suivi;
            if (clean.rappelBy === list[i].transf.from) clean.rappelBy = list[i].suivi;
          }
          ownStudio(clean, i >= 0 ? list[i] : null);
          if (i >= 0) {
            keepBoost(clean, list[i]);
            // Signature posée par le client (page de signature) : jamais effacée par une copie de l'assistant
            const sc = list[i].contrat; if (sc && sc.signe && clean.contrat && !clean.contrat.signe) clean.contrat = { ...clean.contrat, tok: clean.contrat.tok || sc.tok, signe: sc.signe, file: sc.file };
            if (sc && sc.vu && clean.contrat && !clean.contrat.vu && (!clean.contrat.tok || clean.contrat.tok === sc.tok)) clean.contrat = { ...clean.contrat, vu: sc.vu };
            // Contrat envoyé connu du serveur : une copie d'un autre appareil qui ne le connaît pas encore ne l'efface pas
            if (sc && sc.tok && !clean.contrat) clean.contrat = sc;
            // Contrat signé : la fiche n'est plus « en attente de signature », quelle que soit la copie reçue
            if (clean.contrat && clean.contrat.signe) clean.attSig = undefined;
            if ((clean.maj || "") >= (list[i].maj || "")) {
              if (markBq(clean, list[i], rep)) queued = true;
              // Les appels arrivés côté serveur (webhook Allo) ne sont jamais écrasés par une copie client plus ancienne
              // (un appel noté à la main, id « mc_ », ne masque pas un appel de la ligne passé la même minute)
              const seen = new Set(clean.appels.filter((a: any) => !/^mc_/.test(a.id)).map((a: any) => String(a.ts).slice(0, 16)));
              const ids = new Set(clean.appels.map((a: any) => a.id).filter(Boolean));
              for (const a of (list[i].appels || [])) if (!(a.id && ids.has(a.id)) && !seen.has(String(a.ts).slice(0, 16))) clean.appels.push(a);
              clean.appels.sort((x: any, y: any) => String(x.ts).localeCompare(String(y.ts)));
              if (clean.appels.length > 20) clean.appels = clean.appels.slice(-20);
              list[i] = clean;
            }
            continue;
          }
          // Nouvelle fiche avec le même numéro qu'une fiche existante (ex. créée par Allo
          // pendant que le commercial menait l'appel dans l'assistant) : fusion, pas de doublon.
          const tk = (s: unknown) => String(s || "").replace(/\D/g, "").slice(-9);
          const k = tk(clean.tel);
          // Fusion par numéro, au sein du même studio uniquement
          const sameStudio = (x: any) => !sk(x.studio) || !sk(clean.studio) || sk(x.studio) === sk(clean.studio);
          const j = k.length === 9 ? list.findIndex((x) => tk(x.tel) === k && sameStudio(x) && inMine(x)) : -1;
          if (j < 0) { list.push(clean); continue; }
          const ex = list[j];
          const newer = (clean.maj || "") >= (ex.maj || "");
          const base = newer ? clean : ex, other = newer ? ex : clean;
          const merged: any = { ...other, ...base };
          merged.id = clean.id; // l'id de la fiche de l'assistant (porte les événements de vente)
          if (ex.bid) { for (const f of BOOST_FIELDS) if (f in ex) merged[f] = ex[f]; merged.nom = ex.nom; merged.tel = ex.tel; merged.rep = String(ex.rep || ""); if (markBq(merged, ex, rep)) queued = true; }
          if (/^Contact 0/.test(String(merged.nom || "")) && other.nom && !/^Contact 0/.test(String(other.nom))) merged.nom = other.nom;
          merged.rep = base.rep || other.rep;
          merged.studio = base.studio || other.studio;
          merged.ts = String(ex.ts || clean.ts) < String(clean.ts || ex.ts) ? ex.ts : clean.ts;
          merged.note = [ex.note, clean.note].filter(Boolean).filter((v: string, n: number, a: string[]) => a.indexOf(v) === n).join(" · ").slice(0, 300);
          const all = [...(ex.appels || []), ...(clean.appels || [])];
          const byMin = new Map<string, any>();
          for (const a of all) {
            const km = String(a.ts).slice(0, 16);
            const prev = byMin.get(km);
            if (!prev || String(a.txt || "").length > String(prev.txt || "").length) byMin.set(km, { ...a, rx: a.rx || prev?.rx || "" });
          }
          merged.appels = [...byMin.values()].sort((x: any, y: any) => String(x.ts).localeCompare(String(y.ts))).slice(-20);
          list[j] = merged;
        }
        if (list.length > MAX_PROSPECTS) list = list.slice(-MAX_PROSPECTS);
        if (!(await saveList())) continue replay;
        if (queued) await pushBoostNow(admin);
        // rev de NOTRE écriture (et non la dernière connue) : la liste renvoyée lui correspond
        return json({ ok: true, prospects: list.filter(inMine).map(outP), epoch, studio: myStudio, studios: myStudios, scoped, tomb, rev: savedRev || await revNow() });
      }

      if (action === "delete") {
        const rm: string[] = Array.isArray(body.ids) ? body.ids.map(String) : [];
        const goneP = list.filter((p) => rm.includes(p.id) && inMine(p));
        const gone = goneP.map((p) => String(p.id));
        list = list.filter((p) => !rm.includes(p.id) || !inMine(p));
        if (!(await saveList())) continue replay;
        // Corbeille : copie complète de chaque fiche supprimée, restaurable depuis l'onglet « Clients supprimés »
        if (goneP.length) {
          const tr = await getRow(admin, "_coach_trash");
          const at = new Date().toISOString();
          // deno-lint-ignore no-explicit-any
          const items = [...((tr.items as any[]) || []).filter((x) => !gone.includes(String(x?.p?.id))), ...goneP.map((p) => ({ at, by: rep || "responsable", p }))].slice(-TRASH_MAX);
          await putRow(admin, "_coach_trash", { ...tr, items });
        }
        // Fiche supprimée dans l'outil : mémorisée comme celles supprimées dans Boost, pour qu'un appareil
        // resté ouvert avec l'ancienne copie ne la recrée jamais (le push ignore les ids en pierre tombale)
        if (gone.length) {
          const t = await getRow(admin, "_coach_tomb");
          const ids = [...new Set([...((t.ids as string[]) || []), ...gone])].slice(-5000);
          const tool = [...new Set([...((t.tool as string[]) || []), ...gone])].slice(-5000); // jamais réimportées depuis Boost
          await putRow(admin, "_coach_tomb", { ...t, ids, tool });
          for (const g of gone) if (!tomb.includes(g)) tomb.push(g);
        }
        return json({ ok: true, prospects: list.filter(inMine).map(outP), epoch, tomb });
      }

      // ── 🧭 Situation du prospect : résumé automatique des derniers échanges (studios activés seulement).
      // Déclenché par l'app quand une fiche a bougé depuis son dernier résumé ; sans changement, rien n'est envoyé à l'IA
      if (action === "summary_refresh") {
        const i = list.findIndex((x) => x.id === String(body.id || ""));
        if (i < 0 || !inMine(list[i])) return json({ error: "Fiche introuvable" }, 404);
        const p = list[i];
        if (!summaryOn(p.studio)) return json({ ok: true, status: "off" });
        let status: string;
        try { status = await refreshSummary(p, body.force === true); }
        catch (e) {
          console.error("summary", (e as Error).message);
          if (e instanceof RateLimited) return json({ error: "Quota Mistral atteint · nouvel essai dans une minute", rate: true }, 503);
          return json({ error: "Résumé indisponible pour le moment" }, 503);
        }
        if (status === "updated" || (status === "empty" && body.had === true)) { if (!(await saveList())) continue replay; }
        return json({ ok: true, status, sum: p.sum || null });
      }

      // ── Corbeille : fiches supprimées dans l'outil (les plus récentes en premier)
      // ── Alertes push : abonnement de l'appareil (un par navigateur), test, désabonnement ──
      if (action === "push_sub" || action === "push_unsub" || action === "push_test") {
        const sub = body.sub && typeof body.sub === "object" ? body.sub : null;
        const endpoint = String(sub?.endpoint || body.endpoint || "").slice(0, 600);
        if (!endpoint) return json({ error: "Abonnement manquant" }, 400);
        const { data: row } = await admin.from("coach_store").select("data").eq("id", ROW_PUSH).maybeSingle();
        let items: any[] = Array.isArray(row?.data?.items) ? row.data.items : [];
        const sent = row?.data?.sent || {};
        if (action === "push_unsub") items = items.filter((it) => it.endpoint !== endpoint);
        else if (action === "push_sub") {
          if (!sub?.keys?.p256dh || !sub?.keys?.auth) return json({ error: "Abonnement incomplet" }, 400);
          const who = String(role === "admin" ? (body.nom || "Paul") : rep).trim().split(/\s+/)[0] || "";
          items = items.filter((it) => it.endpoint !== endpoint).concat([{ endpoint, sub: { endpoint, keys: { p256dh: String(sub.keys.p256dh), auth: String(sub.keys.auth) } }, rep: who, role, studio: String(body.studio || "").slice(0, 60), at: new Date().toISOString(), ua: String(req.headers.get("user-agent") || "").slice(0, 120) }]).slice(-200);
        }
        await admin.from("coach_store").upsert({ id: ROW_PUSH, data: { items, sent }, updated_at: new Date().toISOString() });
        if (action === "push_test") {
          const it = items.find((x) => x.endpoint === endpoint);
          const r = it ? await sendPush(it.sub, { title: "🔔 Alertes activées", body: "Vous recevrez un rappel 10 min avant chaque rendez-vous à l'heure.", tag: "test" }) : "err";
          return json({ ok: r === "ok", result: r });
        }
        return json({ ok: true, n: items.length });
      }
      // ── Erreurs JavaScript remontées par l'application (message, ligne, action) ──
      // Sans donnée personnelle : sert à comprendre un « ça bugue » sans accès au téléphone
      if (action === "client_error") {
        const row = { at: new Date().toISOString(), msg: String(body.msg || "").slice(0, 300), src: String(body.src || "").slice(0, 120), where: String(body.where || "").slice(0, 80), ua: String(req.headers.get("user-agent") || "").slice(0, 120), role };
        const { data: cur } = await admin.from("coach_store").select("data").eq("id", "_coach_errors").maybeSingle();
        const items = (Array.isArray(cur?.data?.items) ? cur.data.items : []).concat([row]).slice(-80);
        await admin.from("coach_store").upsert({ id: "_coach_errors", data: { items }, updated_at: new Date().toISOString() });
        return json({ ok: true });
      }
      if (action === "trash_list") {
        const tr = await getRow(admin, "_coach_trash");
        // deno-lint-ignore no-explicit-any
        const items = ((tr.items as any[]) || []).filter((x) => x?.p && inMine(x.p)).reverse()
          .map((x) => ({ id: String(x.p.id), nom: String(x.p.nom || ""), tel: String(x.p.tel || ""), statut: String(x.p.statut || ""), pack: String(x.p.pack || ""), studio: String(x.p.studio || ""), at: String(x.at || ""), by: String(x.by || "") }));
        return json({ ok: true, items });
      }
      if (action === "trash_restore") {
        const id = String(body.id || "");
        const tr = await getRow(admin, "_coach_trash");
        // deno-lint-ignore no-explicit-any
        const it = ((tr.items as any[]) || []).find((x) => String(x?.p?.id) === id);
        if (!it || !inMine(it.p)) return json({ error: "Fiche introuvable dans la corbeille" }, 404);
        if (!list.some((p) => p.id === id)) list.push({ ...it.p, maj: new Date().toISOString() });
        if (!(await saveList())) continue replay;
        // Plus de pierre tombale : la fiche peut de nouveau être synchronisée (appareils et Boost)
        const t = await getRow(admin, "_coach_tomb");
        await putRow(admin, "_coach_tomb", { ...t, ids: ((t.ids as string[]) || []).filter((x) => x !== id), tool: ((t.tool as string[]) || []).filter((x) => x !== id) });
        const tr2 = await getRow(admin, "_coach_trash");
        // deno-lint-ignore no-explicit-any
        await putRow(admin, "_coach_trash", { ...tr2, items: ((tr2.items as any[]) || []).filter((x) => String(x?.p?.id) !== id) });
        return json({ ok: true });
      }

      return json({ error: "Action inconnue" }, 400);
    }
    // Trois écritures concurrentes de suite : rien n'est enregistré, l'appel peut être refait tel quel
    return json({ error: "Enregistrement concurrent · réessayez" }, 503);
  } catch (err) {
    console.error("coach-sync", (err as Error).message);
    return json({ error: "Erreur serveur" }, 500);
  }
});
