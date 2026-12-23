// Robô da agenda do Keep financeiro (roda junto com o robô de avisos, a cada 5 minutos).
// 1) Sincroniza a agenda de cada técnico com o Google Agenda dele, nos dois sentidos,
//    para quem ligou no site (o técnico compartilha a própria agenda com o e-mail deste robô).
// 2) Manda o lembrete (Web Push) 1 dia e 1 hora antes de cada agendamento criado no site.
// ATENÇÃO: este repositório é público e os registros (logs) também. Nunca escrever aqui
// nomes, títulos, e-mails ou o texto dos eventos: só contagens.
import { initializeApp, cert } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { createSign } from "node:crypto";
import webpush from "web-push";

const SITE = "https://keep-financeiro.web.app/";
const FUSO = "America/Sao_Paulo";
const OFFSET = "-03:00"; // o Brasil não tem mais horário de verão
const DIA = 864e5, H = 36e5, MIN = 6e4;
const JANELA_ANTES = 90 * DIA, JANELA_DEPOIS = 400 * DIA;

const { FIREBASE_SERVICE_ACCOUNT } = process.env;
if (!FIREBASE_SERVICE_ACCOUNT) { console.error("Falta o segredo FIREBASE_SERVICE_ACCOUNT."); process.exit(1); }
const SA = JSON.parse(FIREBASE_SERVICE_ACCOUNT);
initializeApp({ credential: cert(SA) });
const db = getFirestore();

// ---------- Acesso ao Google Agenda com a própria chave de serviço ----------
let token = null;
async function tokenGoogle() {
  if (token && token.exp > Date.now() + MIN) return token.valor;
  const agora = Math.floor(Date.now() / 1000);
  const b64 = o => Buffer.from(JSON.stringify(o)).toString("base64url");
  const corpo = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ iss: SA.client_email, scope: "https://www.googleapis.com/auth/calendar.events", aud: "https://oauth2.googleapis.com/token", iat: agora, exp: agora + 3600 })}`;
  const assinatura = createSign("RSA-SHA256").update(corpo).sign(SA.private_key, "base64url");
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${corpo}.${assinatura}` })
  });
  if (!r.ok) throw Object.assign(new Error("token"), { status: r.status });
  const j = await r.json();
  token = { valor: j.access_token, exp: Date.now() + j.expires_in * 1000 };
  return token.valor;
}
class ErroGoogle extends Error { constructor(status, motivo) { super(`Google ${status} ${motivo || ""}`); this.status = status; this.motivo = motivo; } }
async function google(metodo, url, corpo) {
  const r = await fetch(url, {
    method: metodo,
    headers: { Authorization: "Bearer " + await tokenGoogle(), ...(corpo ? { "Content-Type": "application/json" } : {}) },
    body: corpo ? JSON.stringify(corpo) : undefined
  });
  if (r.status === 204) return null;
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new ErroGoogle(r.status, j?.error?.errors?.[0]?.reason || j?.error?.status);
  return j;
}

// ---------- Conversão Keep <-> Google ----------
const dataDe = ms => new Date(ms + Number(OFFSET.slice(0, 3)) * H).toISOString().slice(0, 10);
const msDe = data => Date.parse(`${data}T00:00:00${OFFSET}`);
const SISTEMAS = ["", "sfhera", "windel", "ambos"];
const MARCA = { feito: "✅ ", cancelado: "❌ " };

function paraGoogle(id, e) {
  let titulo = e.titulo || e.cliente || "(sem título)";
  if (e.titulo && e.cliente) titulo += ` — ${e.cliente}`;
  const priv = { cliente: e.cliente || "", clienteId: e.clienteId || "", sistema: e.sistema || "" };
  if (e.origem === "site") priv.keepId = id;
  return {
    summary: (MARCA[e.status] || "") + titulo,
    description: e.obs || "",
    start: e.diaTodo ? { date: dataDe(e.inicio), dateTime: null } : { dateTime: new Date(e.inicio).toISOString(), timeZone: FUSO, date: null },
    end: e.diaTodo ? { date: dataDe(Math.max(e.fim, e.inicio + DIA)), dateTime: null } : { dateTime: new Date(Math.max(e.fim, e.inicio)).toISOString(), timeZone: FUSO, date: null },
    extendedProperties: { private: priv }
  };
}
function textoSimples(html) {
  if (!/<[a-z][\s\S]*>/i.test(html)) return html;
  return html.replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|li)>/gi, "\n").replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&").trim();
}
function deGoogle(item, existente) {
  const priv = item.extendedProperties?.private || {};
  let titulo = (item.summary || "").trim(), status = "agendado";
  for (const [st, m] of Object.entries(MARCA)) if (titulo.startsWith(m.trim())) { status = st; titulo = titulo.slice(m.trim().length).trim(); }
  const cliente = String(priv.cliente || "").slice(0, 120);
  if (cliente && titulo.endsWith(` — ${cliente}`)) titulo = titulo.slice(0, -(cliente.length + 3)).trim();
  if (cliente && titulo === cliente && !existente?.titulo) titulo = "";
  const diaTodo = !!item.start?.date;
  const inicio = diaTodo ? msDe(item.start.date) : Date.parse(item.start?.dateTime);
  let fim = diaTodo ? msDe(item.end?.date || item.start.date) : Date.parse(item.end?.dateTime || item.start?.dateTime);
  if (!(fim >= inicio)) fim = inicio;
  return {
    titulo: titulo.slice(0, 200), cliente, clienteId: String(priv.clienteId || "").slice(0, 60),
    sistema: SISTEMAS.includes(priv.sistema) ? priv.sistema : "",
    obs: textoSimples(item.description || "").slice(0, 5000), status, diaTodo, inicio, fim,
    origem: existente?.origem || (priv.keepId ? "site" : "google"),
    googleId: item.id, googleAtualizado: item.updated, recorrente: !!item.recurringEventId,
    pendente: false, excluido: false, atualizadoEm: Date.now(), criadoEm: existente?.criadoEm || Date.now()
  };
}
const idDoc = item => item.extendedProperties?.private?.keepId || ("g_" + item.id.replace(/[^\w-]/g, "_")).slice(0, 700);

