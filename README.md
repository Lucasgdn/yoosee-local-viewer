# Camera Garagem — visualizador local para câmeras Yoosee/Gwell

Visualizador **100% local** (sem nuvem) para câmeras IP Yoosee/Gwell: vídeo ao vivo no navegador do PC e do celular, com **joystick PTZ**, zoom digital, foto e tela cheia. Sem dependências npm — só **Node.js** e **ffmpeg**.

## Recursos

- Vídeo ao vivo em MJPEG (um único processo `ffmpeg` atende todos os espectadores).
- **Joystick analógico** na tela: arraste para qualquer direção, inclusive diagonal; solte para parar.
- Trava de eixo: arrasto quase reto (para cima/baixo ou esquerda/direita) não puxa para o lado.
- No PC, as setas do teclado também movem (duas setas ao mesmo tempo = diagonal).
- Zoom digital (1x a 4x), tirar foto, tela cheia.
- Layout de tela cheia no celular e no PC: vídeo preenchendo a tela e controles transparentes sobrepostos.
- Reconexão automática do vídeo se a câmera cair.
- **Proxy RTSP local** (`rtsp-proxy.js`) que contorna defeitos do firmware Yoosee:
  1. Aceita só o cabeçalho mínimo `Authorization: Digest username="admin"` (Digest completo dá 400).
  2. Recusa pedido autenticado em conexão TCP que já respondeu 401 — o proxy abre conexão nova.
  3. Responde `Transport: RTP/AVP` em vez de `RTP/AVP/TCP` — o proxy corrige.
- PTZ via **ONVIF SOAP 1.2** na porta 5000, com fila que mantém só o comando mais novo e parada automática de segurança.

## Como funciona

```
Câmera (RTSP 554) --> proxy local (127.0.0.1:8554) --> ffmpeg --> servidor Node --> navegador (MJPEG)
                                                                     |
                                                                     +--> ONVIF (porta 5000) para PTZ
```

## Requisitos

- Node.js 18+ (testado com v24).
- ffmpeg com `ffmpeg.exe` (no Windows, o `iniciar.bat` baixa automaticamente para `bin/ffmpeg/`).

## Como usar

1. Copie `config.example.json` para `config.json` e edite com o IP e a senha RTSP da sua câmera.
2. Dê duplo clique em `iniciar.bat` (ou rode `node server.js`).
3. Abra `http://localhost:8090` no PC.
4. No celular (mesmo Wi-Fi): `http://IP-DO-PC:8090`.

### Controles

- **Joystick**: segure e arraste a bolinha; solte (ou clique em **■ Parar**) para parar.
- **Teclado (PC)**: setas ← ↑ → ↓ (segure duas para diagonal).
- **Zoom**: barra/ botões − e + (zoom digital, só na tela).
- **Tirar foto**: baixa um JPEG do momento atual.

## Configuração (`config.json`)

| Campo | Significado |
|---|---|
| `nome` | Nome exibido no topo |
| `cameraHost` | IP da câmera (ex.: `192.168.1.50`) |
| `cameraPort` | Porta RTSP (padrão `554`) |
| `caminho` | `/onvif1` (principal) ou `/onvif2` (secundária) |
| `usuario` | Usuário RTSP (Yoosee = `admin`) |
| `senha` | Senha RTSP/NVR criada no app Yoosee |
| `onvifPort` | Porta ONVIF (Yoosee = `5000`) |
| `ptzPerfil` | (opcional) token do perfil ONVIF; se vazio, descobre via `GetProfiles` |
| `url` | (opcional) URL RTSP completa; se existir, ignora os campos acima e o proxy |
| `proxyPort` | Porta local do proxy RTSP (padrão `8554`, só `127.0.0.1`) |
| `porta` | Porta do site (padrão `8090`) |
| `altura` | Altura do vídeo (720 = leve, 1080 = mais nítido) |
| `qualidade` | JPEG 2 (melhor) a 10 (menor) |
| `ffmpeg` | Caminho do `ffmpeg.exe` |

## Câmera Yoosee: ativar o RTSP

No app Yoosee:

1. Toque na câmera → engrenagem.
2. **Conexão NVR** → ativar e definir a senha em **Alterar senha**.
3. Stream principal em `/onvif1`, secundário em `/onvif2`.

## Limitações do PTZ (importante)

Na câmera testada (Yoosee/Gwell firmware `40.1.22`), o `ContinuousMove` do ONVIF **anda um passo fixo por comando** (cerca de 90 px no horizontal) e ignora a intensidade da velocidade. O servidor mantém no máximo um comando ONVIF em andamento e um pendente (o mais novo vale), com o navegador reenviando a cada 120 ms — resultado: movimento em passos (~125 px/s no horizontal, ~50 px/s no vertical). O app oficial é mais fluido porque usa o protocolo P2P proprietário da Gwell/Yoosee, que não é público.

Também foi testado sem sucesso nesse firmware: `SET_PARAMETER ptzCmd` por RTSP (responde 200 mas não move) e `RelativeMove`/`GetStatus` do ONVIF.

## Segurança

- **Não há login embutido.** O servidor escuta em `0.0.0.0:8090`: qualquer aparelho na sua rede local consegue ver e controlar a câmera. Use só em rede confiável e **não faça redirecionamento de porta / exposição na internet**.
- O `config.json` guarda a senha da câmera. Ele está no `.gitignore` e **nunca deve ser commitado**. Use o `config.example.json` como modelo.
- O proxy RTSP escuta apenas em `127.0.0.1`.
- Para liberar a porta no firewall do Windows (uma vez, como admin):

```powershell
New-NetFirewallRule -DisplayName "Camera Garagem 8090" -Direction Inbound -LocalPort 8090 -Protocol TCP -Action Allow
```

## Testar sem a câmera

```
node server.js --test
```

Gera um vídeo de teste (barras coloridas) para confirmar que o servidor funciona.

## Diagnóstico

- `http://localhost:8090/status`: online, espectadores e últimas linhas de erro do ffmpeg.
- `PROXY_DEBUG=1 node server.js`: mostra o tráfego do proxy RTSP.

## Iniciar junto com o Windows

Agendador de Tarefas → Criar Tarefa → "Ao fazer logon" → programa: `iniciar.bat` na pasta do projeto.

## Créditos e referências

- Formato SOAP mínimo do ONVIF PTZ baseado no trabalho de engenharia reversa do [YooFree](https://github.com/Wennington123/YooFree) e do [onvif-ptz-android](https://github.com/JHONSMAR/onvif-ptz-android).
- Documentação do protocolo Yoosee/Gwell: [Yoosee-camera-documentation](https://github.com/victorbillyph/Yoosee-camera-documentation) e [TianEye](https://github.com/andrewloable/TianEye).
- Ideias de visualizadores locais: [lan-camera-viewer](https://github.com/iitopfii/lan-camera-viewer), [onvif-viewer](https://github.com/JoaoMarcos160/onvif-viewer).

## Licença

MIT — veja [LICENSE](LICENSE).
