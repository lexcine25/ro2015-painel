"use strict";
/* Painel RO2015 STREAMING — backend.
   Serve o painel, guarda o login do Alex (hash) e faz proxy autenticado
   para a API do AzuraCast. A chave da API NUNCA fica no código nem no
   navegador: ela vem só da variável de ambiente AZURACAST_API_KEY. */
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const PAINEL_CODIGO = process.env.PAINEL_CODIGO || "";
const AZURA_URL = (process.env.AZURACAST_URL || "https://perch-26293.masterdaweb.net").replace(/\/$/, "");
const AZURA_KEY = process.env.AZURACAST_API_KEY || "";
const STATION_ID = process.env.AZURACAST_STATION_ID || "1";
const SHORT_NAME = process.env.AZURACAST_SHORT_NAME || "radiooliveira2015_";
const DB_FILE = path.join(DATA_DIR, "painel.json");
const MAX_UPLOAD = 60 * 1024 * 1024; // 60 MB por música

fs.mkdirSync(DATA_DIR, { recursive: true });

/* ---------- banco simples em arquivo (volume) ---------- */
function lerDB() {
  try { return JSON.parse(fs.readFileSync(DB_FILE, "utf8")); }
  catch { return { conta: null, sessoes: {}, tentativas: {} }; }
}
function salvarDB(db) {
  const tmp = DB_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DB_FILE);
}
let db = lerDB();

/* ---------- senha com hash (scrypt) ---------- */
function hashSenha(senha) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(senha, salt, 64).toString("hex");
  return salt + ":" + hash;
}
function conferirSenha(senha, guardado) {
  if (!guardado || !guardado.includes(":")) return false;
  const [salt, hash] = guardado.split(":");
  const teste = crypto.scryptSync(senha, salt, 64);
  const esperado = Buffer.from(hash, "hex");
  return teste.length === esperado.length && crypto.timingSafeEqual(teste, esperado);
}
function novoToken() { return crypto.randomBytes(32).toString("hex"); }
function hashToken(t) { return crypto.createHash("sha256").update(t).digest("hex"); }

function criarSessao(res) {
  const token = novoToken();
  db.sessoes[hashToken(token)] = { criado: Date.now() };
  salvarDB(db);
  res.setHeader("Set-Cookie",
    "painel_sessao=" + token + "; HttpOnly; Path=/; SameSite=Lax; Max-Age=" + (30 * 24 * 3600) +
    (process.env.NODE_ENV === "production" ? "; Secure" : ""));
}
function sessaoValida(req) {
  const cookie = req.headers.cookie || "";
  const m = cookie.match(/painel_sessao=([a-f0-9]{64})/);
  if (!m) return false;
  const s = db.sessoes[hashToken(m[1])];
  return !!(s && Date.now() - s.criado < 30 * 24 * 3600 * 1000);
}

/* ---------- respostas ---------- */
function json(res, status, obj) {
  const corpo = JSON.stringify(obj);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(corpo);
}
function lerCorpo(req, limite) {
  return new Promise((resolve, reject) => {
    const partes = []; let total = 0;
    req.on("data", c => {
      total += c.length;
      if (total > limite) { reject(new Error("arquivo grande demais")); req.destroy(); return; }
      partes.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(partes)));
    req.on("error", reject);
  });
}
async function lerJSON(req) {
  const buf = await lerCorpo(req, 1024 * 1024);
  if (!buf.length) return {};
  return JSON.parse(buf.toString("utf8"));
}

