// Visualizador de camera IP - sem dependencias (so Node + ffmpeg)
// Uso: node server.js          (camera real, conforme config.json)
//      node server.js --test   (video de teste, para conferir o sistema)
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { startProxy } = require('./rtsp-proxy');
const { criarPtz } = require('./ptz');

const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
const TESTE = process.argv.includes('--test');
const FFMPEG = path.resolve(__dirname, cfg.ffmpeg || 'bin/ffmpeg/bin/ffmpeg.exe');
const PORTA = cfg.porta || 8090;
const ALTURA = cfg.altura || 720;
const QUALIDADE = String(cfg.qualidade || 5);
const CAMERA_HOST = cfg.cameraHost || cfg.host || '192.168.1.50';
const CAMERA_PORT = cfg.cameraPort || cfg.portaRtsp || 554;
const CAMINHO = cfg.caminho || '/onvif1';
const USUARIO = cfg.usuario || 'admin';
const SENHA = cfg.senha || '';
const PROXY_PORT = cfg.proxyPort || 8554;
const PTZ = TESTE ? null : criarPtz({
  host: CAMERA_HOST,
  porta: cfg.onvifPort || 5000,
  perfil: cfg.ptzPerfil || '',
  log: (m) => console.log(m),
  aoParar: () => {
    // O stream continua ao vivo apos o Stop; nao precisa reiniciar o ffmpeg.
  }
});
if (!fs.existsSync(FFMPEG)) {
  console.error(`[erro] ffmpeg nao encontrado em ${FFMPEG}`);
  process.exit(1);
}