function mensagemErro(e) {
  if (e instanceof ErroGoogle) {
    if (e.motivo === "accessNotConfigured" || e.motivo === "SERVICE_DISABLED") return "A ligação com o Google Agenda ainda não foi ativada no Keep financeiro. Avise o administrador.";
    if (e.status === 404 || e.status === 403) return "O robô não tem acesso à sua agenda. Confira se você compartilhou a agenda com o e-mail do robô, com a permissão \"Fazer alterações nos eventos\".";
    if (e.status === 401) return "O robô não conseguiu entrar no Google. Avise o administrador.";
  }
  return "O Google não respondeu agora. O robô tenta de novo em 5 minutos.";
}

// ---------- Sincronizar uma pessoa ----------
async function sincronizar(ref, cfg) {
  const cal = encodeURIComponent(cfg.googleCal);
  const base = `https://www.googleapis.com/calendar/v3/calendars/${cal}/events`;
  const col = ref.collection("eventos");
  const comeco = Date.now();
  const conta = { enviados: 0, apagados: 0, recebidos: 0, removidos: 0 };

  // 1) O que mudou no site vai para o Google.
  const pendentes = (await col.where("pendente", "==", true).get()).docs;
  const semId = (await col.where("fim", ">", comeco - JANELA_ANTES).get()).docs
    .filter(d => d.data().origem === "site" && !d.data().googleId && !d.data().pendente && !d.data().excluido);
  for (const d of [...pendentes, ...semId]) {
    const e = d.data();
    if (e.excluido) {
      if (e.googleId) try { await google("DELETE", `${base}/${encodeURIComponent(e.googleId)}`); } catch (x) { if (![404, 410].includes(x.status)) throw x; }
      await d.ref.delete(); conta.apagados++; continue;
    }
    let res = null;
    if (e.googleId) {
      try { res = await google("PATCH", `${base}/${encodeURIComponent(e.googleId)}`, paraGoogle(d.id, e)); }
      catch (x) { if (![404, 410].includes(x.status)) throw x; }
    }
    if (!res) {
      if (e.origem === "google") { await d.ref.delete(); conta.removidos++; continue; } // apagado lá no Google
      const novo = paraGoogle(d.id, e);
      for (const k of ["start", "end"]) for (const c of ["date", "dateTime"]) if (novo[k][c] === null) delete novo[k][c];
      res = await google("POST", base, novo);
    }
    // Só limpa o "pendente" se ninguém mexeu de novo enquanto o robô trabalhava.
    try { await d.ref.update({ googleId: res.id, googleAtualizado: res.updated, pendente: false }, { lastUpdateTime: d.updateTime }); }
    catch { /* mudou de novo no site: vai na próxima rodada */ }
    conta.enviados++;
  }

  // 2) O que mudou no Google vem para o site.
  const desde = cfg.googleSync?.ultimo;
  const params = new URLSearchParams({ singleEvents: "true", maxResults: "2500",
    timeMin: new Date(comeco - JANELA_ANTES).toISOString(), timeMax: new Date(comeco + JANELA_DEPOIS).toISOString() });
  if (desde) { params.set("updatedMin", new Date(desde - 10 * MIN).toISOString()); params.set("showDeleted", "true"); }
  let pagina = null;
  do {
    if (pagina) params.set("pageToken", pagina);
    const r = await google("GET", `${base}?${params}`);
    for (const item of r.items || []) {
      const dref = col.doc(idDoc(item));
      const atual = await dref.get();
      const ex = atual.exists ? atual.data() : null;
      if (item.status === "cancelled") {
        if (ex && !ex.pendente) { await dref.delete(); conta.removidos++; }
        continue;
      }
      if (!item.start) continue;
      if (ex && (ex.pendente || ex.googleAtualizado === item.updated)) continue;
      await dref.set(deGoogle(item, ex), { merge: true });
      conta.recebidos++;
    }
    pagina = r.nextPageToken;
  } while (pagina);

  await ref.set({ googleSync: { ultimo: comeco }, googleEstado: { estado: "ok", em: Date.now() } }, { merge: true });
  return conta;
}