/* ---------- proxy AzuraCast ---------- */
async function azura(metodo, rota, corpo) {
  if (!AZURA_KEY) {
    const e = new Error("A chave de ligação com o servidor ainda não foi colocada. Cole a chave AZURACAST_API_KEY no Railway para ativar esta função.");
    e.status = 503; throw e;
  }
  let r;
  try {
    r = await fetch(AZURA_URL + rota, {
      method: metodo,
      headers: { "X-API-Key": AZURA_KEY, "Content-Type": "application/json", "Accept": "application/json" },
      body: corpo === undefined ? undefined : JSON.stringify(corpo),
      signal: AbortSignal.timeout(30000)
    });
  } catch (err) {
    const e = new Error("Não consegui falar com o servidor da rádio agora. Tente de novo em instantes.");
    e.status = 502; throw e;
  }
  const texto = await r.text();
  let dados = null;
  try { dados = texto ? JSON.parse(texto) : null; } catch { dados = { bruto: texto.slice(0, 500) }; }
  if (!r.ok) {
    const msg = (dados && (dados.message || dados.error)) || ("O servidor respondeu com erro " + r.status + ".");
    const e = new Error(msg); e.status = r.status >= 400 && r.status < 500 ? r.status : 502; throw e;
  }
  return dados;
}
const S = "/api/station/" + STATION_ID;

/* ---------- hora certa e vinhetas ----------
   A hora certa são 24 playlists "Hora Certa 00h".."Hora Certa 23h".
   As novas são once_per_x_songs (fala a cada X músicas, cada uma só na
   sua hora); as antigas once_per_hour (virada da hora) podem duplicar.
   A playlist "Vinhetas" também é once_per_x_songs. */
const RE_HORA_CERTA = /^hora certa (\d{2})h$/i;
const RE_VINHETAS = /^vinhetas$/i;
/* Campos editáveis da playlist (formulário/API do AzuraCast). Ao atualizar,
   buscamos a playlist e devolvemos estes campos como estão, mudando só o
   necessário — assim agendamento, tipo e opções nunca se perdem. */
const CAMPOS_PLAYLIST = [
  "name", "description", "type", "source", "order", "weight", "priority",
  "is_enabled", "is_jingle", "play_per_songs", "play_per_minutes",
  "play_per_hour_minute", "backend_options", "avoid_duplicates",
  "include_in_requests", "include_in_on_demand", "include_in_automation",
  "preserve_queue_on_restart", "remote_url", "remote_type", "remote_buffer",
  "remote_timeout", "schedule_items"
];
async function listarPlaylists() {
  const lista = await azura("GET", S + "/playlists");
  if (!Array.isArray(lista)) {
    const e = new Error("O servidor respondeu de um jeito inesperado ao listar as playlists.");
    e.status = 502; throw e;
  }
  return lista;
}
function classificarPlaylists(lista) {
  const hora = lista.filter(p => RE_HORA_CERTA.test(String(p.name || "").trim()));
  const novas = hora.filter(p => p.type === "once_per_x_songs");
  const antigas = hora.filter(p => p.type === "once_per_hour");
  const vinhetasTodas = lista.filter(p => RE_VINHETAS.test(String(p.name || "").trim()));
  const vinhetas = vinhetasTodas.find(p => p.type === "once_per_x_songs") || vinhetasTodas[0] || null;
  return { hora, novas, antigas, vinhetas };
}
function resumoFrequencia(playlists) {
  if (!playlists.length) return { frequencia: null, ligada: false, divergentes: false };
  const freqs = [...new Set(playlists.map(p => Number(p.play_per_songs) || 0))];
  return {
    frequencia: freqs.length === 1 ? freqs[0] : null,
    ligada: playlists.every(p => !!p.is_enabled),
    algumaLigada: playlists.some(p => !!p.is_enabled),
    divergentes: freqs.length > 1
  };
}
async function atualizarPlaylist(id, mudancas) {
  const atual = await azura("GET", S + "/playlist/" + id);
  const corpo = {};
  for (const campo of CAMPOS_PLAYLIST)
    if (atual && atual[campo] !== undefined) corpo[campo] = atual[campo];
  Object.assign(corpo, mudancas);
  return azura("PUT", S + "/playlist/" + id, corpo);
}
function lerFrequencia(b) {
  const frequencia = Number(b.frequencia);
  if (!Number.isInteger(frequencia) || frequencia < 1 || frequencia > 100) return null;
  return frequencia;
}

