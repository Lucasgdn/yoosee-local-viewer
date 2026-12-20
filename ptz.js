// Controle PTZ local via ONVIF (porta 5000) - sem dependencias externas.
// A camera (Gwell/Yoosee fw 40.1.22) aceita o ContinuousMove "simples"
// (sem Timeout/WS-Security/WS-Addressing) e para com o metodo Stop.
const net = require('net');

const SOAP = 'http://www.w3.org/2003/05/soap-envelope';
const WSA = 'http://schemas.xmlsoap.org/ws/2004/08/addressing';
const PTZ = 'http://www.onvif.org/ver20/ptz/wsdl';
const MEDIA = 'http://www.onvif.org/ver10/media/wsdl';
const SCHEMA = 'http://www.onvif.org/ver10/schema';

function escaparXml(v) {
  return String(v).replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));
}

function limitar(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.max(-1, Math.min(1, Math.round(n * 1000) / 1000));
}

function criarPtz(opcoes = {}) {
  const host = opcoes.host;
  const porta = opcoes.porta || 5000;
  const perfilPadrao = opcoes.perfil || 'IPCProfilesToken0';
  const tempoResposta = opcoes.tempoResposta || 3500;
  const pararEmMs = opcoes.pararEmMs || 1500; // parada automatica se o navegador cair
  const espacoEntreEnvios = opcoes.espacoEntreEnvios || 60;
  const log = typeof opcoes.log === 'function' ? opcoes.log : () => {};
  const aoParar = typeof opcoes.aoParar === 'function' ? opcoes.aoParar : null;

  let perfil = perfilPadrao;
  let perfilResolvido = Boolean(opcoes.perfil);
  let ultimoEnvio = 0;
  let timerParar = null;
  let pendente = null;
  let trabalhando = false;
  let precisaReiniciarVideo = false;

  // Envelope SOAP minimo aceito pela camera para PTZ (sem cabecalhos extras).
  function montarEnvelope(corpo) {
    return `<?xml version="1.0" encoding="UTF-8"?><s:Envelope xmlns:s="${SOAP}"><s:Body>${corpo}</s:Body></s:Envelope>`;
  }

  // Envelope com WS-Addressing, usado so para descobrir o perfil de midia.
  function montarEnvelopeMidia(corpo, acao) {
    const uri = `http://${host}:${porta}/onvif/media_service`;
    return `<s:Envelope xmlns:s="${SOAP}"><s:Header>`
      + `<a:Action xmlns:a="${WSA}">${acao}</a:Action>`
      + `<a:MessageID xmlns:a="${WSA}">urn:uuid:00000000-0000-4000-8000-000000000000</a:MessageID>`
      + `<a:To xmlns:a="${WSA}">${escaparXml(uri)}</a:To>`
      + `</s:Header><s:Body>${corpo}</s:Body></s:Envelope>`;
  }

  function postSoap(caminho, xml, acao, aceitarVazio = false) {
    return new Promise((resolve, reject) => {
      if (!host) { reject(new Error('camera nao configurada')); return; }
      const c = net.connect({ host, port: porta });
      let dados = Buffer.alloc(0);
      let terminado = false;
      const finalizar = (erro, valor) => {
        if (terminado) return;
        terminado = true;
        clearTimeout(relogio);
        c.destroy();
        if (erro) reject(erro); else resolve(valor);
      };
      const relogio = setTimeout(() => finalizar(new Error('camera nao respondeu (ONVIF)')), tempoResposta);
      c.on('connect', () => {
        c.write(`POST ${caminho} HTTP/1.1\r\nHost: ${host}:${porta}\r\n`
          + `Content-Type: application/soap+xml; charset=utf-8; action="${acao}"\r\n`
          + `SOAPAction: "${acao}"\r\n`
          + `Content-Length: ${Buffer.byteLength(xml)}\r\nConnection: close\r\n\r\n${xml}`);
      });
      c.on('data', (d) => {
        dados = Buffer.concat([dados, d]);
        if (dados.length > 256 * 1024) finalizar(new Error('resposta ONVIF grande demais'));
      });
      c.on('error', (e) => finalizar(new Error('ONVIF: ' + e.message)));
      c.on('close', () => {
        if (terminado) return;
        if (!dados.length) {
          // O Stop fecha a conexao sem responder; conexao vazia conta como sucesso.
          if (aceitarVazio) { finalizar(null, { status: '-', corpo: '' }); return; }
          finalizar(new Error('camera fechou a conexao ONVIF sem resposta'));
          return;
        }
        const txt = dados.toString('utf8');
        const i = txt.indexOf('\r\n\r\n');
        const cab = i >= 0 ? txt.slice(0, i) : txt;
        const corpo = i >= 0 ? txt.slice(i + 4) : '';
        const status = /^HTTP\/\d\.\d\s+(\d+)/.exec(cab);
        if (status && !/^2/.test(status[1])) { finalizar(new Error('ONVIF HTTP ' + status[1])); return; }
        if (/<(?:\w+:)?Fault[\s>]/i.test(corpo)) {
          const m = /<(?:\w+:)?(?:Text|Reason)[^>]*>([^<]+)</i.exec(corpo);
          finalizar(new Error('ONVIF falhou' + (m ? ': ' + m[1].trim() : '')));
          return;
        }
        finalizar(null, { status: status ? status[1] : '?', corpo });
      });
    });
  }

  async function descobrirPerfil() {
    const corpo = `<trt:GetProfiles xmlns:trt="${MEDIA}"/>`;
    const acao = `${MEDIA}/GetProfiles`;
    const xml = montarEnvelopeMidia(corpo, acao);
    const resp = await postSoap('/onvif/media_service', xml, acao);
    const m = /<(?:\w+:)?Profiles\b[^>]*\btoken="([^"]+)"/.exec(resp.corpo);
    if (m && m[1] !== perfil) {
      perfil = m[1];
      log(`[ptz] perfil ONVIF: ${perfil}`);
    }
    return perfil;
  }

  async function obterPerfil() {
    if (perfilResolvido) return perfil;
    perfilResolvido = true;
    try {
      await descobrirPerfil();
    } catch (e) {
      log(`[ptz] usando perfil padrao (${perfil}): ${e.message}`);
    }
    return perfil;
  }

  // Mantem no maximo um comando em andamento e um pendente (o mais novo vale).
  // Assim, se a camera demora para responder, os keepalives nao acumulam fila.
  function agendar(item) {
    return new Promise((resolve, reject) => {
      const novo = { ...item, resolve, reject };
      if (pendente) {
        const antigo = pendente;
        pendente = novo;
        antigo.resolve({ x: antigo.x || 0, y: antigo.y || 0, substituido: true });
      } else {
        pendente = novo;
      }
      if (!trabalhando) processar();
    });
  }

  async function processar() {
    if (trabalhando) return;
    trabalhando = true;
    try {
      while (pendente) {
        const item = pendente;
        pendente = null;
        try {
          const espera = Math.max(0, espacoEntreEnvios - (Date.now() - ultimoEnvio));
          if (espera) await new Promise((r) => setTimeout(r, espera));
          ultimoEnvio = Date.now();
          const r = await item.trabalho();
          item.resolve(r);
        } catch (e) {
          item.reject(e);
        } finally {
          if (item.parada) {
            const temMaisMovimento = pendente && !pendente.parada;
            if (precisaReiniciarVideo && !temMaisMovimento) {
              precisaReiniciarVideo = false;
              if (aoParar) { try { aoParar(); } catch {} }
            }
          }
        }
      }
    } finally {
      trabalhando = false;
      if (pendente) processar();
    }
  }

  async function enviarMovimento(x, y) {
    const token = await obterPerfil();
    const corpo = `<tptz:ContinuousMove xmlns:tptz="${PTZ}" xmlns:tt="${SCHEMA}">`
      + `<tptz:ProfileToken>${escaparXml(token)}</tptz:ProfileToken>`
      + `<tptz:Velocity><tt:PanTilt x="${x}" y="${y}"/></tptz:Velocity>`
      + `</tptz:ContinuousMove>`;
    const acao = `${PTZ}/ContinuousMove`;
    const xml = montarEnvelope(corpo);
    await postSoap('/onvif/ptz_service', xml, acao);
  }

  async function enviarParada() {
    const token = await obterPerfil();
    const corpo = `<tptz:Stop xmlns:tptz="${PTZ}" xmlns:tt="${SCHEMA}">`
      + `<tptz:ProfileToken>${escaparXml(token)}</tptz:ProfileToken>`
      + `<tptz:PanTilt>true</tptz:PanTilt><tptz:Zoom>true</tptz:Zoom>`
      + `</tptz:Stop>`;
    const acao = `${PTZ}/Stop`;
    const xml = montarEnvelope(corpo);
    await postSoap('/onvif/ptz_service', xml, acao, true);
  }

  function limparTimer() {
    if (timerParar) { clearTimeout(timerParar); timerParar = null; }
  }

  function parar() {
    limparTimer();
    return agendar({ parada: true, trabalho: enviarParada });
  }

  async function mover(cmd = {}) {
    const x = limitar(cmd.x);
    const y = limitar(cmd.y);
    if (x === 0 && y === 0) {
      await parar();
      return { x: 0, y: 0 };
    }
    limparTimer();
    precisaReiniciarVideo = true;
    timerParar = setTimeout(() => {
      timerParar = null;
      parar().catch(() => {});
    }, pararEmMs);
    await agendar({ x, y, trabalho: () => enviarMovimento(x, y) });
    return { x, y };
  }

  function fechar() {
    limparTimer();
  }

  return { mover, parar, fechar, descobrirPerfil };
}

module.exports = { criarPtz };
