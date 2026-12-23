// Robô de avisos do Keep financeiro.
// Roda de tempos em tempos (GitHub Actions). Procura notas novas da equipe e manda
// um aviso (Web Push) para os aparelhos de quem ativou os avisos no site.
// - Nota privada nunca gera aviso.
// - Quem escreveu a nota não recebe o próprio aviso.
// - Só notas escritas no site (importação do Keep não dispara aviso).
// Único segredo (variável de ambiente): FIREBASE_SERVICE_ACCOUNT (JSON da chave de serviço).
// O par de chaves dos avisos (VAPID) é criado pelo próprio robô na primeira vez:
// a privada fica em robo/vapid (nenhum membro lê) e a pública em config/avisos (o site lê).
import { initializeApp, cert } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import webpush from "web-push";

const SITE = "https://keep-financeiro.web.app/";
const FOLGA_MS = 15 * 60 * 1000; // procura um pouco para trás (relógio do celular adiantado/atrasado)

const { FIREBASE_SERVICE_ACCOUNT } = process.env;
if (!FIREBASE_SERVICE_ACCOUNT) {
  console.error("Falta o segredo FIREBASE_SERVICE_ACCOUNT (chave de serviço do Firebase).");
  process.exit(1);
}
initializeApp({ credential: cert(JSON.parse(FIREBASE_SERVICE_ACCOUNT)) });
const db = getFirestore();

async function chavesDosAvisos() {
  const ref = db.doc("robo/vapid");
  let k = (await ref.get()).data();
  if (!k?.publica || !k?.privada) {
    const novo = webpush.generateVAPIDKeys();
    k = { publica: novo.publicKey, privada: novo.privateKey, criadoEm: Date.now() };
    await ref.set(k);
    console.log("Par de chaves dos avisos criado.");
  }
  // O site lê a chave pública daqui para cadastrar os aparelhos.
  const pub = db.doc("config/avisos");
  if ((await pub.get()).data()?.vapid !== k.publica) await pub.set({ vapid: k.publica });
  return k;
}

// Mesmo filtro do site: esconde o que parece senha, token ou número de cartão.
function ocultarSegredos(t) {
  return t
    .replace(/((?:senha|password|pass|pwd|pin|token|chave|api[ _-]?key|secret)\s*[:=]?\s*)(\S+)/gi, "$1[oculto]")
    .replace(/\b(?:\d[ .-]?){13,19}\b/g, "[número oculto]");
}
const curto = (t, n) => (t.length > n ? t.slice(0, n - 1).trimEnd() + "…" : t);
function resumo(n) {
  const linhas = [n.titulo, n.texto, ...(n.itens || []).map(i => i.texto)].filter(Boolean).join("\n").replace(/\s+/g, " ").trim();
  if (linhas) return curto(ocultarSegredos(linhas), 140);
  if (n.imagens?.length) return "📷 Nota com imagem";
  if (n.videos?.length) return "🎬 Nota com vídeo";
  return "Nota nova";
}

async function main() {
  const k = await chavesDosAvisos();
  webpush.setVapidDetails("mailto:avisos@keep-financeiro.web.app", k.publica, k.privada);
  const estadoRef = db.doc("robo/avisos");
  const estado = (await estadoRef.get()).data();
  const agora = Date.now();
  if (!estado) {
    // Primeira vez: só marca o ponto de partida, para não avisar das notas antigas.
    await estadoRef.set({ ultimo: agora, avisadas: [] });
    console.log("Primeira execução: ponto de partida gravado.");
    return;
  }
  const avisadas = new Set(estado.avisadas || []);
  const snap = await db.collection("notas").where("criadoEm", ">", (estado.ultimo || agora) - FOLGA_MS).get();
  const novas = snap.docs.map(d => ({ id: d.id, ...d.data() }))
    .filter(n => n.privada === false && n.origem === "site" && !avisadas.has(n.id))
    .sort((a, b) => a.criadoEm - b.criadoEm);
  console.log(`Notas novas da equipe: ${novas.length}`);
  const cadastrados = (await db.collection("avisosPush").get()).docs;
  console.log(`Aparelhos com avisos ligados: ${cadastrados.length} (de ${new Set(cadastrados.map(a => a.data().uid)).size} pessoa(s)).`);
  // Teste pedido pelo botão "Testar aviso" do site (últimos 10 minutos, uma vez por pedido).
  for (const ap of cadastrados) {
    const a = ap.data();
    if (!a.testeEm || agora - a.testeEm > 10 * 60 * 1000 || (a.testeFeito || 0) >= a.testeEm) continue;
    try {
      await webpush.sendNotification({ endpoint: a.endpoint, keys: { p256dh: a.p256dh, auth: a.auth } },
        JSON.stringify({ title: "Teste do Keep financeiro", body: "Se você está vendo isto, os avisos de nota nova chegam neste aparelho. ✅", url: SITE, tag: "teste" }),
        { TTL: 600, urgency: "high" });
      console.log("Aviso de teste enviado.");
    } catch (e) { console.error("Teste falhou:", e.statusCode || ""); }
    await ap.ref.update({ testeFeito: agora });
  }
  if (!novas.length) {
    await estadoRef.update({ conferidoEm: agora });
    return;
  }

  const membros = {};
  for (const d of (await db.collection("membros").get()).docs) membros[d.id] = d.data();
  const nome = id => (membros[id]?.nome || "Um colega").split(" ")[0];

  const aparelhos = cadastrados;
  const autores = new Set(novas.map(n => n.autorId));
  console.log(`Autores das notas novas: ${autores.size}. Aparelhos que são só dos autores (não recebem o próprio aviso): ${aparelhos.filter(a => novas.every(n => n.autorId === a.data().uid)).length}.`);
  let enviados = 0, removidos = 0, falhas = 0;
  for (const ap of aparelhos) {
    const a = ap.data();
    const paraEle = novas.filter(n => n.autorId !== a.uid);
    if (!paraEle.length) continue;
    const um = paraEle.length === 1 ? paraEle[0] : null;
    const corpo = {
      title: um ? `Nota nova de ${nome(um.autorId)}` : `${paraEle.length} notas novas no Keep financeiro`,
      body: um ? resumo(um) : paraEle.slice(-3).map(n => `${nome(n.autorId)}: ${curto(resumo(n), 60)}`).join("\n"),
      url: SITE,
      tag: um ? "nota-" + um.id : "notas-novas"
    };
    try {
      await webpush.sendNotification({ endpoint: a.endpoint, keys: { p256dh: a.p256dh, auth: a.auth } }, JSON.stringify(corpo), { TTL: 6 * 3600, urgency: "high" });
      enviados++;
    } catch (e) {
      if (e.statusCode === 404 || e.statusCode === 410) { await ap.ref.delete(); removidos++; }
      else { falhas++; console.error("Falha ao avisar um aparelho:", e.statusCode || "", e.body || e.message); }
    }
  }
  const lista = [...avisadas, ...novas.map(n => n.id)].slice(-200);
  const ultimo = Math.max(estado.ultimo || 0, ...novas.map(n => n.criadoEm || 0));
  await estadoRef.set({ ultimo, avisadas: lista, conferidoEm: agora });
  console.log(`Avisos enviados: ${enviados}. Aparelhos que saíram: ${removidos}. Falhas: ${falhas}.`);
}

await main();