/* ---------- rotas da API do painel ---------- */
async function api(req, res, url) {
  const rota = url.pathname;

  if (rota === "/api/painel/status" && req.method === "GET") {
    return json(res, 200, {
      ok: true,
      contaCriada: !!db.conta,
      logado: sessaoValida(req),
      chaveLigada: !!AZURA_KEY,
      estacao: SHORT_NAME
    });
  }

  /* Primeiro acesso: cria a conta do Alex com o código de segurança */
  if (rota === "/api/painel/criar-conta" && req.method === "POST") {
    if (db.conta) return json(res, 409, { erro: "A conta já foi criada. Entre com sua porta/e-mail e senha." });
    if (!PAINEL_CODIGO) return json(res, 503, { erro: "O código de segurança (PAINEL_CODIGO) ainda não foi configurado no servidor." });
    const b = await lerJSON(req);
    const porta = String(b.porta || "").trim().toLowerCase();
    const senha = String(b.senha || "");
    if (!porta || senha.length < 6) return json(res, 400, { erro: "Preencha a porta/e-mail e uma senha com pelo menos 6 caracteres." });
    if (String(b.codigo || "") !== PAINEL_CODIGO) return json(res, 403, { erro: "Código de segurança errado. Confira o código que a Muse te passou." });
    db.conta = { porta, senhaHash: hashSenha(senha), criadaEm: new Date().toISOString() };
    salvarDB(db);
    criarSessao(res);
    return json(res, 201, { ok: true, mensagem: "Conta criada. Bem-vindo ao painel RO2015 STREAMING!" });
  }

  if (rota === "/api/painel/entrar" && req.method === "POST") {
    if (!db.conta) return json(res, 409, { erro: "Primeiro acesso: crie sua conta com o código de segurança.", primeiroAcesso: true });
    const ip = req.socket.remoteAddress || "?";
    const t = db.tentativas[ip] || { n: 0, ate: 0 };
    if (t.ate > Date.now()) return json(res, 429, { erro: "Muitas tentativas. Espere 15 minutos e tente de novo." });
    const b = await lerJSON(req);
    const porta = String(b.porta || "").trim().toLowerCase();
    const senha = String(b.senha || "");
    if (porta !== db.conta.porta || !conferirSenha(senha, db.conta.senhaHash)) {
      t.n += 1;
      if (t.n >= 5) { t.ate = Date.now() + 15 * 60 * 1000; t.n = 0; }
      db.tentativas[ip] = t; salvarDB(db);
      return json(res, 401, { erro: "Porta/e-mail ou senha errados. Confira e tente de novo." });
    }
    delete db.tentativas[ip]; salvarDB(db);
    criarSessao(res);
    return json(res, 200, { ok: true });
  }

  /* Recuperação: código de segurança + nova senha (nunca só e-mail) */
  if (rota === "/api/painel/recuperar" && req.method === "POST") {
    if (!db.conta) return json(res, 409, { erro: "Ainda não há conta criada neste painel." });
    if (!PAINEL_CODIGO) return json(res, 503, { erro: "O código de segurança (PAINEL_CODIGO) ainda não foi configurado no servidor." });
    const b = await lerJSON(req);
    if (String(b.codigo || "") !== PAINEL_CODIGO) return json(res, 403, { erro: "Código de segurança errado. Peça o código para a Muse no chat." });
    const senha = String(b.senha || "");
    if (senha.length < 6) return json(res, 400, { erro: "A nova senha precisa de pelo menos 6 caracteres." });
    db.conta.senhaHash = hashSenha(senha);
    db.sessoes = {};
    salvarDB(db);
    criarSessao(res);
    return json(res, 200, { ok: true, mensagem: "Senha trocada. Você já está dentro do painel." });
  }

  if (rota === "/api/painel/sair" && req.method === "POST") {
    const m = (req.headers.cookie || "").match(/painel_sessao=([a-f0-9]{64})/);
    if (m) { delete db.sessoes[hashToken(m[1])]; salvarDB(db); }
    res.setHeader("Set-Cookie", "painel_sessao=; HttpOnly; Path=/; Max-Age=0");
    return json(res, 200, { ok: true });
  }

  /* Now playing é público no AzuraCast; passa pelo proxy sem chave */
  if (rota === "/api/painel/agora" && req.method === "GET") {
    try {
      const r = await fetch(AZURA_URL + "/api/nowplaying/" + encodeURIComponent(SHORT_NAME),
        { signal: AbortSignal.timeout(15000) });
      if (!r.ok) return json(res, 502, { erro: "O servidor da rádio não respondeu agora (" + r.status + ")." });
      return json(res, 200, await r.json());
    } catch {
      return json(res, 502, { erro: "Não consegui falar com o servidor da rádio agora." });
    }
  }

  /* Daqui pra baixo: só logado */
  if (!sessaoValida(req)) return json(res, 401, { erro: "Entre no painel para usar esta função." });

  try {
    if (rota === "/api/painel/pular" && req.method === "POST")
      return json(res, 200, { ok: true, resultado: await azura("POST", S + "/backend/skip") });

    if (rota === "/api/painel/reiniciar" && req.method === "POST") {
      const b = await lerJSON(req);
      const alvo = { tudo: "/restart", autodj: "/backend/restart", streaming: "/frontend/restart" }[b.alvo || "tudo"];
      if (!alvo) return json(res, 400, { erro: "Alvo de reinício desconhecido." });
      return json(res, 200, { ok: true, resultado: await azura("POST", S + alvo) });
    }
    if (rota === "/api/painel/desligar" && req.method === "POST") {
      const b = await lerJSON(req);
      const alvo = { autodj: "/backend/stop", streaming: "/frontend/stop" }[b.alvo];
      if (!alvo) return json(res, 400, { erro: "Diga o que desligar: autodj ou streaming." });
      return json(res, 200, { ok: true, resultado: await azura("POST", S + alvo) });
    }
    if (rota === "/api/painel/ligar" && req.method === "POST") {
      const b = await lerJSON(req);
      const alvo = { autodj: "/backend/start", streaming: "/frontend/start" }[b.alvo];
      if (!alvo) return json(res, 400, { erro: "Diga o que ligar: autodj ou streaming." });
      return json(res, 200, { ok: true, resultado: await azura("POST", S + alvo) });
    }
    if (rota === "/api/painel/status-servidor" && req.method === "GET")
      return json(res, 200, await azura("GET", S + "/status"));

    if (rota === "/api/painel/playlists" && req.method === "GET")
      return json(res, 200, await azura("GET", S + "/playlists"));
    if (rota === "/api/painel/playlists" && req.method === "POST") {
      const b = await lerJSON(req);
      const nome = String(b.nome || "").trim();
      if (!nome) return json(res, 400, { erro: "Dê um nome para a playlist." });
      return json(res, 201, await azura("POST", S + "/playlists", { name: nome }));
    }
    const mPlaylist = rota.match(/^\/api\/painel\/playlists\/(\d+)\/(toggle|reshuffle)$/);
    if (mPlaylist && req.method === "POST")
      return json(res, 200, await azura("POST", S + "/playlist/" + mPlaylist[1] + "/" + mPlaylist[2]));

    /* Hora certa e vinhetas: leitura da frequência atual */
    if (rota === "/api/painel/hora-certa-vinhetas" && req.method === "GET") {
      const { novas, antigas, vinhetas } = classificarPlaylists(await listarPlaylists());
      const hc = resumoFrequencia(novas);
      return json(res, 200, {
        horaCerta: {
          encontradas: novas.length,
          antigas: antigas.length,
          frequencia: hc.frequencia,
          ligada: hc.ligada,
          algumaLigada: !!hc.algumaLigada,
          divergentes: hc.divergentes
        },
        vinhetas: vinhetas ? {
          encontrada: true,
          frequencia: Number(vinhetas.play_per_songs) || 0,
          ligada: !!vinhetas.is_enabled
        } : { encontrada: false, frequencia: null, ligada: false }
      });
    }

    /* Mudar frequência/ligar-desligar a hora certa (as 24 playlists novas) */
    if (rota === "/api/painel/hora-certa" && req.method === "POST") {
      const b = await lerJSON(req);
      const frequencia = lerFrequencia(b);
      if (frequencia === null)
        return json(res, 400, { erro: "Escolha a cada quantas músicas a hora certa fala (de 1 a 100)." });
      const ligada = b.ligada !== false;
      const { novas } = classificarPlaylists(await listarPlaylists());
      if (!novas.length)
        return json(res, 409, { erro: "Não achei as playlists novas da hora certa (a cada X músicas) no servidor. Importe primeiro o arquivo da hora certa a cada 5 músicas." });
      let feitas = 0; const falhas = [];
      for (const p of novas) {
        try {
          await atualizarPlaylist(p.id, { type: "once_per_x_songs", play_per_songs: frequencia, is_enabled: ligada });
          feitas++;
        } catch (err) { falhas.push(p.name + ": " + err.message); }
      }
      if (falhas.length)
        return json(res, 502, {
          erro: "Consegui atualizar " + feitas + " de " + novas.length + " playlists da hora certa. Falhou: " + falhas.join(" · "),
          atualizadas: feitas, total: novas.length
        });
      return json(res, 200, {
        ok: true, atualizadas: feitas, frequencia, ligada,
        mensagem: ligada
          ? "Hora certa salva: fala a cada " + frequencia + " músicas."
          : "Hora certa desligada. A frequência ficou guardada em " + frequencia + " músicas."
      });
    }

    /* Limpeza: apaga SÓ as Hora Certa antigas (once_per_hour) que já têm
       substituta nova com o mesmo nome. Nunca mexe em grade nem Vinhetas. */
    if (rota === "/api/painel/hora-certa/arrumar" && req.method === "POST") {
      const b = await lerJSON(req);
      if (b.confirmar !== true)
        return json(res, 400, { erro: "Confirme para apagar as playlists antigas da hora certa." });
      const { novas, antigas } = classificarPlaylists(await listarPlaylists());
      if (!antigas.length)
        return json(res, 200, { ok: true, apagadas: 0, mensagem: "Não há playlists antigas da hora certa. Está tudo arrumado." });
      const nomesNovos = new Set(novas.map(p => String(p.name).trim().toLowerCase()));
      const paraApagar = antigas.filter(p => nomesNovos.has(String(p.name).trim().toLowerCase()));
      const mantidas = antigas.length - paraApagar.length;
      if (!paraApagar.length)
        return json(res, 409, { erro: "As playlists antigas ainda não têm substituta nova no servidor, então não apaguei nada. Importe primeiro o arquivo da hora certa a cada 5 músicas." });
      let apagadas = 0; const falhas = [];
      for (const p of paraApagar) {
        try { await azura("DELETE", S + "/playlist/" + p.id); apagadas++; }
        catch (err) { falhas.push(p.name + ": " + err.message); }
      }
      if (falhas.length)
        return json(res, 502, {
          erro: "Apaguei " + apagadas + " de " + paraApagar.length + " playlists antigas. Falhou: " + falhas.join(" · "),
          apagadas, total: paraApagar.length
        });
      return json(res, 200, {
        ok: true, apagadas, mantidas,
        mensagem: "Pronto: apaguei " + apagadas + " playlists antigas da hora certa (virada da hora)." +
          (mantidas ? " Mantive " + mantidas + " sem substituta nova." : " Ficaram só as novas, a cada X músicas.")
      });
    }

    /* Mudar frequência/ligar-desligar as vinhetas */
    if (rota === "/api/painel/vinhetas" && req.method === "POST") {
      const b = await lerJSON(req);
      const frequencia = lerFrequencia(b);
      if (frequencia === null)
        return json(res, 400, { erro: "Escolha a cada quantas músicas a vinheta toca (de 1 a 100)." });
      const ligada = b.ligada !== false;
      const { vinhetas } = classificarPlaylists(await listarPlaylists());
      if (!vinhetas)
        return json(res, 409, { erro: "Não achei a playlist \"Vinhetas\" no servidor." });
      await atualizarPlaylist(vinhetas.id, { type: "once_per_x_songs", play_per_songs: frequencia, is_enabled: ligada });
      return json(res, 200, {
        ok: true, frequencia, ligada,
        mensagem: ligada
          ? "Vinhetas salvas: toca uma a cada " + frequencia + " músicas."
          : "Vinhetas desligadas. A frequência ficou guardada em " + frequencia + " músicas."
      });
    }

    if (rota === "/api/painel/arquivos" && req.method === "GET") {
      const dir = url.searchParams.get("pasta") || "";
      const q = dir ? "?currentDirectory=" + encodeURIComponent(dir) : "";
      return json(res, 200, await azura("GET", S + "/files/list" + q));
    }
    if (rota === "/api/painel/pastas" && req.method === "GET")
      return json(res, 200, await azura("GET", S + "/files/directories"));

    if (rota === "/api/painel/ouvintes" && req.method === "GET")
      return json(res, 200, await azura("GET", S + "/listeners"));

    /* Upload: navegador manda o arquivo cru; aqui vira o JSON que o
       AzuraCast espera em POST /station/{id}/files {path, file(base64)} */
    if (rota === "/api/painel/enviar-musica" && req.method === "POST") {
      const nome = path.basename(String(url.searchParams.get("nome") || "musica.mp3"));
      const pasta = String(url.searchParams.get("pasta") || "").replace(/\.\./g, "").replace(/^\/+|\/+$/g, "");
      if (!/\.(mp3|m4a|aac|ogg|flac|wav)$/i.test(nome))
        return json(res, 400, { erro: "Envie um arquivo de música (MP3, M4A, AAC, OGG, FLAC ou WAV)." });
      const buf = await lerCorpo(req, MAX_UPLOAD);
      if (!buf.length) return json(res, 400, { erro: "O arquivo chegou vazio." });
      const destino = pasta ? pasta + "/" + nome : nome;
      const resultado = await azura("POST", S + "/files", { path: destino, file: buf.toString("base64") });
      return json(res, 201, { ok: true, arquivo: resultado });
    }

    /* Atribuir arquivo(s) a playlist(s): PUT /station/{id}/file/{mediaId} */
    if (rota === "/api/painel/atribuir" && req.method === "POST") {
      const b = await lerJSON(req);
      const mediaId = Number(b.arquivoId);
      const playlists = (Array.isArray(b.playlists) ? b.playlists : []).map(Number).filter(n => n > 0);
      if (!mediaId || !playlists.length)
        return json(res, 400, { erro: "Escolha o arquivo e pelo menos uma playlist." });
      const atual = await azura("GET", S + "/file/" + mediaId);
      const atuais = (atual.playlists || []).map(p => (typeof p === "object" ? p.id : p));
      const todas = [...new Set([...atuais, ...playlists])];
      const resultado = await azura("PUT", S + "/file/" + mediaId, { playlists: todas });
      return json(res, 200, { ok: true, arquivo: resultado });
    }

    return json(res, 404, { erro: "Rota não encontrada." });
  } catch (err) {
    return json(res, err.status || 500, { erro: err.message || "Erro inesperado." });
  }
}

/* ---------- arquivos do painel ---------- */
const ESTATICOS = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/index.html": ["index.html", "text/html; charset=utf-8"],
  "/logo-ro2015.webp": ["logo-ro2015.webp", "image/webp"],
  "/logo.png": ["logo.png", "image/png"]
};

const servidor = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname.startsWith("/api/painel/")) return await api(req, res, url);
    const est = ESTATICOS[url.pathname];
    if (est && req.method === "GET") {
      const arquivo = path.join(__dirname, est[0]);
      if (fs.existsSync(arquivo)) {
        res.writeHead(200, { "Content-Type": est[1], "Cache-Control": est[0].endsWith(".html") ? "no-cache" : "public, max-age=86400" });
        return fs.createReadStream(arquivo).pipe(res);
      }
    }
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Não encontrado.");
  } catch (err) {
    json(res, 500, { erro: "Erro no servidor do painel." });
  }
});

servidor.listen(PORT, () => {
  console.log("Painel RO2015 STREAMING no ar na porta " + PORT);
  console.log("Conta criada:", !!db.conta, "| Chave AzuraCast ligada:", !!AZURA_KEY);
});