let clientes = new Set();   // respostas MJPEG abertas
let ultimoFrame = null;     // ultimo JPEG recebido
let ultimoFrameEm = 0;
let processo = null;
let parando = false;
let buffer = Buffer.alloc(0);
let erros = [];             // ultimas linhas do stderr do ffmpeg
let recebeuFrame = false;
let atrasoReinicio = 3000;
const LIXO = /^(configuration:|built with|lib|ffmpeg version|Stream #|Metadata:|title\s*:|encoder|Side data:|CPB properties|Input #|Output #|Duration:|Press \[q\])/i;

// URL real da camera (so para exibir no log/status, com a senha oculta)
function urlCamera() {
  if (cfg.url) return cfg.url;
  return `rtsp://${USUARIO}:${SENHA}@${CAMERA_HOST}:${CAMERA_PORT}${CAMINHO}`;
}
// URL que o ffmpeg usa: passa pelo proxy local, que reescreve o Authorization
function urlRtsp() {
  if (cfg.url) return cfg.url;
  const u = encodeURIComponent(USUARIO);
  const s = encodeURIComponent(SENHA);
  return `rtsp://${u}:${s}@127.0.0.1:${PROXY_PORT}${CAMINHO}`;
}
function ocultar(url) {
  return url.replace(/\/\/[^@]*@/, '//***@');
}

const SOI = Buffer.from([0xff, 0xd8]);
const EOI = Buffer.from([0xff, 0xd9]);

function argumentos() {
  const fonte = TESTE
    ? ['-f', 'lavfi', '-re', '-i', 'testsrc=size=1280x720:rate=15']
    : ['-rtsp_transport', 'tcp', '-timeout', '10000000', '-i', urlRtsp()];
  return [
    ...fonte,
    '-nostats',
    '-an',
    '-vf', `scale=-2:${ALTURA}`,
    '-q:v', QUALIDADE,
    '-f', 'image2pipe',
    '-vcodec', 'mjpeg',
    '-'
  ];
}

function iniciar() {
  if (parando) return;
  recebeuFrame = false;
  const args = argumentos();
  console.log(`[ffmpeg] ${TESTE ? 'MODO TESTE (testsrc)' : `via proxy ${ocultar(urlRtsp())} -> camera ${ocultar(urlCamera())}`}`);
  processo = spawn(FFMPEG, args, { windowsHide: true });

  processo.stdout.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (true) {
      const inicio = buffer.indexOf(SOI);
      if (inicio < 0) { buffer = Buffer.alloc(0); break; }
      const fim = buffer.indexOf(EOI, inicio + 2);
      if (fim < 0) {
        if (inicio > 0) buffer = buffer.subarray(inicio);
        break;
      }
      const frame = buffer.subarray(inicio, fim + 2);
      buffer = buffer.subarray(fim + 2);
      ultimoFrame = frame;
      ultimoFrameEm = Date.now();
      if (!recebeuFrame) { recebeuFrame = true; atrasoReinicio = 3000; }
      for (const res of clientes) {
        try {
          res.write(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${frame.length}\r\n\r\n`);
          res.write(frame);
          res.write('\r\n');
        } catch { clientes.delete(res); }
      }
    }
  });

  let restoStderr = '';
  processo.stderr.on('data', (d) => {
    const partes = (restoStderr + d.toString()).split(/[\r\n]+/);
    restoStderr = partes.pop() || '';
    if (restoStderr.length > 400) restoStderr = '';
    for (const bruta of partes) {
      const linha = bruta.trim();
      if (!linha || linha.length > 220 || LIXO.test(linha) || /^frame=/.test(linha)) continue;
      erros.push(linha);
      if (erros.length > 40) erros.shift();
    }
  });

  processo.on('exit', (code) => {
    if (parando) return;
    if (!recebeuFrame) atrasoReinicio = Math.min(Math.round(atrasoReinicio * 1.5), 30000);
    console.log(`[ffmpeg] saiu (codigo ${code}), reiniciando em ${atrasoReinicio / 1000}s...`);
    setTimeout(iniciar, atrasoReinicio);
  });
}

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.ico': 'image/x-icon' };

function lerCorpoJson(req, limite = 2048) {
  return new Promise((resolve, reject) => {
    let dados = '';
    let acabado = false;
    req.setEncoding('utf8');
    req.on('data', (c) => {
      if (acabado) return;
      dados += c;
      if (dados.length > limite) {
        acabado = true;
        reject(new Error('corpo grande demais'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (acabado) return;
      acabado = true;
      if (!dados.trim()) { resolve({}); return; }
      try { resolve(JSON.parse(dados)); } catch { reject(new Error('JSON invalido')); }
    });
    req.on('error', (e) => {
      if (acabado) return;
      acabado = true;
      reject(e);
    });
  });
}

const ptzSeqPorSessao = new Map();

const servidor = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];

  if (url === '/' || url === '/index.html') {
    const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'));
    res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' });
    return res.end(html);
  }

  if (url === '/stream') {
    res.writeHead(200, {
      'Content-Type': 'multipart/x-mixed-replace; boundary=frame',
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      'Connection': 'close',
      'Pragma': 'no-cache'
    });
    clientes.add(res);
    req.on('close', () => clientes.delete(res));
    return;
  }

  if (url === '/snapshot') {
    if (!ultimoFrame) { res.writeHead(503); return res.end('sem imagem ainda'); }
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': ultimoFrame.length });
    return res.end(ultimoFrame);
  }

  if (url === '/status') {
    const online = ultimoFrameEm && Date.now() - ultimoFrameEm < 5000;
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({
      nome: cfg.nome,
      fonte: TESTE ? 'teste' : ocultar(urlCamera()),
      online,
      ultimoFrameEm: ultimoFrameEm || null,
      espectadores: clientes.size,
      erros: erros.slice(-6)
    }));
  }

  if (url === '/ptz' && req.method === 'POST') {
    const responder = (codigo, corpo) => {
      if (res.writableEnded) return;
      res.writeHead(codigo, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(corpo));
    };
    if (!PTZ) { responder(503, { ok: false, erro: 'PTZ indisponivel no modo teste' }); return; }
    lerCorpoJson(req)
      .then((dados) => {
        // Descarta pedidos que chegaram fora de ordem (ex.: keepalive antigo depois do Stop).
        const seq = Number(dados && dados.seq);
        if (Number.isFinite(seq) && seq > 0) {
          const sessao = String((dados && dados.sessao) || 'padrao');
          const anterior = ptzSeqPorSessao.get(sessao) || 0;
          if (seq <= anterior) return { x: 0, y: 0, ignorado: true };
          if (ptzSeqPorSessao.size > 200) ptzSeqPorSessao.clear();
          ptzSeqPorSessao.set(sessao, seq);
        }
        return PTZ.mover({ x: dados.x, y: dados.y });
      })
      .then((mov) => responder(200, { ok: true, ...mov }))
      .catch((e) => {
        const doCorpo = e.message === 'JSON invalido' || e.message === 'corpo grande demais';
        responder(doCorpo ? 400 : 502, { ok: false, erro: e.message });
      });
    return;
  }

  res.writeHead(404); res.end('nao encontrado');
});

servidor.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error(`[erro] a porta ${PORTA} ja esta em uso. O sistema ja esta rodando? Abra http://localhost:${PORTA}`);
    process.exit(1);
  }
  throw e;
});

servidor.listen(PORTA, '0.0.0.0', () => {
  console.log(`\n  ${cfg.nome} - http://localhost:${PORTA}`);
  console.log(`  Na rede local: http://<ip-do-pc>:${PORTA}\n`);
  if (TESTE || cfg.url) return iniciar();
  startProxy({
    listenPort: PROXY_PORT,
    targetHost: CAMERA_HOST,
    targetPort: CAMERA_PORT,
    user: USUARIO,
    log: (m) => console.log(m),
    onError: (e) => {
      if (e.code === 'EADDRINUSE') {
        console.error(`[erro] a porta local do proxy (${PROXY_PORT}) ja esta em uso. Feche o outro programa ou mude "proxyPort" no config.json.`);
        process.exit(1);
      }
    }
  });
  setTimeout(iniciar, 300);
});

let saindo = false;
process.on('SIGINT', () => {
  if (saindo) return;
  saindo = true;
  parando = true;
  if (processo) processo.kill();
  const sair = () => process.exit(0);
  if (PTZ) {
    PTZ.parar().then(sair, sair);
    setTimeout(sair, 700);
  } else {
    sair();
  }
});