// ---------- Lembretes ----------
async function lembretes() {
  const vapid = (await db.doc("robo/vapid").get()).data();
  if (!vapid?.publica) return 0;
  webpush.setVapidDetails("mailto:avisos@keep-financeiro.web.app", vapid.publica, vapid.privada);
  const agora = Date.now();
  const aparelhos = {};
  for (const a of (await db.collection("avisosPush").get()).docs) (aparelhos[a.data().uid] ||= []).push(a);
  let enviados = 0;
  for (const uid of Object.keys(aparelhos)) {
    const evs = (await db.collection(`agenda/${uid}/eventos`).where("inicio", ">", agora - 12 * H).where("inicio", "<", agora + 26 * H).get()).docs;
    for (const d of evs) {
      const e = d.data();
      if (e.origem !== "site" || e.status !== "agendado" || e.excluido) continue;
      const criado = e.criadoEm || 0;
      // Hora de cada lembrete. Dia todo: na véspera às 9h e no próprio dia às 7h.
      const marcas = e.diaTodo
        ? { lembrado1d: e.inicio - 15 * H, lembrado1h: e.inicio + 7 * H }
        : { lembrado1d: e.inicio - DIA, lembrado1h: e.inicio - H };
      const limite = e.diaTodo ? e.inicio + 12 * H : e.inicio;
      for (const [campo, quando] of Object.entries(marcas)) {
        if (e[campo] === e.inicio || agora < quando || agora >= limite || quando <= criado) continue;
        if (campo === "lembrado1d" && agora >= marcas.lembrado1h) continue; // já está na hora do outro
        const nome = e.titulo || e.cliente || "Agendamento";
        const hora = new Date(e.inicio).toLocaleTimeString("pt-BR", { timeZone: FUSO, hour: "2-digit", minute: "2-digit" });
        const corpo = {
          title: campo === "lembrado1d" ? `Amanhã: ${nome}` : (e.diaTodo ? `Hoje: ${nome}` : `Daqui a 1 hora: ${nome}`),
          body: [e.diaTodo ? "Dia todo" : (campo === "lembrado1d" ? `Amanhã às ${hora}` : `Às ${hora}`), e.titulo && e.cliente ? e.cliente : ""].filter(Boolean).join(" · "),
          url: `${SITE}agenda/#ev=${d.id}`, tag: "agenda-" + d.id
        };
        for (const ap of aparelhos[uid]) {
          const a = ap.data();
          try { await webpush.sendNotification({ endpoint: a.endpoint, keys: { p256dh: a.p256dh, auth: a.auth } }, JSON.stringify(corpo), { TTL: 3600, urgency: "high" }); enviados++; }
          catch (x) { if (x.statusCode === 404 || x.statusCode === 410) await ap.ref.delete().catch(() => {}); }
        }
        await d.ref.update({ [campo]: e.inicio });
      }
    }
  }
  return enviados;
}

async function main() {
  // O site mostra este e-mail para o técnico compartilhar a agenda com o robô.
  const pub = db.doc("config/agenda");
  if ((await pub.get()).data()?.robo !== SA.client_email) await pub.set({ robo: SA.client_email });

  const ligados = (await db.collection("agenda").get()).docs.filter(d => d.data().googleCal);
  let ok = 0, erro = 0;
  const total = { enviados: 0, apagados: 0, recebidos: 0, removidos: 0 };
  for (const d of ligados) {
    try {
      const c = await sincronizar(d.ref, d.data());
      for (const k in total) total[k] += c[k];
      ok++;
    } catch (e) {
      erro++;
      console.error(`Agenda: falha numa sincronização (${e.status || "?"} ${e.motivo || ""}).`);
      await d.ref.set({ googleEstado: { estado: "erro", msg: mensagemErro(e), em: Date.now() } }, { merge: true }).catch(() => {});
    }
  }
  console.log(`Agenda: ${ligados.length} ligada(s) ao Google (${ok} ok, ${erro} com problema). Para o Google: ${total.enviados} enviado(s), ${total.apagados} apagado(s). Do Google: ${total.recebidos} recebido(s), ${total.removidos} removido(s).`);
  const n = await lembretes();
  console.log(`Agenda: ${n} lembrete(s) enviado(s).`);
}

await main();
