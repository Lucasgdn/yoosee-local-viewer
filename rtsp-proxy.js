// Proxy RTSP local: escuta em 127.0.0.1:<listenPort>, repassa para a camera.
//
// Dois defeitos do firmware da camera que o proxy contorna:
// 1. Ele aceita o cabecalho minimo `Authorization: Digest username="admin"`
//    (sem nonce/response) e devolve 400 quando vem o Digest completo.
// 2. Ele devolve 400 para qualquer requisicao autenticada numa conexao TCP
//    que ja respondeu 401 antes; numa conexao nova aceita normalmente.
//    Entao, sempre que a camera responde 401, a conexao de saida e descartada
//    e o proximo pedido do ffmpeg abre uma conexao nova.
const net = require('net');

function startProxy({ listenPort, targetHost, targetPort, user, log, onError }) {
  const logar = log || (() => {});
  const DEBUG = !!process.env.PROXY_DEBUG;
  const authLine = `Authorization: Digest username="${user || 'admin'}"\r\n`;

  function reescrever(head) {
    return head.replace(/^Authorization:[^\r\n]*\r\n/gim, authLine);
  }
  function depurar(msg) {
    if (DEBUG) console.log(`[proxy] ${msg}`);
  }

  const srv = net.createServer((cliente) => {
    cliente.setNoDelay(true);
    let camera = null;
    let recebeu401 = false;     // conexao atual ja respondeu 401 -> trocar no proximo pedido
    let ajustarTransporte = false; // resposta do SETUP: camera omite "/TCP" no Transport
    let respBuf = Buffer.alloc(0);
    let respCorpo = 0;          // bytes restantes do corpo da resposta em analise
    let reqBuf = Buffer.alloc(0);
    let pendente = null;        // requisicao aguardando corpo { head, faltam, partes }

    // Analisa o fluxo camera -> ffmpeg so para saber se veio 401.
    function observarResposta(chunk) {
      let b = respBuf.length ? Buffer.concat([respBuf, chunk]) : chunk;
      respBuf = Buffer.alloc(0);
      let i = 0;
      while (i < b.length) {
        if (respCorpo > 0) {
          const pular = Math.min(respCorpo, b.length - i);
          respCorpo -= pular;
          i += pular;
          continue;
        }
        if (b[i] === 0x24) { // quadro intercalado '$'
          if (b.length - i < 4) break;
          const tam = b.readUInt16BE(i + 2);
          if (b.length - i < 4 + tam) break;
          i += 4 + tam;
          continue;
        }
        const resto = b.subarray(i);
        const fim = resto.indexOf('\r\n\r\n');
        if (fim < 0) break;
        const head = resto.subarray(0, fim).toString('latin1');
        i += fim + 4;
        const status = head.split('\r\n')[0];
        depurar('<< ' + JSON.stringify(head.slice(0, 700)));
        if (/^RTSP\/\d\.\d 401\b/.test(status)) {
          recebeu401 = true;
          depurar('   401: proximo pedido vai em conexao nova');
        }
        const m = /\r\nContent-Length:\s*(\d+)/i.exec(head);
        if (m) respCorpo = parseInt(m[1], 10);
      }
      if (i < b.length) respBuf = Buffer.from(b.subarray(i));
    }

    function conectarCamera() {
      const s = net.connect(targetPort, targetHost);
      s.setNoDelay(true);
      camera = s;
      recebeu401 = false;
      respBuf = Buffer.alloc(0);
      respCorpo = 0;
      depurar(`conexao nova com a camera ${targetHost}:${targetPort}`);

      s.on('data', (chunk) => {
        if (DEBUG && camera === s && chunk[0] !== 0x52 && chunk[0] !== 0x24) {
          console.log(`[proxy] camera mandou ${chunk.length} bytes nao-RTSP: ${chunk.subarray(0, 12).toString('hex')}`);
        }
        if (DEBUG && camera === s && chunk[0] === 0x24 && chunk.length > 20) {
          console.log(`[proxy] camera mandou intercalado $: ${chunk.length} bytes, canal=${chunk[1]}, tam=${chunk.readUInt16BE(2)}`);
        }
        let saida = chunk;
        if (ajustarTransporte) {
          const texto = chunk.toString('latin1');
          if (texto.startsWith('RTSP/')) {
            const novo = texto.replace(/Transport:\s*RTP\/AVP(?!\/TCP);/i, 'Transport: RTP/AVP/TCP;');
            if (novo !== texto) {
              depurar('   Transport corrigido para RTP/AVP/TCP');
              saida = Buffer.from(novo, 'latin1');
            }
            if (novo.includes('\r\n\r\n')) ajustarTransporte = false;
          }
        }
        cliente.write(saida);
        observarResposta(chunk);
      });
      s.on('error', () => {});
      s.on('close', () => {
        if (camera === s) {
          camera = null;
          cliente.destroy();
        }
      });
      return s;
    }

    function enviarCamera(req) {
      const inicio = req.toString('latin1', 0, Math.min(req.length, 120));
      if (/^SETUP\s/.test(inicio) && /Transport:.*RTP\/AVP\/TCP/i.test(req.toString('latin1'))) {
        ajustarTransporte = true;
      }
      if (!camera || camera.destroyed) {
        conectarCamera();
      } else if (recebeu401) {
        const velha = camera;
        camera = null;
        velha.destroy();
        conectarCamera();
      }
      camera.write(req);
    }

    cliente.on('error', () => cliente.destroy());
    cliente.on('close', () => {
      if (camera) {
        const c = camera;
        camera = null;
        c.destroy();
      }
    });

    cliente.on('data', (chunk) => {
      reqBuf = Buffer.concat([reqBuf, chunk]);
      while (true) {
        if (pendente) {
          if (reqBuf.length === 0) return;
          const pegar = Math.min(reqBuf.length, pendente.faltam);
          pendente.partes.push(reqBuf.subarray(0, pegar));
          pendente.faltam -= pegar;
          reqBuf = reqBuf.subarray(pegar);
          if (pendente.faltam > 0) return;
          const corpo = Buffer.concat(pendente.partes);
          const req = Buffer.concat([Buffer.from(reescrever(pendente.head), 'latin1'), corpo]);
          pendente = null;
          depurar('>> ' + JSON.stringify(req.toString('latin1').slice(0, 500)));
          enviarCamera(req);
          continue;
        }
        if (reqBuf.length === 0) return;

        // quadro intercalado '$' vindo do ffmpeg (RTCP) - repassa
        if (reqBuf[0] === 0x24) {
          if (reqBuf.length < 4) return;
          const tam = reqBuf.readUInt16BE(2);
          if (reqBuf.length < 4 + tam) return;
          const quadro = reqBuf.subarray(0, 4 + tam);
          reqBuf = reqBuf.subarray(4 + tam);
          if (camera && !camera.destroyed) camera.write(quadro);
          continue;
        }

        const fim = reqBuf.indexOf('\r\n\r\n');
        if (fim < 0) return;
        const head = reqBuf.subarray(0, fim + 4).toString('latin1');
        reqBuf = reqBuf.subarray(fim + 4);

        const m = /\r\nContent-Length:\s*(\d+)/i.exec(head);
        const n = m ? parseInt(m[1], 10) : 0;
        if (n > 0) {
          pendente = { head, faltam: n, partes: [] };
          continue;
        }
        depurar('>> ' + JSON.stringify(reescrever(head)));
        enviarCamera(Buffer.from(reescrever(head), 'latin1'));
      }
    });
  });

  srv.on('error', (e) => {
    logar(`[proxy] erro: ${e.message}`);
    if (onError) onError(e);
  });
  srv.listen(listenPort, '127.0.0.1', () => logar(`[proxy] escutando 127.0.0.1:${listenPort} -> ${targetHost}:${targetPort}`));
  return srv;
}

module.exports = { startProxy };
